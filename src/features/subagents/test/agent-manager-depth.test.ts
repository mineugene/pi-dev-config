import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../lifecycle/agent-manager.ts";

vi.mock("../runner/agent-runner.js", () => ({
    runAgent: vi.fn(),
    resumeAgent: vi.fn(),
}));

vi.mock("../runner/worktree.js", () => ({
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(() => ({ hasChanges: false })),
    pruneWorktrees: vi.fn(),
}));

import { type RunOptions, runAgent } from "../runner/agent-runner.ts";

const mockPi = {} as unknown as ExtensionAPI;
const mockCtx = { cwd: "/tmp" } as unknown as ExtensionContext;
const tool = { name: "spawn_agent" } as never;

describe("AgentManager nesting depth", () => {
    let manager: AgentManager;

    afterEach(() => {
        void manager.dispose();
        vi.mocked(runAgent).mockReset();
    });

    function spawnRunning(parent?: { id: string; depth: number }): string {
        vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
        return manager.spawn(mockPi, mockCtx, "general", "task", {
            description: "d",
            ...(parent !== undefined ? { parent } : {}),
        });
    }

    it("refuses root spawns when maxDepth is 0", () => {
        manager = new AgentManager();
        manager.setMaxDepth(0);
        expect(() => spawnRunning()).toThrow("Subagent depth limit reached (maxDepth 0).");
        expect(manager.listAgents()).toHaveLength(0);
    });

    it("allows children of the root but not grandchildren at maxDepth 1", () => {
        manager = new AgentManager();
        manager.setMaxDepth(1);
        const childId = spawnRunning();
        const child = manager.getRecord(childId);
        expect(child?.depth).toBe(1);
        expect(child?.parentId).toBeUndefined();

        expect(() => spawnRunning({ id: childId, depth: 1 })).toThrow(/depth limit/);
    });

    it("records the parent and depth of nested agents when uncapped", () => {
        manager = new AgentManager();
        const childId = spawnRunning();
        const grandId = spawnRunning({ id: childId, depth: 1 });
        const grand = manager.getRecord(grandId);
        expect(grand?.depth).toBe(2);
        expect(grand?.parentId).toBe(childId);
    });

    it("gives child sessions the custom tools only where they may spawn", () => {
        manager = new AgentManager();
        manager.setMaxDepth(2);
        const factory = vi.fn(() => [tool]);
        manager.setChildTools(factory);

        const childId = spawnRunning();
        const childRun = vi.mocked(runAgent).mock.calls.at(-1)?.[3] as RunOptions;
        expect(childRun.customTools).toEqual([tool]);
        expect(factory).toHaveBeenLastCalledWith(childId, 1);

        const grandId = spawnRunning({ id: childId, depth: 1 });
        const grandRun = vi.mocked(runAgent).mock.calls.at(-1)?.[3] as RunOptions;
        expect(grandRun.customTools).toBeUndefined();
        expect(factory).toHaveBeenCalledTimes(1);

        expect(() => spawnRunning({ id: grandId, depth: 2 })).toThrow(/depth limit/);
    });

    it("reports the current cap through getMaxDepth", () => {
        manager = new AgentManager();
        expect(manager.getMaxDepth()).toBeUndefined();
        manager.setMaxDepth(3);
        expect(manager.getMaxDepth()).toBe(3);
        expect(manager.canSpawnFrom(2)).toBe(true);
        expect(manager.canSpawnFrom(3)).toBe(false);
    });
});
