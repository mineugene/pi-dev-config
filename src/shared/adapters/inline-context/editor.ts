import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionEntryToContextMessages } from "@earendil-works/pi-coding-agent";

import { stripInlineContext } from "../../domain/inline-context.ts";

/** Hidden attachments replayed into chat/history must not appear in the editor. */
export function restoredInlineContextHistory(
    event: { reason?: string },
    ctx: ExtensionContext,
): string[] {
    if (event.reason === "startup" || ctx.hasUI === false || !ctx.sessionManager) return [];
    try {
        return ctx.sessionManager
            .buildContextEntries()
            .flatMap(sessionEntryToContextMessages)
            .flatMap((message) => {
                if (message.role !== "user") return [];
                const content = message.content;
                const text =
                    typeof content === "string"
                        ? content
                        : content
                              .filter((part) => part.type === "text")
                              .map((part) => (part.type === "text" ? part.text : ""))
                              .join("");
                return text ? [stripInlineContext(text)] : [];
            });
    } catch {
        return [];
    }
}

type EditorLike = {
    setText(text: string): void;
    addToHistory?(text: string): void;
};

/** Strip owned attachments from restored text and Up-arrow history. */
export function sanitizeInlineEditor<T extends EditorLike>(
    editor: T,
    history: readonly string[] = [],
): T {
    const setText = editor.setText.bind(editor);
    editor.setText = (text) => setText(stripInlineContext(text));
    const addToHistory = editor.addToHistory?.bind(editor);
    if (addToHistory) {
        editor.addToHistory = (text) => addToHistory(stripInlineContext(text));
        for (const text of history) editor.addToHistory?.(text);
    }
    return editor;
}
