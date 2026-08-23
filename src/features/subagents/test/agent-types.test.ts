import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    getAgentConfig,
    getAvailableTypes,
    getConfig,
    registerAgents,
} from "../config/agent-types.ts";
import type { AgentManager } from "../lifecycle/agent-manager.ts";
import type { AgentConfig } from "../state/types.ts";
import { createV2Tools } from "../tools/v2-tools.ts";

function makeAgentConfig(overrides: Partial<AgentConfig> = {}): AgentConfig {
    return {
        name: "test-agent",
        description: "Test agent",
        builtinToolNames: ["read", "grep"],
        extensions: false,
        skills: false,
        systemPrompt: "You are a test agent.",
        promptMode: "replace",
        inheritContext: false,
        isolated: false,
        ...overrides,
    };
}

describe("agent type registry", () => {
    beforeEach(() => {
        registerAgents(new Map());
    });

    it("configures the built-in general agent", () => {
        const config = getConfig("general");

        expect(config.builtinToolNames).toEqual(["read", "bash", "edit", "write"]);
        expect(config.extensions).toEqual([expect.stringMatching(/[\\/]index\.(ts|js)$/)]);
        expect(config.skills).toBe(false);
        expect(config.promptMode).toBe("append");
    });

    it("scopes default explore to the bundled extension", () => {
        const config = getConfig("explore");

        expect(config.builtinToolNames).toEqual(["read", "ls", "bash"]);
        expect(config.extensions).toEqual([expect.stringMatching(/[\\/]index\.(ts|js)$/)]);
        expect(config.skills).toBe(false);
    });

    it("labels an explicit empty built-in tool scope as none", () => {
        registerAgents(
            new Map([
                [
                    "none",
                    makeAgentConfig({
                        name: "none",
                        description: "No tools.",
                        builtinToolNames: [],
                    }),
                ],
            ]),
        );
        const pi = { events: { on: vi.fn() }, on: vi.fn() } as unknown as ExtensionAPI;
        const spawn = Object.values(
            createV2Tools(pi, {
                manager: {} as unknown as AgentManager,
                fleet: {} as never,
                getMessenger: () => undefined,
                queueMail: () => false,
                spawn: vi.fn(),
            }),
        ).find((tool) => tool.name === "spawn_agent");

        expect(spawn?.description).toContain("- none: No tools. (Tools: none)");
    });

    describe("user agents", () => {
        it("registers and retrieves user agents", () => {
            registerAgents(
                new Map([
                    ["auditor", makeAgentConfig({ name: "auditor", description: "Auditor" })],
                ]),
            );

            expect(getAgentConfig("auditor")?.description).toBe("Auditor");
        });

        it("includes user agents in available types", () => {
            registerAgents(new Map([["auditor", makeAgentConfig({ name: "auditor" })]]));

            expect(getAvailableTypes()).toContain("auditor");
        });

        it("getConfig returns config for user agents", () => {
            registerAgents(
                new Map([
                    [
                        "auditor",
                        makeAgentConfig({
                            name: "auditor",
                            description: "Security auditor",
                            builtinToolNames: ["read", "grep"],
                            extensions: false,
                            skills: true,
                        }),
                    ],
                ]),
            );

            const config = getConfig("auditor");
            expect(config.displayName).toBe("auditor");
            expect(config.description).toBe("Security auditor");
            expect(config.builtinToolNames).toEqual(["read", "grep"]);
            expect(config.extensions).toBe(false);
            expect(config.skills).toBe(true);
        });

        it("clearing user agents works", () => {
            registerAgents(new Map([["auditor", makeAgentConfig({ name: "auditor" })]]));
            expect(getAgentConfig("auditor")).toBeDefined();

            registerAgents(new Map());
            expect(getAgentConfig("auditor")).toBeUndefined();
        });

        it("disabled agent is excluded from available types", () => {
            registerAgents(
                new Map([["auditor", makeAgentConfig({ name: "auditor", enabled: false })]]),
            );

            expect(getAvailableTypes()).not.toContain("auditor");
        });
    });
});
