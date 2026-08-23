import { afterEach, describe, expect, test } from "vitest";

import { isSubagentProcess, withSubagentTier } from "./process-tier.ts";

const original = process.env.PIDEV_SUBAGENT;

afterEach(() => {
    if (original === undefined) delete process.env.PIDEV_SUBAGENT;
    else process.env.PIDEV_SUBAGENT = original;
});

describe("process tier", () => {
    test("reports subagent processes from the shared seam", () => {
        delete process.env.PIDEV_SUBAGENT;
        expect(isSubagentProcess()).toBe(false);
        process.env.PIDEV_SUBAGENT = "explore";
        expect(isSubagentProcess()).toBe(true);
    });

    test("serializes overlapping tier scopes and restores the previous value", async () => {
        delete process.env.PIDEV_SUBAGENT;
        const seen: string[] = [];
        let releaseFirst!: () => void;
        let markStarted!: () => void;
        const firstGate = new Promise<void>((resolve) => {
            releaseFirst = resolve;
        });
        const started = new Promise<void>((resolve) => {
            markStarted = resolve;
        });

        const first = withSubagentTier("general", async () => {
            markStarted();
            seen.push(process.env.PIDEV_SUBAGENT ?? "unset");
            await firstGate;
            seen.push(process.env.PIDEV_SUBAGENT ?? "unset");
        });
        const second = withSubagentTier("explore", async () => {
            seen.push(process.env.PIDEV_SUBAGENT ?? "unset");
        });

        try {
            await started;
            expect(process.env.PIDEV_SUBAGENT).toBe("general");
        } finally {
            releaseFirst();
            await Promise.all([first, second]);
        }
        expect(seen).toEqual(["general", "general", "explore"]);
        expect(process.env.PIDEV_SUBAGENT).toBeUndefined();
    });

    test("restores the previous value when an operation throws", async () => {
        process.env.PIDEV_SUBAGENT = "parent";
        await expect(
            withSubagentTier("explore", async () => {
                throw new Error("boom");
            }),
        ).rejects.toThrow("boom");
        expect(process.env.PIDEV_SUBAGENT).toBe("parent");
    });
});
