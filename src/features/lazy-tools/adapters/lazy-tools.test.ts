import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import registerLazyTools, { DEFERRED_TOOL_NAMES } from "./lazy-tools.ts";

type Tool = {
    name: string;
    execute: (
        id: string,
        params: { query: string },
        signal: undefined,
        update: undefined,
        ctx: unknown,
    ) => Promise<{
        content: [{ type: "text"; text: string }];
        details: { matches: string[]; added: string[] };
    }>;
};

function register(
    initialActive = ["read", "grep", "find", "bash", "edit", "write", ...DEFERRED_TOOL_NAMES],
) {
    let active = initialActive;
    const tools: Tool[] = [];
    let sessionStart: ((event: unknown, ctx: unknown) => void) | undefined;
    let bound = false;
    const configured = new Set([...active, ...DEFERRED_TOOL_NAMES]);
    const api = {
        registerTool: (tool: Tool) => tools.push(tool),
        getActiveTools: () => {
            if (!bound) throw new Error("Extension API is not bound");
            return active;
        },
        getAllTools: () => {
            if (!bound) throw new Error("Extension API is not bound");
            return [
                ...tools,
                ...DEFERRED_TOOL_NAMES.map((name) => ({ name, description: `${name} tool` })),
            ];
        },
        setActiveTools: (next: string[]) => {
            if (!bound) throw new Error("Extension API is not bound");
            active = next.filter(
                (name) => configured.has(name) || tools.some((tool) => tool.name === name),
            );
        },
        on: (event: string, handler: (event: unknown, ctx: unknown) => void) => {
            if (event === "session_start") sessionStart = handler;
        },
    } as unknown as ExtensionAPI;
    registerLazyTools(api);
    const tool = tools.find((candidate) => candidate.name === "search_tools");
    if (!tool) throw new Error("search_tools was not registered");
    return {
        active: () => active,
        start: (branch: unknown[] = []) => {
            bound = true;
            sessionStart?.({}, { sessionManager: { getBranch: () => branch } });
        },
        tool,
    };
}

describe("lazy tool exposure", () => {
    it("advertises strict-prefer constrained sampling on search_tools", () => {
        const { tool } = register();
        const definition = tool as { constrainedSampling?: unknown };

        expect(definition.constrainedSampling).toEqual({
            type: "json_schema",
            strict: "prefer",
        });
    });

    it("points the model at planning before a multi-step task", () => {
        const { tool } = register();
        const definition = tool as { promptSnippet?: string; promptGuidelines?: string[] };

        expect(definition.promptSnippet).toContain("planning to-dos");
        expect(definition.promptGuidelines?.join(" ")).toMatch(/search_tools.*plan.*todo/);
    });

    it("publishes the optional tool catalogue", () => {
        expect(DEFERRED_TOOL_NAMES).toEqual([
            "todo",
            "ask_user_question",
            "spawn_agent",
            "send_message",
            "followup_task",
            "wait_agent",
            "interrupt_agent",
            "list_agents",
        ]);
    });

    it("keeps coding and discovery tools active at session start", () => {
        const { active, start } = register();
        start();

        expect(active()).toEqual(["read", "grep", "find", "bash", "edit", "write", "search_tools"]);
    });

    it("preserves every non-deferred safety tool", () => {
        const { active, start } = register([
            "read",
            "grep",
            "find",
            "bash",
            "edit",
            "write",
            "secret_scan",
            ...DEFERRED_TOOL_NAMES,
        ]);
        start();

        expect(active()).toContain("secret_scan");
    });

    it("activates matching deferred tools additively", async () => {
        const { active, start, tool } = register();
        start();

        const result = await tool.execute(
            "call",
            { query: "plan the tasks" },
            undefined,
            undefined,
            {},
        );

        expect(result.details).toEqual({ matches: ["todo"], added: ["todo"] });
        expect(active()).toEqual([
            "read",
            "grep",
            "find",
            "bash",
            "edit",
            "write",
            "search_tools",
            "todo",
        ]);
    });

    it("activates spawn_agent by its delegation keywords without loading the rest", async () => {
        const { active, start, tool } = register();
        start();

        await tool.execute("call", { query: "subagent delegation" }, undefined, undefined, {});

        expect(active()).toContain("spawn_agent");
        expect(active()).not.toContain("wait_agent");
        expect(active()).not.toContain("send_message");
    });

    it("treats duplicate activation as an additive no-op", async () => {
        const { active, start, tool } = register();
        start();

        await tool.execute("first", { query: "plan the tasks" }, undefined, undefined, {});
        const result = await tool.execute(
            "second",
            { query: "plan the tasks" },
            undefined,
            undefined,
            {},
        );

        expect(result.details.added).toEqual([]);
        expect(active().filter((name) => name === "todo")).toHaveLength(1);
    });

    it("restores tools activated earlier on the resumed branch", () => {
        const { active, start } = register();

        start([
            {
                type: "message",
                message: {
                    role: "toolResult",
                    toolName: "search_tools",
                    details: { added: ["todo"] },
                },
            },
        ]);

        expect(active()).toContain("todo");
    });

    it("reports unknown capabilities compactly without changing active tools", async () => {
        const { active, start, tool } = register();
        start();

        const result = await tool.execute(
            "call",
            { query: "database migration" },
            undefined,
            undefined,
            {},
        );

        expect(result.content[0].text).toBe(
            'No deferred tools match "database migration". Try agent, plan, question, result, or steer.',
        );
        expect(active()).toEqual(["read", "grep", "find", "bash", "edit", "write", "search_tools"]);
    });
});
