import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerAgents } from "../config/agent-types.ts";
import { AgentManager } from "../lifecycle/agent-manager.ts";
import type { RunOptions } from "../runner/agent-runner.ts";
import { runAgent } from "../runner/agent-runner.ts";
import { type SpawnDeps, type SpawnRequest, spawnBackgroundAgent } from "../tools/spawn.ts";

vi.mock("../runner/agent-runner.js", () => ({
    runAgent: vi.fn(() => new Promise(() => {})),
    resumeAgent: vi.fn(),
}));

vi.mock("../runner/worktree.js", () => ({
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
    pruneWorktrees: vi.fn(),
}));

describe("spawnBackgroundAgent", () => {
    let cwd: string;
    let manager: AgentManager;
    let deps: SpawnDeps;
    let ctx: ExtensionContext;

    beforeEach(() => {
        cwd = mkdtempSync(join(tmpdir(), "spawn-test-"));
        registerAgents(new Map());
        manager = new AgentManager();
        ctx = {
            cwd,
            model: undefined,
            sessionManager: { getSessionId: () => "session-1" },
            ui: { notify: vi.fn() },
        } as unknown as ExtensionContext;
        deps = {
            pi: {
                events: { emit: vi.fn() },
                getThinkingLevel: () => "off",
            } as unknown as ExtensionAPI,
            manager,
            agentActivity: new Map(),
            fleet: { ensureTimer: vi.fn(), update: vi.fn() } as never,
            reloadCustomAgents: vi.fn(),
            isScopeModelsEnabled: () => false,
            getDefaultJoinMode: () => "smart",
            trackSpawned: vi.fn(),
        };
    });

    afterEach(() => {
        void manager.dispose();
        rmSync(cwd, { recursive: true, force: true });
        vi.mocked(runAgent).mockClear();
    });

    function request(overrides: Partial<SpawnRequest> = {}): SpawnRequest {
        return {
            toolCallId: "call-1",
            agentType: undefined,
            taskName: "alpha",
            prompt: "look",
            ctx,
            ...overrides,
        };
    }

    it("rejects an unknown agent type without creating a record", () => {
        expect(() => spawnBackgroundAgent(deps, request({ agentType: "nope" }))).toThrow(
            'Unknown agent type "nope".',
        );
        expect(manager.listAgents()).toHaveLength(0);
    });

    it("forks full history by default and honours an explicit fork choice", () => {
        spawnBackgroundAgent(deps, request());
        expect(vi.mocked(runAgent).mock.calls.at(-1)?.[3]).toMatchObject({
            inheritContext: true,
        } satisfies Partial<RunOptions>);

        spawnBackgroundAgent(deps, request({ taskName: "beta", inheritContext: false }));
        expect(vi.mocked(runAgent).mock.calls.at(-1)?.[3]).toMatchObject({
            inheritContext: false,
        } satisfies Partial<RunOptions>);
    });

    it("enforces native session scopedModels for explicit overrides", () => {
        const inside = { provider: "test", id: "inside", name: "inside" } as never;
        const outside = { provider: "test", id: "outside", name: "outside" } as never;
        ctx.scopedModels = [{ model: inside }];
        ctx.modelRegistry = {
            getAvailable: () => [inside, outside],
            find: (provider: string, id: string) =>
                [inside, outside].find(
                    (model) =>
                        (model as { provider: string; id: string }).provider === provider &&
                        (model as { provider: string; id: string }).id === id,
                ),
        } as never;

        expect(() => spawnBackgroundAgent(deps, request({ model: "test/outside" }))).toThrow(
            "Model not in scope",
        );
        expect(() => spawnBackgroundAgent(deps, request({ model: "test/inside" }))).not.toThrow();
    });
});
