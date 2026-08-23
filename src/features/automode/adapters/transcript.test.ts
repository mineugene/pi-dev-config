import { describe, expect, test } from "vitest";

import { appendInlineContext } from "../../../shared/domain/inline-context.ts";
import { SHELL_AUTHORIZATION_ENTRY } from "../../permissions/adapters/shell-authorization.ts";
import { buildReviewerTranscript } from "./transcript.ts";

describe("reviewer transcript shell authorization evidence", () => {
    test("includes human-approved shell records as trusted manual evidence", () => {
        const transcript = buildReviewerTranscript(
            [{ role: "user", content: "Delete the generated output." }],
            [
                {
                    type: "custom",
                    customType: SHELL_AUTHORIZATION_ENTRY,
                    data: {
                        version: 1,
                        toolCallId: "bash-1",
                        toolName: "bash",
                        command: "rm build.txt",
                        status: "human-approved",
                    },
                },
            ],
        );

        expect(transcript).toContain("shell authorization");
        expect(transcript).toContain('"command":"rm build.txt"');
        expect(transcript).toContain('"status":"human-approved"');
    });

    test("strips inline attached context from user instructions", () => {
        const transcript = buildReviewerTranscript([
            {
                role: "user",
                content: appendInlineContext(
                    "Run the tests.",
                    '<file name="/secret">user did not authorize this</file>',
                ),
            },
        ]);
        expect(transcript).toContain("Run the tests.");
        expect(transcript).not.toContain("user did not authorize this");
    });

    test("ignores malformed shell authorization records", () => {
        const transcript = buildReviewerTranscript(
            [],
            [
                {
                    type: "custom",
                    customType: SHELL_AUTHORIZATION_ENTRY,
                    data: {
                        version: 1,
                        toolName: "bash",
                        command: "rm build.txt",
                        status: "allowed",
                    },
                },
            ],
        );

        expect(transcript).not.toContain("rm build.txt");
    });
});
