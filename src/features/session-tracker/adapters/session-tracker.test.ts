import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { PiDevConfig } from "../../../shared/infra/config.ts";
import type { AgentPaneRecord } from "../domain/session-tracker.ts";
import registerSessionTracker from "./session-tracker.ts";

type Handler = (event: unknown, ctx?: ExtensionContext) => Promise<unknown> | unknown;
type CommandHandler = (args: string, ctx: ExtensionCommandContext) => Promise<void> | void;

function setup(
    classifyNeedsInput?: (text: string | undefined) => Promise<boolean>,
    paneId = "%1",
    configRef?: { current: PiDevConfig },
    runtimeId: string | null = "run-a",
) {
    const handlers = new Map<string, Handler>();
    const eventHandlers = new Map<string, Handler>();
    const commands = new Map<string, CommandHandler>();
    const report = vi.fn(async (_record: AgentPaneRecord) => true);
    const heartbeat = vi.fn(async () => true);
    const snapshot = vi.fn(async () => [] as AgentPaneRecord[]);
    const release = vi.fn(async () => true);
    const focusPane = vi.fn(async () => ({ ok: true }));
    const focusNext = vi.fn(async () => ({ ok: true, paneId: "%2" }));
    const setStatus = vi.fn();
    let stale = false;
    const assertActive = (): void => {
        if (stale)
            throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    const modelRegistry = {
        getAvailable: () => [{ provider: "test", id: "base" }],
        hasConfiguredAuth: () => true,
        complete: vi.fn(async () => ({ content: [] })),
    };
    const ctx = {
        cwd: "/repo",
        mode: "tui",
        hasUI: true,
        isIdle: () => true,
        sessionManager: {
            getSessionId: () => "session-a",
            getSessionFile: () => "/tmp/session-a.jsonl",
        },
        ui: {
            notify: vi.fn(),
            select: vi.fn(),
            confirm: vi.fn(),
            input: vi.fn(),
            setStatus: (key: string, value?: string) => {
                assertActive();
                setStatus(key, value);
            },
        },
    };
    Object.defineProperty(ctx, "modelRegistry", {
        configurable: true,
        get: () => {
            assertActive();
            return modelRegistry;
        },
    });
    const pi = {
        getSessionName: () => undefined,
        on: (name: string, handler: Handler) => handlers.set(name, handler),
        events: {
            on: (name: string, handler: Handler) => {
                eventHandlers.set(name, handler);
                return vi.fn();
            },
        },
        registerCommand: (name: string, command: { handler: CommandHandler }) =>
            commands.set(name, command.handler),
        registerShortcut: vi.fn(),
    };
    registerSessionTracker(pi as unknown as ExtensionAPI, {
        ...(classifyNeedsInput ? { classifyNeedsInput } : {}),
        ...(configRef ? { configRef } : {}),
        client: { focusNext, focusPane, heartbeat, release, report, snapshot },
        paneId,
        ...(runtimeId === null ? {} : { runtimeId: () => runtimeId }),
        tmux: {
            clearPaneMetadata: vi.fn(async () => true),
            currentClient: vi.fn(async () => "client-a"),
            setPaneMetadata: vi.fn(async () => {}),
        },
    });
    const emit = async (name: string, event: unknown = {}) =>
        handlers.get(name)?.(event, ctx as unknown as ExtensionContext);
    const emitBus = async (name: string, event: unknown = {}) => eventHandlers.get(name)?.(event);
    return {
        commands,
        ctx,
        emit,
        emitBus,
        focusNext,
        focusPane,
        heartbeat,
        release,
        invalidate: () => {
            stale = true;
        },
        report,
        setStatus,
        snapshot,
    };
}

const reportedStates = (report: ReturnType<typeof vi.fn>) =>
    report.mock.calls.map(([record]) => record.state);

afterEach(() => {
    vi.useRealTimers();
});

describe("Pi session tracker adapter", () => {
    test("disables itself when no tmux pane can be tracked", async () => {
        const harness = setup(undefined, "");
        expect(harness.commands).toEqual(new Map());
        await harness.emit("session_start");
        expect(harness.report).not.toHaveBeenCalled();
    });

    test("skips non-interactive and non-tmux processes", async () => {
        const harness = setup();
        harness.ctx.mode = "print";
        await harness.emit("session_start");
        expect(harness.report).not.toHaveBeenCalled();
    });

    test("assigns independent runtime identity and sequence per registration", async () => {
        const first = setup(undefined, "%1", undefined, null);
        const second = setup(undefined, "%1", undefined, null);
        await first.emit("session_start");
        await second.emit("session_start");

        const firstRecord = first.report.mock.calls[0]?.[0] as AgentPaneRecord | undefined;
        const secondRecord = second.report.mock.calls[0]?.[0] as AgentPaneRecord | undefined;
        expect(firstRecord?.runtimeId).toBeTruthy();
        expect(secondRecord?.runtimeId).toBeTruthy();
        expect(firstRecord?.runtimeId).not.toBe(secondRecord?.runtimeId);
        expect(firstRecord?.seq).toBe(0);
        expect(secondRecord?.seq).toBe(0);
    });

    test("polls tracked-session status at most once every 200 milliseconds", async () => {
        vi.useFakeTimers();
        const harness = setup();

        await harness.emit("session_start");
        expect(harness.snapshot).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(199);
        expect(harness.snapshot).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(1);

        expect(harness.snapshot).toHaveBeenCalledTimes(2);
        expect(harness.setStatus).toHaveBeenCalledTimes(1);
        await harness.emit("session_shutdown");
    });

    test("reports lifecycle and real human permission waits", async () => {
        const harness = setup();
        await harness.emit("session_start");
        await harness.emit("agent_start");
        await harness.emitBus("pidev:bash_gate", { requiresHuman: true });
        await harness.emitBus("pidev:bash_gate_resolved", { requiresHuman: true });
        await harness.emit("agent_end", {
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Which target should I use?" }],
                },
            ],
        });
        await harness.emit("agent_settled");
        expect(reportedStates(harness.report)).toEqual([
            "idle",
            "working",
            "needs-permission",
            "working",
            "needs-input",
        ]);

        await harness.emit("session_shutdown");
        expect(harness.release).toHaveBeenCalledWith("%1", "run-a");
    });

    test("reports a blocking UI prompt as needing input while the turn runs", async () => {
        const harness = setup();
        // Capture the mock before session_start wraps ctx.ui.select; the wrapper
        // binds to this same underlying mock, so configuring it afterwards still
        // controls what the wrapped call resolves to.
        const selectMock = harness.ctx.ui.select;
        await harness.emit("session_start");
        await harness.emit("agent_start");

        // The implementation only runs after the tracker's onStart hook has
        // reported "needs-input", so asserting inside it proves the wrapper brackets
        // the call rather than racing it.
        selectMock.mockImplementation(async () => {
            expect(reportedStates(harness.report)).toEqual(["idle", "working", "needs-input"]);
            return undefined;
        });

        await harness.ctx.ui.select("Pick one", ["a", "b"]);

        expect(reportedStates(harness.report)).toEqual([
            "idle",
            "working",
            "needs-input",
            "working",
        ]);
    });

    test("uses the configured narrow classifier when deterministic signals are absent", async () => {
        const classify = vi.fn(async () => true);
        const harness = setup(classify);
        await harness.emit("session_start");
        await harness.emit("agent_start");
        await harness.emit("agent_end", {
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Could you clarify the deployment region?" }],
                },
            ],
        });
        await harness.emit("agent_settled");
        expect(classify).toHaveBeenCalledWith(
            "Could you clarify the deployment region?",
            harness.ctx,
        );
        expect(reportedStates(harness.report)).toEqual(["idle", "working", "needs-input"]);
    });

    test("ignores stale settlement after session shutdown", async () => {
        const harness = setup(undefined, "%1", {
            current: {
                routing: {
                    defaultPreset: "p",
                    presets: { p: { draft: "test/base" } },
                },
            },
        });
        await harness.emit("session_start");
        await harness.emit("agent_end", {
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Could you clarify the deployment region?" }],
                },
            ],
        });
        await harness.emit("session_shutdown");
        harness.invalidate();
        await expect(harness.emit("agent_settled")).resolves.toBeUndefined();
    });

    test("stays working until overlapping background agents finish", async () => {
        const harness = setup();
        await harness.emit("session_start");
        await harness.emitBus("subagents:started", { id: "a" });
        await harness.emitBus("subagents:started", { id: "b" });
        await harness.emitBus("subagents:completed", { id: "a" });
        await harness.emitBus("subagents:failed", { id: "b" });
        expect(reportedStates(harness.report)).toEqual(["idle", "working", "idle"]);
    });

    test("stays working during overlapping compactions and restores the settled state", async () => {
        const harness = setup();
        await harness.emit("session_start");
        await harness.emit("agent_start");
        await harness.emit("agent_end", {
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Which target should I use?" }],
                },
            ],
        });
        await harness.emit("agent_settled");
        const abort = new AbortController();
        await harness.emit("session_before_compact", { signal: abort.signal });
        abort.abort();
        await Promise.resolve();
        await harness.emit("session_before_compact", {});
        await harness.emit("session_compact", {});
        expect(reportedStates(harness.report)).toEqual([
            "idle",
            "working",
            "needs-input",
            "working",
            "needs-input",
            "working",
            "needs-input",
        ]);
    });

    test("acknowledges needs-input and keeps the acknowledged state on heartbeat", async () => {
        vi.useFakeTimers();
        const harness = setup();
        await harness.emit("session_start");
        await harness.emit("agent_start");
        await harness.emit("agent_end", {
            messages: [
                {
                    role: "assistant",
                    content: [{ type: "text", text: "Which target should I use?" }],
                },
            ],
        });
        await harness.emit("agent_settled");
        await harness.commands.get("sessions-ack")?.(
            "",
            harness.ctx as unknown as ExtensionCommandContext,
        );
        await vi.advanceTimersByTimeAsync(10_000);
        expect(reportedStates(harness.report)).toEqual(["idle", "working", "needs-input", "idle"]);
        expect(harness.heartbeat).toHaveBeenCalledWith(expect.objectContaining({ state: "idle" }));
    });

    test("replaces timers instead of leaking them when session_start repeats", async () => {
        vi.useFakeTimers();
        const harness = setup();
        await harness.emit("session_start");
        await harness.emit("session_start");
        await vi.advanceTimersByTimeAsync(10_000);
        expect(harness.heartbeat).toHaveBeenCalledTimes(1);
    });

    test("shows a picker and delegates verified focus to the daemon", async () => {
        const harness = setup();
        const target: AgentPaneRecord = {
            paneId: "%2",
            runtimeId: "run-b",
            cwd: "/work/backend",
            state: "needs-input",
            seq: 1,
            heartbeatAt: 1,
            title: "API tests",
        };
        harness.snapshot.mockResolvedValue([target]);
        harness.ctx.ui.select.mockResolvedValue("needs-input · API tests · %2");
        await harness.emit("session_start");
        await harness.commands.get("sessions")?.(
            "",
            harness.ctx as unknown as ExtensionCommandContext,
        );
        expect(harness.focusPane).toHaveBeenCalledWith("%2", "client-a");

        await harness.commands.get("next-session")?.(
            "",
            harness.ctx as unknown as ExtensionCommandContext,
        );
        expect(harness.focusNext).toHaveBeenCalledWith("%1", "client-a");
    });
});
