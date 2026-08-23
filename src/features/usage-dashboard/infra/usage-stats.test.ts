import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import { collectUsageData } from "./usage-stats.ts";

const originalAgentDir = process.env.PI_CODING_AGENT_DIR;
const tempDirs: string[] = [];

async function setupAgentDir() {
    const root = await mkdtemp(join(tmpdir(), "pidev-usage-stats-"));
    tempDirs.push(root);
    process.env.PI_CODING_AGENT_DIR = root;
    return root;
}

afterEach(async () => {
    if (originalAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = originalAgentDir;
    await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function sessionLine(sessionId: string): string {
    return JSON.stringify({ type: "session", id: sessionId });
}

function messageLine(provider: string, model: string, timestamp: number, tokens: number): string {
    return JSON.stringify({
        type: "message",
        timestamp: new Date(timestamp).toISOString(),
        message: {
            role: "assistant",
            provider,
            model,
            timestamp,
            usage: {
                input: tokens,
                output: 10,
                cacheRead: 5,
                cacheWrite: 2,
                cost: { total: 0.25 },
            },
        },
    });
}

describe("collectUsageData", () => {
    test("collects nested session files, dedupes duplicate messages, and skips malformed lines", async () => {
        const root = await setupAgentDir();
        const nested = join(root, "sessions", "project", "nested");
        await mkdir(nested, { recursive: true });
        await writeFile(
            join(nested, "a.jsonl"),
            [
                sessionLine("session-a"),
                messageLine("anthropic", "sonnet", 1_000, 100),
                "not json",
                "",
            ].join("\n"),
            "utf8",
        );
        await writeFile(
            join(nested, "b.jsonl"),
            [
                sessionLine("session-b"),
                messageLine("anthropic", "sonnet", 1_000, 100),
                messageLine("openai", "gpt", 2_000, 200),
            ].join("\n"),
            "utf8",
        );

        const data = await collectUsageData();

        expect(data?.allTime.totals.sessions).toBe(2);
        expect(data?.allTime.totals.messages).toBe(2);
        expect(data?.allTime.totals.cost).toBe(0.5);
        expect(data?.allTime.totals.tokens.total).toBe(100 + 10 + 2 + (200 + 10 + 2));
    });

    test("collects subagent usage records grouped by session and ignores incomplete records", async () => {
        const root = await setupAgentDir();
        const usageDir = join(root, "pidev", "usage");
        await mkdir(usageDir, { recursive: true });
        const record = (overrides: Record<string, unknown> = {}) =>
            JSON.stringify({
                type: "subagent_usage",
                subagent: "explore",
                sessionId: "child-1",
                timestamp: 3_000,
                provider: "google",
                model: "gemma",
                usage: {
                    input: 50,
                    output: 20,
                    cacheRead: 5,
                    cacheWrite: 1,
                    cost: { total: 0.1 },
                },
                ...overrides,
            });
        await writeFile(
            join(usageDir, "subagents.jsonl"),
            [
                record(),
                record({ model: undefined }),
                "bad json",
                record({ timestamp: 4_000, usage: { input: 5, output: 2, cost: { total: 0.02 } } }),
            ].join("\n"),
            "utf8",
        );

        const data = await collectUsageData();

        expect(data?.allTime.totals.sessions).toBe(1);
        expect(data?.allTime.totals.messages).toBe(2);
        expect(data?.allTime.totals.cost).toBeCloseTo(0.12);
        expect(data?.allTime.providers.get("google")?.models.get("gemma")?.messages).toBe(2);
    });

    test("returns null when aborted before collection completes", async () => {
        await setupAgentDir();
        const controller = new AbortController();
        controller.abort();

        await expect(collectUsageData(controller.signal)).resolves.toBeNull();
    });
});
