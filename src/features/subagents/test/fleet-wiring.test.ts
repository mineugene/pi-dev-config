/**
 * fleet-wiring.test.ts — end-to-end wiring of the FleetView through the REAL
 * extension (src/index.ts), not the FleetList class in isolation.
 *
 * The unit tests in fleet-list.test.ts drive FleetList with a fake ui/manager.
 * These prove the bits only the extension can: that `tool_execution_start`
 * hands the fleet the live UI (so it captures input), that spawning a background
 * agent actually registers the `aboveEditor` widget once the agent has a session,
 * and that `session_shutdown` tears it down. runAgent is mocked (no LLM); the
 * manager, settings load, completion routing, and lifecycle handlers are real.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
    AgentSession,
    AgentToolResult,
    ExtensionAPI,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../runner/agent-runner.js", async () => {
    const actual = await vi.importActual<typeof import("../runner/agent-runner.ts")>(
        "../runner/agent-runner.js",
    );
    return { ...actual, runAgent: vi.fn() };
});

import subagentsExtension from "../index.ts";
import { runAgent } from "../runner/agent-runner.ts";

type LifecycleHandler = (...args: unknown[]) => unknown;

function makePi() {
    const tools = new Map<string, ToolDefinition>();
    const lifecycle = new Map<string, LifecycleHandler[]>();
    const extensionEvents = new Map<string, (data: unknown) => void>();
    const pi = {
        registerMessageRenderer: vi.fn(),
        registerTool: vi.fn((tool: ToolDefinition) => tools.set(tool.name, tool)),
        registerCommand: vi.fn(),
        on: vi.fn((event: string, handler: LifecycleHandler) => {
            const list = lifecycle.get(event) ?? [];
            list.push(handler);
            lifecycle.set(event, list);
        }),
        events: {
            emit: vi.fn(),
            on: vi.fn((event: string, handler: (data: unknown) => void) => {
                extensionEvents.set(event, handler);
                return vi.fn();
            }),
        },
        appendEntry: vi.fn(),
        sendMessage: vi.fn(),
        getThinkingLevel: vi.fn(() => "off"),
        getActiveTools: vi.fn(() => ["spawn_agent"]),
    } as unknown as ExtensionAPI;
    const emitLifecycle = async (event: string, ...args: unknown[]) => {
        for (const handler of lifecycle.get(event) ?? []) await handler(...args);
    };
    return { emitLifecycle, extensionEvents, pi, tools, lifecycle };
}

/** A UI context with the surfaces the widget + fleet touch; setWidget is spied. */
function uiCtx() {
    return {
        setStatus: vi.fn(),
        setWidget: vi.fn(),
        notify: vi.fn(),
        onTerminalInput: vi.fn(() => vi.fn()),
        getEditorText: vi.fn(() => ""),
        custom: vi.fn(),
    };
}

function ctxWith(ui: ReturnType<typeof uiCtx>) {
    return {
        hasUI: true,
        ui,
        cwd: process.cwd(),
        model: undefined,
        scopedModels: [],
        modelRegistry: {
            find: vi.fn(),
            getAll: vi.fn(() => []),
            getAvailable: vi.fn(() => []),
            getRegisteredProviderIds: vi.fn(() => []),
            getRegisteredProviderConfig: vi.fn(),
        },
        sessionManager: {
            getSessionId: () => "s1",
            getBranch: () => [],
            buildContextEntries: vi.fn(() => []),
        },
        getSystemPrompt: () => "parent",
    } as unknown as Parameters<ToolDefinition["execute"]>[4];
}

const textOf = (result: AgentToolResult<unknown>): string => {
    const content = result.content[0];
    return content?.type === "text" ? content.text : "";
};
const flush = async () => {
    await new Promise((r) => setImmediate(r));
    await new Promise((r) => setImmediate(r));
};

describe("FleetView wiring (real extension lifecycle)", () => {
    let tmpDir: string;
    let agentDir: string;
    let prevCwd: string;
    let prevAgentDir: string | undefined;
    let prevHome: string | undefined;

    beforeEach(() => {
        tmpDir = mkdtempSync(join(tmpdir(), "pi-fleet-"));
        agentDir = mkdtempSync(join(tmpdir(), "pi-fleet-agentdir-"));
        prevAgentDir = process.env.PI_CODING_AGENT_DIR;
        prevHome = process.env.HOME;
        process.env.PI_CODING_AGENT_DIR = agentDir;
        process.env.HOME = agentDir;
        prevCwd = process.cwd();
        mkdirSync(join(tmpDir, ".pi"), { recursive: true });
        // async join: completion routes straight to sendIndividualNudge (no batch
        // debounce), so fleet.onAgentFinished fires synchronously on the result.
        writeFileSync(
            join(tmpDir, ".pi", "subagents.json"),
            JSON.stringify({ defaultJoinMode: "async" }),
        );
        process.chdir(tmpDir);
    });

    afterEach(() => {
        process.chdir(prevCwd);
        if (prevAgentDir == null) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
        if (prevHome == null) delete process.env.HOME;
        else process.env.HOME = prevHome;
        rmSync(tmpDir, { recursive: true, force: true });
        rmSync(agentDir, { recursive: true, force: true });
        vi.restoreAllMocks();
    });

    it("captures terminal input on tool_execution_start (fleet hooked into the UI)", async () => {
        const { pi, emitLifecycle } = makePi();
        subagentsExtension(pi);
        const ui = uiCtx();
        await emitLifecycle("tool_execution_start", {}, ctxWith(ui));
        expect(ui.onTerminalInput).toHaveBeenCalled();
    });

    it("registers the aboveEditor widget once a spawned agent has a session, then clears it on shutdown", async () => {
        vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
            const session = {
                dispose: vi.fn(),
                subscribe: vi.fn(() => () => {}),
                sessionManager: { getSessionId: () => "child-session" },
            } as unknown as AgentSession;
            options.onSessionCreated?.(session);
            return { responseText: "done", session };
        });

        const { emitLifecycle, extensionEvents, pi, tools } = makePi();
        subagentsExtension(pi);

        const ui = uiCtx();
        await emitLifecycle("tool_execution_start", {}, ctxWith(ui)); // fleet captures THIS ui

        const spawn = await tools
            .get("spawn_agent")!
            .execute(
                "tc",
                { task_name: "live_one", message: "go" },
                undefined,
                undefined,
                ctxWith(uiCtx()),
            );
        expect(textOf(spawn)).toBe('{"task_name":"/root/live_one"}');
        await flush(); // completion calls fleet.onAgentFinished, updates, and registers the widget

        const fleetRegs = ui.setWidget.mock.calls.filter(
            (c) => c[0] === "fleet" && typeof c[1] === "function",
        );
        expect(
            fleetRegs.length,
            "fleet widget should register with a render factory",
        ).toBeGreaterThan(0);
        expect(fleetRegs.at(-1)?.[2]).toEqual({ placement: "aboveEditor" });

        extensionEvents.get("pidev:todo_widget_updated")?.({});
        expect(ui.setWidget.mock.calls.at(-2)).toEqual(["fleet", undefined]);
        expect(ui.setWidget.mock.calls.at(-1)?.[0]).toBe("fleet");
        expect(ui.setWidget.mock.calls.at(-1)?.[1]).toBeTypeOf("function");

        await emitLifecycle("session_shutdown", {}, ctxWith(uiCtx()));
        expect(ui.setWidget).toHaveBeenCalledWith("fleet", undefined); // dispose cleared it
    });
});
