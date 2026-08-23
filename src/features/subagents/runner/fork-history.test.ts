import { SessionManager } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { recentTurnEntries } from "./fork-history.ts";

describe("recent turn fork history", () => {
    it("keeps only the requested number of recent user turns", () => {
        const manager = SessionManager.inMemory("/");
        manager.appendMessage({ role: "user", content: "one", timestamp: 1 });
        manager.appendMessage({
            role: "assistant",
            content: [{ type: "text", text: "a1" }],
            api: "openai-completions",
            provider: "test",
            model: "m",
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 2,
        });
        manager.appendMessage({ role: "user", content: "two", timestamp: 3 });
        manager.appendMessage({ role: "user", content: "three", timestamp: 4 });
        manager.appendMessage({
            role: "assistant",
            content: [{ type: "text", text: "a3" }],
            api: "openai-completions",
            provider: "test",
            model: "m",
            usage: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                totalTokens: 0,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "stop",
            timestamp: 5,
        });

        const entries = recentTurnEntries(manager.buildContextEntries(), 2n);
        const messages = entries.flatMap((entry) =>
            entry.type === "message" ? [entry.message] : [],
        );
        expect(messages.map((message) => message.role)).toEqual(["user", "user", "assistant"]);
        expect(JSON.stringify(messages)).not.toContain("one");
        expect(JSON.stringify(messages)).not.toContain("a1");
    });
});
