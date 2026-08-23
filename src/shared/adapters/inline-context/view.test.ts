import type { ExtensionAPI, MarkdownTransformer } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";

import { appendInlineContext, stripInlineContext } from "../../domain/inline-context.ts";
import { registerInlineContextView } from "./view.ts";

describe("inline context view", () => {
    test("strips owned context from user markdown and replayed input", () => {
        let transformer: MarkdownTransformer | undefined;
        let input: ((event: { text: string }) => unknown) | undefined;
        const pi = {
            registerMarkdownTransformer: (next: MarkdownTransformer) => {
                transformer = next;
            },
            on: (name: string, handler: unknown) => {
                if (name === "input") input = handler as (event: { text: string }) => unknown;
            },
        } as unknown as ExtensionAPI;
        registerInlineContextView(pi);
        registerInlineContextView(pi);

        const text = appendInlineContext("Ask", "<file>hidden</file>");
        expect(
            transformer?.(text, {
                messageType: "user",
                isStreaming: false,
                availableWidth: 80,
            }),
        ).toBe("Ask");
        expect(
            transformer?.(text, {
                messageType: "assistant",
                isStreaming: false,
                availableWidth: 80,
            }),
        ).toBe(text);
        expect(input?.({ text })).toEqual({ action: "transform", text: "Ask" });
        expect(input?.({ text: "plain" })).toEqual({ action: "continue" });
        expect(stripInlineContext(text)).toBe("Ask");
    });
});
