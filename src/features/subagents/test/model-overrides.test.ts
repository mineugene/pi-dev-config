import { beforeEach, describe, expect, test } from "vitest";
import { getAgentConfig, registerAgents } from "../config/agent-types.ts";
import { applyAgentModelOverrides } from "../config/model-overrides.ts";

describe("subagent model overrides", () => {
    beforeEach(() => registerAgents(new Map()));

    test("uses the routing preset draft for the default Explore agent", () => {
        applyAgentModelOverrides({
            routing: {
                presets: { default: { draft: { model: "openai/luna", thinkingLevel: "low" } } },
            },
        });

        expect(getAgentConfig("explore")?.model).toBe("openai/luna");
    });

    test("uses the active preset's draft model over the default preset's", () => {
        applyAgentModelOverrides(
            {
                routing: {
                    defaultPreset: "default",
                    presets: {
                        default: { draft: "openai/base" },
                        selected: { draft: "anthropic/haiku" },
                    },
                },
            },
            "selected",
        );

        expect(getAgentConfig("explore")?.model).toBe("anthropic/haiku");
    });

    test("prefers an explicit case-insensitive Explore override", () => {
        applyAgentModelOverrides({
            routing: { presets: { default: { draft: "openai/luna" } } },
            subagents: { Explore: { model: "anthropic/haiku" } },
        });

        expect(getAgentConfig("explore")?.model).toBe("anthropic/haiku");
    });

    test("restores the shipped default, which pins no model, on registry reload", () => {
        applyAgentModelOverrides({ routing: { presets: { default: { draft: "openai/luna" } } } });
        registerAgents(new Map());
        applyAgentModelOverrides({});

        expect(getAgentConfig("explore")?.model).toBeUndefined();
    });
});
