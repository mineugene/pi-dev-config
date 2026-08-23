import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, test } from "vitest";

import { fitLine, sanitizeSingleLine, sanitizeText, wrapDisplayLines } from "./terminal-text.ts";

describe("terminal text sanitization", () => {
    test("strips ANSI/OSC controls, other control characters, and tabs", () => {
        const raw = "\u001b[31mred\u001b[0m\u001b]0;title\u0007\tline\u0000\nnext";
        const sanitized = sanitizeText(raw);

        expect(sanitized).not.toContain("\u001b");
        expect(sanitized).not.toContain("\u0007");
        expect(sanitized).not.toContain("\u0000");
        expect(sanitized).toContain("red  line");
        expect(sanitized).toContain("\nnext");
    });

    test("collapses multiline metadata into one physical line", () => {
        expect(sanitizeSingleLine("first\nsecond\r\nthird")).toBe("first second third");
    });
});

describe("terminal text layout", () => {
    test("fits complete lines to the available width and returns empty for no width", () => {
        expect(fitLine("hello", 0)).toBe("");
        expect(fitLine("hello", 4)).toContain("…");
        expect(visibleWidth(fitLine("hello", 4))).toBeLessThanOrEqual(4);
        expect(fitLine("hello", 10)).toBe("hello");
    });

    test("wraps long lines while preserving blank lines", () => {
        const lines = wrapDisplayLines("abcdefgh\n\nsecond", 4);

        expect(lines.length).toBeGreaterThan(3);
        expect(lines[lines.indexOf("")]).toBe("");
        expect(lines.join("")).toContain("second");
        expect(lines.every((line) => line.length <= 4)).toBe(true);
    });
});
