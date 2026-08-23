import { expect, test } from "vitest";

import { appendInlineContext } from "../../domain/inline-context.ts";
import { restoredInlineContextHistory, sanitizeInlineEditor } from "./editor.ts";

test("sanitizes restored editor text and history", () => {
    const stored = appendInlineContext("Read @file.ts", "<file>hidden</file>");
    const history: string[] = [];
    const editor = {
        text: "",
        history,
        setText(text: string) {
            this.text = text;
        },
        addToHistory(text: string) {
            this.history.push(text);
        },
    };
    sanitizeInlineEditor(editor, [stored]);
    editor.setText(stored);
    expect(editor.text).toBe("Read @file.ts");
    expect(editor.history).toEqual(["Read @file.ts"]);

    editor.addToHistory(stored);
    expect(editor.history).toEqual(["Read @file.ts", "Read @file.ts"]);
});

test("recovers clean user text from restored session history", () => {
    const stored = appendInlineContext("Use $skill:demo", "<skill>hidden</skill>");
    const ctx = {
        hasUI: true,
        sessionManager: {
            buildContextEntries: () => [
                { type: "message", message: { role: "user", content: stored } },
                { type: "message", message: { role: "assistant", content: "reply" } },
            ],
        },
    } as unknown as Parameters<typeof restoredInlineContextHistory>[1];
    expect(restoredInlineContextHistory({ reason: "reload" }, ctx)).toEqual(["Use $skill:demo"]);
    expect(restoredInlineContextHistory({ reason: "startup" }, ctx)).toEqual([]);
});
