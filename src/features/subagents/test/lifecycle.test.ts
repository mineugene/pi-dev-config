import type {
    AgentSession,
    ExtensionAPI,
    ExtensionContext,
    FileEntry,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../runner/agent-runner.js", () => ({
    runAgent: vi.fn(),
    resumeAgent: vi.fn(),
    steerAgent: vi.fn(),
    openAgentSession: vi.fn(),
}));

vi.mock("../runner/worktree.js", () => ({
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
    pruneWorktrees: vi.fn(),
}));

import { AgentManager } from "../lifecycle/agent-manager.ts";
import { openAgentSession, resumeAgent, runAgent } from "../runner/agent-runner.ts";

const model = {
    provider: "test",
    id: "m",
    name: "test model",
    reasoning: true,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 1000,
    maxTokens: 100,
} as never;

const pi = {
    getActiveTools: () => ["read"],
    getThinkingLevel: () => "off",
} as unknown as ExtensionAPI;

const ctx = {
    cwd: "/tmp",
    model,
    scopedModels: [{ model }],
    thinking: "off",
    modelRegistry: {
        find: (provider: string, id: string) =>
            provider === "test" && id === "m" ? model : undefined,
        getAll: () => [model],
        getAvailable: () => [model],
        getRegisteredProviderIds: () => [],
        getRegisteredProviderConfig: () => undefined,
    },
    sessionManager: {
        getSessionId: () => "root-session",
        buildContextEntries: () => [],
    },
    getSystemPrompt: () => "parent prompt",
    ui: { notify: vi.fn() },
} as unknown as ExtensionContext;

function makeSession(id: string, overrides: Record<string, unknown> = {}): AgentSession {
    return {
        model,
        messages: [],
        subscribe: vi.fn(() => () => {}),
        steer: vi.fn(async () => {}),
        abort: vi.fn(async () => {}),
        clearQueue: vi.fn(),
        dispose: vi.fn(),
        extensionRunner: { emit: vi.fn(async () => {}) },
        sessionManager: {
            getSessionId: () => id,
            getHeader: () => ({ type: "session", id, cwd: "/tmp" }),
            getBranch: () => [] as FileEntry[],
        },
        ...overrides,
    } as unknown as AgentSession;
}

describe("AgentManager lifecycle", () => {
    let manager: AgentManager;

    afterEach(() => {
        void manager.dispose();
        vi.mocked(runAgent).mockReset();
        vi.mocked(resumeAgent).mockReset();
        vi.mocked(openAgentSession).mockReset();
    });

    it("interrupts a turn without retiring the conversation, then resumes it", async () => {
        manager = new AgentManager();
        const session = makeSession("child-1");
        let resolveRun!: (result: { responseText: string; session: AgentSession }) => void;
        vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
            options.onSessionCreated?.(session);
            return await new Promise((resolve) => {
                resolveRun = resolve;
            });
        });
        session.abort = vi.fn(async () => {
            resolveRun({ responseText: "partial", session });
        });

        const id = manager.spawn(pi, ctx, "general", "work", {
            description: "work",
            taskName: "alpha",
        });
        expect(manager.getRecord(id)?.status).toBe("running");

        await expect(manager.interruptTurn(id)).resolves.toBe(true);
        expect(session.clearQueue).toHaveBeenCalled();
        expect(session.abort).toHaveBeenCalled();
        expect(manager.getRecord(id)?.status).toBe("stopped");

        vi.mocked(resumeAgent).mockResolvedValue("again");
        await expect(manager.sendInput(id, "continue")).resolves.toBe(true);
        await manager.getRecord(id)?.promise;
        expect(manager.getRecord(id)?.status).toBe("completed");
        expect(manager.getRecord(id)?.result).toBe("again");
    });

    it("retains a conversation when its runtime is disposed and reopens it", async () => {
        manager = new AgentManager();
        const session = makeSession("child-2");
        vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
            options.onSessionCreated?.(session);
            return { responseText: "done", session };
        });
        const id = manager.spawn(pi, ctx, "general", "work", {
            description: "work",
            taskName: "beta",
        });
        await manager.getRecord(id)?.promise;

        await manager.disposeRuntime(id);
        const record = manager.getRecord(id)!;
        expect(record.session).toBeUndefined();
        expect(record.retainedConversation?.sessionId).toBe("child-2");
        expect(record.retainedConversation?.entries).toHaveLength(1);

        const reopened = makeSession("child-2");
        vi.mocked(openAgentSession).mockResolvedValue(reopened);
        await expect(manager.reopen(pi, ctx, id)).resolves.toEqual({ completed: "done" });
        expect(openAgentSession).toHaveBeenCalledWith(
            expect.objectContaining({ cwd: "/tmp" }),
            "general",
            expect.objectContaining({
                conversation: expect.objectContaining({ sessionId: "child-2" }),
            }),
        );
        expect(manager.getRecord(id)?.session).toBe(reopened);
        expect(manager.getRecord(id)?.retainedConversation).toBeUndefined();
    });

    it("closes an agent subtree and keeps a recoverable tombstone", async () => {
        manager = new AgentManager();
        const session = makeSession("child-3");
        vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options) => {
            options.onSessionCreated?.(session);
            return { responseText: "done", session };
        });
        const id = manager.spawn(pi, ctx, "general", "work", {
            description: "work",
            taskName: "gamma",
        });
        await manager.getRecord(id)?.promise;

        await manager.close(id);
        expect(manager.getRecord(id)).toBeUndefined();
        const closed = manager.getClosedRecord(id);
        expect(closed?.recoverable).toBe(true);
        expect(session.dispose).toHaveBeenCalled();
    });
});
