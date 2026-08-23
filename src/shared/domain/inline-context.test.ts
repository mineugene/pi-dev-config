import { describe, expect, test } from "vitest";

import { appendInlineContext, stripInlineContext } from "./inline-context.ts";

describe("inline context markers", () => {
    test("appends and strips an owned block", () => {
        const original = "Read @foo.ts";
        const appended = appendInlineContext(original, "<file>foo</file>");
        expect(appended).toContain(original);
        expect(stripInlineContext(appended)).toBe(original);
    });

    test("does not strip lookalike tags", () => {
        const text = 'before <pidev-inline-context id="x">kept</pidev-inline-context> after';
        expect(stripInlineContext(text)).toBe(text);
    });
});
