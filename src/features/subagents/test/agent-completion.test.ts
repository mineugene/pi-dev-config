import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAgentCompletionHandler } from "../messaging/agent-completion.ts";
import type { AgentRecord } from "../state/types.ts";

function makeRecord(id: string, overrides: Partial<AgentRecord> = {}): AgentRecord {
    return {
        id,
        type: "general-purpose",
        description: `agent ${id}`,
        status: "completed",
        result: `result ${id}`,
        toolUses: 0,
        startedAt: 100,
        completedAt: 200,
        lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
        compactionCount: 0,
        depth: 1,
        generation: 1,
        parentSessionId: "root",
        prompt: "",
        toolCalls: [],
        omittedToolCalls: 0,
        failureHistory: [],
        invocation: {},
        ...overrides,
    };
}

function makeHarness(records: AgentRecord[] = []) {
    const byId = new Map(records.map((record) => [record.id, record]));
    const pi = {
        events: { emit: vi.fn() },
        appendEntry: vi.fn(),
        sendMessage: vi.fn(),
    };
    const onAgentFinishedUI = vi.fn();
    const completion = createAgentCompletionHandler({
        pi: pi as unknown as ExtensionAPI,
        getRecord: (id) => byId.get(id),
        onAgentFinishedUI,
    });

    return { completion, pi, onAgentFinishedUI };
}

describe("agent completion notifications", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("sends an individual completion after the hold window", () => {
        const record = makeRecord("a");
        const { completion, pi, onAgentFinishedUI } = makeHarness([record]);

        completion.onAgentComplete(record);

        expect(onAgentFinishedUI).toHaveBeenCalledWith("a");
        vi.advanceTimersByTime(199);
        expect(pi.sendMessage).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(pi.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ customType: "subagent-notification", display: true }),
            { deliverAs: "followUp", triggerTurn: true },
        );

        completion.dispose();
    });

    it("groups smart-mode agents that complete during batch debounce", () => {
        const a = makeRecord("a");
        const b = makeRecord("b");
        const { completion, pi } = makeHarness([a, b]);

        completion.trackSpawned("a", "smart");
        completion.trackSpawned("b", "smart");
        completion.onAgentComplete(a);
        completion.onAgentComplete(b);

        vi.advanceTimersByTime(100);
        expect(pi.sendMessage).not.toHaveBeenCalled();
        vi.advanceTimersByTime(200);

        expect(pi.sendMessage).toHaveBeenCalledOnce();
        expect(pi.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining(
                    "Background agent group completed: 2 agent(s) finished",
                ),
                details: expect.objectContaining({
                    others: [expect.objectContaining({ id: "b" })],
                }),
            }),
            { deliverAs: "followUp", triggerTurn: true },
        );

        completion.dispose();
    });

    it("notifies an async agent tracked alongside a smart group", () => {
        const asyncRecord = makeRecord("async");
        const a = makeRecord("a");
        const b = makeRecord("b");
        const { completion, pi } = makeHarness([asyncRecord, a, b]);

        completion.trackSpawned("async", "async");
        completion.trackSpawned("a", "smart");
        completion.trackSpawned("b", "smart");
        completion.onAgentComplete(asyncRecord);
        completion.onAgentComplete(a);
        completion.onAgentComplete(b);

        vi.advanceTimersByTime(300);

        expect(pi.sendMessage).toHaveBeenCalledTimes(2);
        expect(pi.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining("<task-id>async</task-id>"),
            }),
            { deliverAs: "followUp", triggerTurn: true },
        );
        expect(pi.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                content: expect.stringContaining(
                    "Background agent group completed: 2 agent(s) finished",
                ),
            }),
            { deliverAs: "followUp", triggerTurn: true },
        );

        completion.dispose();
    });

    it("emits a failed lifecycle event for an error record", () => {
        const record = makeRecord("a", { status: "error", error: "boom" });
        const { completion, pi } = makeHarness([record]);

        completion.onAgentComplete(record);

        expect(pi.events.emit).toHaveBeenCalledWith(
            "subagents:failed",
            expect.objectContaining({
                id: "a",
                error: "boom",
            }),
        );
        expect(pi.events.emit).not.toHaveBeenCalledWith("subagents:completed", expect.anything());

        completion.dispose();
    });

    it("carries the full result in the notification, not a retired-tool pointer", () => {
        const longResult = "x".repeat(5_000);
        const record = makeRecord("a", { result: longResult });
        const { completion, pi } = makeHarness([record]);

        completion.onAgentComplete(record);
        vi.runAllTimers();

        expect(pi.sendMessage).toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining(longResult) }),
            expect.anything(),
        );
        expect(pi.sendMessage).not.toHaveBeenCalledWith(
            expect.objectContaining({ content: expect.stringContaining("get_subagent_result") }),
            expect.anything(),
        );

        completion.dispose();
    });
});
