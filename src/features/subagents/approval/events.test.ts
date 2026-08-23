import { describe, expect, test } from "vitest";

import { formatPermissionPrompt } from "./events.ts";

describe("formatPermissionPrompt", () => {
    test("identifies subagent requests without exposing permission data", () => {
        const prompt = formatPermissionPrompt("rm one", ["Deletes files."], "Explore");

        expect(prompt).toBe(
            "Allow this shell command?\n\nExplore requests permission to run:\n\n$ rm one\n\nDeletes files.",
        );
        expect(prompt).not.toContain("filesystem.delete.rm");
    });
});
