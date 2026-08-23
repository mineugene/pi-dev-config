import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import { appendInlineContext, stripInlineContext } from "../../domain/inline-context.ts";

const registered = new WeakSet<ExtensionAPI>();

export function registerInlineContextView(pi: ExtensionAPI): void {
    if (registered.has(pi)) return;
    registered.add(pi);
    pi.registerMarkdownTransformer((markdown, context) =>
        context.messageType === "user" ? stripInlineContext(markdown) : markdown,
    );
    pi.on("input", (event) => {
        const text = stripInlineContext(event.text);
        return text === event.text ? { action: "continue" } : { action: "transform", text };
    });
}

export function appendContextToMessageContent<T>(content: T, context: string): T {
    const suffix = appendInlineContext("", context);
    if (typeof content === "string") return (content + suffix) as T;
    if (!Array.isArray(content)) return content;
    const lastText = content
        .map((part) => (part as { type?: unknown } | null)?.type)
        .lastIndexOf("text");
    if (lastText < 0) return [...content, { type: "text", text: suffix }] as T;
    return content.map((part, index) =>
        index === lastText
            ? {
                  ...(part as Record<string, unknown>),
                  text: `${String((part as { text?: unknown }).text ?? "")}${suffix}`,
              }
            : part,
    ) as T;
}
