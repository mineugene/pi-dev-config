import { describe, expect, it } from "vitest";

import { isPlainRecord, isRecord } from "./record.ts";

describe("record guards", () => {
    it("accepts objects and rejects primitives and null", () => {
        expect(isRecord({})).toBe(true);
        expect(isRecord([])).toBe(true);
        expect(isRecord(null)).toBe(false);
        expect(isRecord("x")).toBe(false);
    });

    it("excludes arrays from plain records", () => {
        expect(isPlainRecord({})).toBe(true);
        expect(isPlainRecord([])).toBe(false);
        expect(isPlainRecord(null)).toBe(false);
    });
});
