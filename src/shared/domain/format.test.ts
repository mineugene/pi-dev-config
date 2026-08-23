import { describe, expect, it } from "vitest";

import { formatClockTime } from "./format.ts";

describe("formatClockTime", () => {
    it("zero pads hours, minutes, and seconds", () => {
        expect(formatClockTime(new Date(2024, 0, 2, 9, 5, 7))).toBe("09:05:07");
    });

    it("renders midnight and late evening on a 24-hour clock", () => {
        expect(formatClockTime(new Date(2024, 0, 2, 0, 0, 0))).toBe("00:00:00");
        expect(formatClockTime(new Date(2024, 0, 2, 23, 59, 59))).toBe("23:59:59");
    });
});
