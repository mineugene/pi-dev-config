import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SubagentContext } from "../context/operation-context.ts";
import { AgentManager } from "../lifecycle/agent-manager.ts";
import { createV2Tools } from "../tools/v2-tools.ts";

vi.mock("../runner/agent-runner.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../runner/agent-runner.ts")>()),
    runAgent: vi.fn(() => new Promise(() => {})),
    resumeAgent: vi.fn(),
}));

const mockCtx = {
    cwd: "/tmp",
    model: undefined,
    scopedModels: [],
    thinking: "off",
    modelRegistry: {
        find: vi.fn(),
        getAll: vi.fn(() => []),
        getAvailable: vi.fn(() => []),
        getRegisteredProviderIds: vi.fn(() => []),
        getRegisteredProviderConfig: vi.fn(),
    },
    sessionManager: {
        getSessionId: () => "root-session",
        buildContextEntries: vi.fn(() => []),
    },
    getSystemPrompt: () => "parent",
    ui: { notify: vi.fn() },
} as unknown as SubagentContext;

type Listener = (data: unknown) => void;

function makePi() {
    const lifecycle = new Map<string, ((event: unknown, ctx: unknown) => unknown)[]>();
    const events = new Map<string, Set<Listener>>();
    const pi = {
        on(event: string, handler: (e: unknown, c: unknown) => unknown) {
            const list = lifecycle.get(event) ?? [];
            list.push(handler);
            lifecycle.set(event, list);
        },
        events: {
            on(channel: string, handler: Listener) {
                const set = events.get(channel) ?? new Set<Listener>();
                set.add(handler);
                events.set(channel, set);
                return () => set.delete(handler);
            },
            emit(channel: string, data: unknown) {
                for (const handler of events.get(channel) ?? []) handler(data);
            },
        },
    } as unknown as ExtensionAPI;
    return { pi, lifecycle, events };
}

