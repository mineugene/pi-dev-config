import { describe, expect, test } from "vitest";

import { parseSessionTreeJsonl, renderSessionTree } from "./session-tree.ts";

const lines = (entries: object[]) => entries.map((entry) => JSON.stringify(entry)).join("\n");

describe("session tree preview", () => {
    test("renders branches, active path, labels, and tool calls", () => {
        const entries = parseSessionTreeJsonl(
            lines([
                {
                    type: "session",
                    version: 3,
                    id: "s1",
                    timestamp: "2026-01-01T00:00:00Z",
                    cwd: "/repo",
                },
                {
                    type: "message",
                    id: "u1",
                    parentId: null,
                    timestamp: "2026-01-01T00:00:01Z",
                    message: { role: "user", content: "Inspect files" },
                },
                {
                    type: "message",
                    id: "a1",
                    parentId: "u1",
                    timestamp: "2026-01-01T00:00:02Z",
                    message: {
                        role: "assistant",
                        content: [
                            {
                                type: "toolCall",
                                id: "call-1",
                                name: "bash",
                                arguments: { command: "ls\n-l" },
                            },
                        ],
                    },
                },
                {
                    type: "message",
                    id: "t1",
                    parentId: "a1",
                    timestamp: "2026-01-01T00:00:03Z",
                    message: { role: "toolResult", toolCallId: "call-1", content: "ok" },
                },
                {
                    type: "message",
                    id: "u2",
                    parentId: "u1",
                    timestamp: "2026-01-01T00:00:04Z",
                    message: { role: "user", content: "Alternate branch" },
                },
                {
                    type: "label",
                    id: "l1",
                    parentId: "u2",
                    timestamp: "2026-01-01T00:00:05Z",
                    targetId: "u2",
                    label: "draft",
                },
                {
                    type: "session_info",
                    id: "i1",
                    parentId: "l1",
                    timestamp: "2026-01-01T00:00:06Z",
                    name: "Title",
                },
            ]),
        );

        const rendered = renderSessionTree(entries);
        expect(rendered).toContain("user: Inspect files");
        expect(rendered).toContain("├─   [bash: ls -l]");
        expect(rendered).toContain("└─ • [draft] user: Alternate branch");
        expect(rendered).not.toContain("Title");
    });

    test("skips malformed JSONL lines and reports empty trees", () => {
        expect(parseSessionTreeJsonl('bad\n{"type":"message"}\n')).toEqual([]);
        expect(() => renderSessionTree([])).toThrow(/no tree entries/);
    });
});
