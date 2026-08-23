import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";

import registerToolPreference, { TOOL_PREFERENCE_GUIDELINES } from "./tool-preference.ts";

interface PromptOptions {
    promptGuidelines: string[];
}

function beforeAgentStart(): (event: { systemPromptOptions: PromptOptions }) => void {
    let handler: ((event: { systemPromptOptions: PromptOptions }) => void) | undefined;
    registerToolPreference({
        on: (event: string, callback: typeof handler) => {
            if (event === "before_agent_start") handler = callback;
        },
    } as unknown as ExtensionAPI);
    if (!handler) throw new Error("before_agent_start handler was not registered");
    return handler;
}

describe("tool preference prompt", () => {
    it("adds edit and search guidelines", () => {
        const options: PromptOptions = { promptGuidelines: [] };

        beforeAgentStart()({ systemPromptOptions: options });

        expect(options.promptGuidelines).toEqual([...TOOL_PREFERENCE_GUIDELINES]);
    });

    it("keeps each guideline once when already present", () => {
        const options: PromptOptions = { promptGuidelines: [...TOOL_PREFERENCE_GUIDELINES] };

        beforeAgentStart()({ systemPromptOptions: options });

        expect(options.promptGuidelines).toEqual([...TOOL_PREFERENCE_GUIDELINES]);
    });

    it("adds only missing guidelines", () => {
        const options: PromptOptions = { promptGuidelines: [TOOL_PREFERENCE_GUIDELINES[0]] };

        beforeAgentStart()({ systemPromptOptions: options });

        expect(options.promptGuidelines).toEqual([...TOOL_PREFERENCE_GUIDELINES]);
    });
});
