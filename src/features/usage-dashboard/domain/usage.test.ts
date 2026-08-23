import { describe, expect, test } from "vitest";

import { decodeSessionUsageEntry } from "./usage.ts";

describe("session usage decoding", () => {
    test("decodes session ids and assistant message usage", () => {
        expect(decodeSessionUsageEntry({ type: "session", id: "s1" })).toEqual({
            type: "session",
            sessionId: "s1",
        });
        const entry = decodeSessionUsageEntry({
            type: "message",
            timestamp: "2026-01-01T00:00:00.000Z",
            message: {
                role: "assistant",
                provider: "openai",
                model: "gpt",
                usage: {
                    input: 10,
                    output: 5,
                    cacheRead: 2,
                    cacheWrite: 1,
                    cost: { total: 0.25 },
                },
            },
        });
        expect(entry).toMatchObject({
            type: "message",
            message: {
                provider: "openai",
                model: "gpt",
                cost: 0.25,
                input: 10,
                output: 5,
                cacheRead: 2,
                cacheWrite: 1,
            },
        });
    });

    test("ignores legacy routing task entries", () => {
        expect(
            decodeSessionUsageEntry({
                type: "custom",
                customType: "pidev:routing-task",
                data: {},
            }),
        ).toBeUndefined();
    });
});