describe("V2 subagent tools", () => {
    let manager: AgentManager;
    let pi: ExtensionAPI;
    let spawn: ReturnType<typeof vi.fn>;

    const tools = (caller?: { id: string; depth: number }) =>
        createV2Tools(pi, {
            manager,
            fleet: { ensureTimer: vi.fn(), update: vi.fn(), setPendingMail: vi.fn() } as never,
            getMessenger: () => undefined,
            queueMail: () => false,
            spawn: spawn as never,
            ...(caller ? { caller } : {}),
        });
    const tool = (name: string, caller?: { id: string; depth: number }) => {
        const found = tools(caller)[name as keyof ReturnType<typeof tools>];
        if (!found) throw new Error(`missing ${name}`);
        return found;
    };
    const run = (name: string, params: Record<string, unknown>) =>
        tool(name).execute("call", params as never, undefined, undefined, mockCtx as never);
    const textOf = (result: { content: Array<{ type: string; text?: string }> }) =>
        result.content[0]?.type === "text" ? (result.content[0].text ?? "") : "";

    beforeEach(() => {
        manager = new AgentManager();
        pi = makePi().pi;
        spawn = vi.fn((ctx: SubagentContext, type: string, prompt: string, options) => {
            const id = manager.spawn(
                {} as ExtensionAPI,
                ctx as unknown as ExtensionContext,
                type,
                prompt,
                options,
            );
            const record = manager.getRecord(id);
            if (record) {
                record.session = {
                    sessionManager: { getSessionId: () => `child-${id}` },
                } as never;
            }
            return id;
        });
    });

    afterEach(() => {
        void manager.dispose();
    });

    it("spawns a named background agent with a canonical path and lists it", async () => {
        const spawned = await run("spawn_agent", { task_name: "alpha", message: "look" });
        expect(textOf(spawned)).toBe('{"task_name":"/root/alpha"}');

        const listed = await run("list_agents", {});
        const agents = JSON.parse(textOf(listed)).agents;
        expect(agents).toContainEqual({ agent_name: "/root/alpha", agent_status: "running" });
    });

    it("rejects invalid and duplicate task names", async () => {
        await expect(run("spawn_agent", { task_name: "Bad-Name", message: "x" })).rejects.toThrow(
            /lowercase letters/,
        );
        await expect(run("spawn_agent", { task_name: "root", message: "x" })).rejects.toThrow(
            /reserved/,
        );
        await run("spawn_agent", { task_name: "alpha", message: "x" });
        await expect(run("spawn_agent", { task_name: "alpha", message: "y" })).rejects.toThrow(
            /already reserved/,
        );
    });

    it("supports positive integer fork_turns and rejects unknown values", async () => {
        await run("spawn_agent", { task_name: "alpha", message: "x", fork_turns: "3" });
        expect(mockCtx.sessionManager.buildContextEntries).toHaveBeenCalled();
        await expect(
            run("spawn_agent", { task_name: "beta", message: "x", fork_turns: "0" }),
        ).rejects.toThrow(/fork_turns/);
    });

    it("queues messages for a running agent and refuses idle message delivery", async () => {
        await run("spawn_agent", { task_name: "alpha", message: "x" });
        const id = manager.listAgents()[0]?.id as string;
        const record = manager.getRecord(id)!;
        const queueOnly = vi.fn(() => true);
        manager.taskDelivery = {
            getMessenger: () => ({ queueOnly, observe: () => ({ pending: 0 }) }) as never,
            queueMail: queueOnly,
        };
        record.status = "running";
        await run("send_message", { target: "alpha", message: "hint" });
        expect(queueOnly).toHaveBeenCalled();
        record.status = "completed";
        await expect(
            run("send_message", { target: "alpha", message: "more" }),
        ).resolves.toMatchObject({
            details: { status: "queued" },
        });
    });

    it("interrupts a running agent and reports its previous status", async () => {
        await run("spawn_agent", { task_name: "alpha", message: "x" });
        const id = manager.listAgents()[0]?.id as string;
        const record = manager.getRecord(id)!;
        record.session = {
            abort: vi.fn(async () => {}),
            clearQueue: vi.fn(),
            sessionManager: { getSessionId: () => `child-${id}` },
            subscribe: vi.fn(() => () => {}),
        } as never;
        const interrupted = await run("interrupt_agent", { target: "alpha" });
        expect(JSON.parse(textOf(interrupted))).toEqual({ previous_status: "running" });
        expect(record.status).toBe("stopped");
    });

    it("attributes spawns from a child to its own record and depth", async () => {
        await run("spawn_agent", { task_name: "parent", message: "x" });
        const parentId = manager.listAgents()[0]?.id as string;
        const childCtx = {
            ...mockCtx,
            sessionManager: {
                getSessionId: () =>
                    (
                        manager.getRecord(parentId)!.session as {
                            sessionManager: { getSessionId(): string };
                        }
                    ).sessionManager.getSessionId(),
                buildContextEntries: vi.fn(() => []),
            },
        } as unknown as SubagentContext;
        const childSpawn = tool("spawn_agent", { id: parentId, depth: 1 });
        await childSpawn.execute(
            "call",
            { task_name: "child", message: "y" } as never,
            undefined,
            undefined,
            childCtx as never,
        );
        const child = manager.listAgents().find((r) => r.taskName === "/root/parent/child");
        expect(child?.depth).toBe(2);
        expect(child?.parentId).toBe(parentId);
        expect(child?.rootSessionId).toBe("root-session");
    });

    it("wait_agent wakes on completion events", async () => {
        const harness = makePi();
        const localManager = new AgentManager();
        const wait = vi.fn(
            (_timeout: number, signal?: AbortSignal) =>
                new Promise<string>((_resolve, reject) => {
                    signal?.addEventListener("abort", () => reject(new Error("Wait cancelled.")), {
                        once: true,
                    });
                }),
        );
        const localTools = createV2Tools(harness.pi, {
            manager: localManager,
            fleet: { ensureTimer: vi.fn(), update: vi.fn(), setPendingMail: vi.fn() } as never,
            getMessenger: () => ({ wait, observe: () => ({ pending: 0 }) }) as never,
            queueMail: () => true,
            spawn: vi.fn(),
        });
        const pending = localTools.wait_agent.execute(
            "call",
            { timeout_ms: 10_000 } as never,
            undefined,
            undefined,
            mockCtx as never,
        );
        harness.pi.events.emit("subagents:completed", {});
        const result = await pending;
        expect(textOf(result)).toContain("Wait completed.");
        void localManager.dispose();
    });

    it("surfaces the depth limit to a spawning child", async () => {
        manager.setMaxDepth(1);
        await run("spawn_agent", { task_name: "parent", message: "x" });
        const parentId = manager.listAgents()[0]?.id as string;
        const childCtx = {
            ...mockCtx,
            sessionManager: {
                getSessionId: () =>
                    (
                        manager.getRecord(parentId)!.session as {
                            sessionManager: { getSessionId(): string };
                        }
                    ).sessionManager.getSessionId(),
                buildContextEntries: vi.fn(() => []),
            },
        } as unknown as SubagentContext;
        const childSpawn = tool("spawn_agent", { id: parentId, depth: 1 });
        await expect(
            childSpawn.execute(
                "call",
                { task_name: "child", message: "y" } as never,
                undefined,
                undefined,
                childCtx as never,
            ),
        ).rejects.toThrow(/depth limit/);
    });
});
