import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";

import {
    bindSubagentMessenger,
    createSubagentMessenger,
    type SubagentMessageDetails,
} from "./subagent-messages.ts";

const sender = { id: "child-1", type: "explore", title: "Explorer <1>" };

function harness() {
    const sent: Array<{
        message: { customType: string; content: string; display: boolean; details: unknown };
        options: unknown;
    }> = [];
    const pi = {
        sendMessage: vi.fn((message, options) => sent.push({ message, options })),
    };
    const onActivity = vi.fn();
    const messenger = createSubagentMessenger(
        pi as unknown as Pick<ExtensionAPI, "sendMessage">,
        onActivity,
    );
    return { messenger, onActivity, pi, sent };
}

describe("createSubagentMessenger", () => {
    test("persists escaped message content and tracks unread activity", () => {
        const h = harness();
        h.messenger.sessionStarted("session-1");

        expect(h.messenger.queueOnly("session-1", sender, "<allow>&do it", true, "completed")).toBe(
            true,
        );

        expect(h.sent[0]?.message.content).toContain("&lt;allow&gt;&amp;do it");
        expect(h.sent[0]?.message.content).toContain(
            "<sender_title>Explorer &lt;1&gt;</sender_title>",
        );
        expect(h.sent[0]?.message.details).toMatchObject({
            sender,
            message: "<allow>&do it",
            task: true,
            completion: "completed",
        });
        expect(h.messenger.observe()).toMatchObject({ pending: 1, pendingTasks: 1 });
        expect(h.onActivity).toHaveBeenCalledWith(1);
    });

    test("rejects delivery to the wrong session or after disposal", () => {
        const h = harness();
        h.messenger.sessionStarted("session-1");

        expect(h.messenger.queueOnly("other", sender, "hello")).toBe(false);
        h.messenger.dispose();
        expect(h.messenger.queueOnly("session-1", sender, "hello")).toBe(false);
        expect(h.sent).toHaveLength(0);
    });

    test("removes persisted messages from pending activity after context preparation", () => {
        const h = harness();
        h.messenger.sessionStarted("session-1");
        h.messenger.queueOnly("session-1", sender, "hello");
        const details = h.sent[0]?.message.details as SubagentMessageDetails;

        h.messenger.contextPrepared([
            { role: "user" },
            { role: "custom", details: { activityId: "other" } },
            { role: "custom", details },
        ]);

        expect(h.messenger.observe()).toMatchObject({ pending: 0, pendingTasks: 0 });
    });

    test("waits for existing mail, honors timeouts, and rejects on abort or session switch", async () => {
        const h = harness();
        h.messenger.sessionStarted("session-1");
        h.messenger.queueOnly("session-1", sender, "ready");
        await expect(h.messenger.wait(50)).resolves.toBe("mail");

        const empty = harness();
        empty.messenger.sessionStarted("session-1");
        await expect(empty.messenger.wait(5)).resolves.toBe("timeout");

        const controller = new AbortController();
        const waiting = empty.messenger.wait(1_000, controller.signal);
        controller.abort();
        await expect(waiting).rejects.toThrow("Wait cancelled.");

        const switched = empty.messenger.wait(1_000);
        empty.messenger.sessionStarted("session-2");
        await expect(switched).rejects.toThrow("Wait cancelled.");
    });
});

describe("bindSubagentMessenger", () => {
    test("wires hooks for input, compaction, settlement, and session starts", () => {
        const handlers = new Map<
            string,
            (event: Record<string, unknown>, ctx: ExtensionContext) => unknown
        >();
        const pi = {
            on: (
                event: string,
                handler: (event: Record<string, unknown>, ctx: ExtensionContext) => unknown,
            ) => handlers.set(event, handler),
        } as unknown as ExtensionAPI;
        const h = harness();
        const started = vi.fn();
        const start = bindSubagentMessenger(pi, h.messenger, started);
        const ctx = {
            hasPendingMessages: () => true,
            sessionManager: { getSessionId: () => "session-1" },
        } as unknown as ExtensionContext;

        start(ctx);
        expect(started).toHaveBeenCalledWith("session-1");
        expect(handlers.get("input")?.({ source: "extension" }, ctx)).toEqual({
            action: "continue",
        });
        expect(handlers.get("session_before_compact")?.({}, ctx)).toBeUndefined();

        h.messenger.queueOnly("session-1", sender, "task", true);
        expect(handlers.get("session_before_compact")?.({}, ctx)).toEqual({ cancel: true });
        expect(handlers.get("agent_before_settle")?.({}, ctx)).toEqual({ continue: true });
    });
});
