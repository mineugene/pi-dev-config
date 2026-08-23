import { describe, expect, it } from "vitest";

import {
    formatCacheHitPercent,
    formatInsightPercent,
    formatThresholdTokens,
    formatUsageCost,
    formatUsageNumber,
    formatUsageTokens,
} from "./usage-format.ts";

describe("usage formatting", () => {
    it("formats cost bands", () => {
        expect(formatUsageCost(0)).toBe("-");
        expect(formatUsageCost(0.005)).toBe("$0.0050");
        expect(formatUsageCost(0.5)).toBe("$0.50");
        expect(formatUsageCost(9.5)).toBe("$9.50");
        expect(formatUsageCost(50)).toBe("$50.0");
        expect(formatUsageCost(150)).toBe("$150");
    });

    it("formats token and number counts", () => {
        expect(formatUsageTokens(0)).toBe("-");
        expect(formatUsageTokens(999)).toBe("999");
        expect(formatUsageTokens(8_200)).toBe("8.2k");
        expect(formatUsageTokens(128_000)).toBe("128k");
        expect(formatUsageTokens(2_000_000)).toBe("2.0M");
        expect(formatUsageNumber(0)).toBe("-");
        expect(formatUsageNumber(1_234)).toBe((1_234).toLocaleString());
    });

    it("formats cache and insight percentages", () => {
        expect(
            formatCacheHitPercent({ total: 0, input: 100, output: 0, cacheRead: 0, cacheWrite: 0 }),
        ).toBe("-");
        expect(
            formatCacheHitPercent({
                total: 0,
                input: 100,
                output: 0,
                cacheRead: 50,
                cacheWrite: 0,
            }),
        ).toBe("33%");
        expect(formatInsightPercent(12.34)).toBe("12%");
        expect(formatInsightPercent(1.24)).toBe("1.2%");
        expect(formatThresholdTokens(150_000)).toBe("150k");
    });
});
