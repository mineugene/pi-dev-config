import { describe, expect, it } from "vitest";

import { buildUsageData } from "./usage-stats.ts";

const NOW = new Date(2026, 11, 20, 12, 0, 0, 0);

function message(
    provider: string,
    model: string,
    timestamp: number,
    cost: number,
    input = 10,
): {
    provider: string;
    model: string;
    cost: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    timestamp: number;
} {
    return {
        provider,
        model,
        cost,
        input,
        output: 20,
        cacheRead: 5,
        cacheWrite: 7,
        timestamp,
    };
}

describe("buildUsageData", () => {
    it("buckets sessions into today, this week, last week, and all time", () => {
        const data = buildUsageData(
            [
                {
                    sessionId: "today",
                    messages: [message("anthropic", "sonnet", NOW.getTime(), 0.5)],
                },
                {
                    sessionId: "last-week",
                    messages: [
                        message(
                            "openai",
                            "gpt",
                            new Date(2026, 11, 10, 12, 0, 0, 0).getTime(),
                            0.25,
                        ),
                    ],
                },
            ],
            NOW,
        );

        expect(data.today.totals).toEqual({
            sessions: 1,
            messages: 1,
            cost: 0.5,
            tokens: { total: 37, input: 10, output: 20, cacheRead: 5, cacheWrite: 7 },
        });
        expect(data.thisWeek.totals.sessions).toBe(1);
        expect(data.lastWeek.totals.sessions).toBe(1);
        expect(data.allTime.totals.sessions).toBe(2);
        expect(data.allTime.providers.get("anthropic")?.models.get("sonnet")?.sessions.size).toBe(
            1,
        );
        expect(data.allTime.providers.get("openai")?.cost).toBe(0.25);
    });

    it("computes parallel-session insights above the threshold", () => {
        const base = NOW.getTime();
        const messages = Array.from({ length: 12 }, (_, index) =>
            message(`p${index}`, "m", base + index * 1_000, 1),
        );
        const sessions = ["s1", "s2", "s3", "s4"].map((sessionId, index) => ({
            sessionId,
            messages: messages.filter((_, i) => i % 4 === index),
        }));

        const data = buildUsageData(sessions, NOW);
        const insight = data.allTime.insights.insights.find((item) =>
            item.headline.includes("parallel"),
        );
        expect(insight?.percent).toBe(100);
        expect(data.allTime.totals.sessions).toBe(4);
    });

    it("returns empty insights for zero-cost periods", () => {
        const data = buildUsageData(
            [{ sessionId: "zero", messages: [message("p", "m", NOW.getTime(), 0)] }],
            NOW,
        );
        expect(data.allTime.insights.insights).toEqual([]);
    });
});
