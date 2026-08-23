import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
    ExtensionAPI,
    ExtensionContext,
    ToolCallEvent,
} from "@earendil-works/pi-coding-agent";
import { type Component, Text } from "@earendil-works/pi-tui";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import type { PiDevConfig } from "../../../shared/infra/config.ts";
import registerPermissions from "../../permissions/adapters/permissions.ts";
import registerAutoMode, { normalizeAutoModeConfig, parseAutoModeDecision } from "./index.ts";

function model(id: string, provider = "test"): Model<Api> {
    return {
        id,
        name: id,
        provider,
        api: "openai-completions",
        baseUrl: "https://example.test",
        reasoning: true,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 128_000,
        maxTokens: 4_096,
    };
}

function assistantMessage(
    text: string,
    overrides: Partial<AssistantMessage> = {},
): AssistantMessage {
    return {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "test",
        model: "reviewer",
        usage: {
            input: 10,
            output: 5,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 15,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: "stop",
        timestamp: Date.now(),
        ...overrides,
    };
}

type Handler = (
    event: Record<string, unknown>,
    ctx: ExtensionContext,
) => Promise<unknown> | unknown;

function createHarness(
    config: PiDevConfig = { permissions: { mode: "auto" } },
    options: {
        response?: AssistantMessage | Error;
        responseGates?: Array<Promise<void>>;
        hasUI?: boolean;
        select?: string;
        selectResponses?: string[];
        reviewerModel?: Model<Api>;
        signal?: AbortSignal;
    } = {},
) {
    const handlers = new Map<string, Handler[]>();
    const calls: Array<{
        model: Model<Api>;
        context: { messages: unknown[] };
        options: Record<string, unknown>;
    }> = [];
    const usage: Array<Record<string, unknown>> = [];
    const selectResponses = [...(options.selectResponses ?? [])];
    const select = vi.fn(async () => selectResponses.shift() ?? options.select ?? "Deny");
    const setStatus = vi.fn();
    let toolRendererResolver: ((toolName: string, next: () => unknown) => unknown) | undefined;
    const reviewer = options.reviewerModel ?? model("reviewer");
    const current = model("current");
    const branch: unknown[] = [];
    const pi = {
        on: (event: string, handler: Handler) => {
            const list = handlers.get(event) ?? [];
            list.push(handler);
            handlers.set(event, list);
        },
        registerFlag: vi.fn(),
        registerShortcut: vi.fn(),
        getFlag: vi.fn(() => false),
        getActiveTools: vi.fn(() => ["bash", "read", "edit", "write"]),
        appendUsage: (record: Record<string, unknown>) => usage.push(record),
        appendEntry: vi.fn(),
        registerToolRenderer: (resolver: (toolName: string, next: () => unknown) => unknown) => {
            toolRendererResolver = resolver;
        },
        events: { emit: vi.fn(), on: vi.fn(() => () => {}) },
    } as unknown as ExtensionAPI;
    const sessionManager = {
        getEntries: () => branch,
        getBranch: () => branch,
        getSessionId: () => "test-session",
        getCwd: () => "/repo",
        buildContextEntries: () => [],
    };
    const ctx = {
        cwd: "/repo",
        hasUI: options.hasUI ?? false,
        ui: { notify: vi.fn(), select, setStatus },
        sessionManager,
        model: current,
        signal: options.signal,
        modelRegistry: {
            getAvailable: () => [reviewer, current],
            getAll: () => [reviewer, current],
            find: (provider: string, id: string) =>
                [reviewer, current].find(
                    (candidate) => candidate.provider === provider && candidate.id === id,
                ),
            streamSimple: (
                target: Model<Api>,
                context: { messages: unknown[] },
                streamOptions: Record<string, unknown>,
            ) => {
                const callIndex = calls.length;
                calls.push({ model: target, context, options: streamOptions });
                return {
                    result: async () => {
                        await options.responseGates?.[callIndex];
                        if (options.response instanceof Error) throw options.response;
                        return (
                            options.response ??
                            assistantMessage(
                                '{"outcome":"allow","rationale":"Routine local change."}',
                            )
                        );
                    },
                };
            },
        },
    } as unknown as ExtensionContext;
    const emit = async (event: string, payload: Record<string, unknown> = {}) => {
        for (const handler of handlers.get(event) ?? []) await handler(payload, ctx);
    };
    registerAutoMode(pi, { current: config });
    registerPermissions(pi, { current: config });
    void emit("session_start", { type: "session_start", reason: "startup" });
    onTestFinished(async () => {
        await emit("session_shutdown", {});
    });
    let callSequence = 0;
    const toolCall = async (command: string, toolCallId = `bash-${++callSequence}`) => {
        const handler = handlers.get("tool_call")?.[0];
        if (!handler) throw new Error("missing tool_call handler");
        return handler(
            {
                type: "tool_call",
                toolCallId,
                toolName: "bash",
                input: { command },
            } satisfies ToolCallEvent as unknown as Record<string, unknown>,
            ctx,
        );
    };
    const seedAssistantToolCalls = (calls: Array<{ id: string; command: string }>) => {
        branch.push({
            type: "message",
            id: "assistant-tool-calls",
            parentId: null,
            timestamp: new Date().toISOString(),
            message: assistantMessage("", {
                content: calls.map((call) => ({
                    type: "toolCall" as const,
                    id: call.id,
                    name: "bash",
                    arguments: { command: call.command },
                })),
            }),
        });
    };
    const renderBashCall = (
        toolCallId: string,
        command: string,
        extra: { executionStarted?: boolean; durationMs?: number } = {},
    ): string[] => {
        if (!toolRendererResolver) throw new Error("missing tool renderer");
        const base = {
            renderCall: () => new Text(`$ ${command}`, 0, 0),
            renderResult: () => new Text("", 0, 0),
        };
        const resolved = toolRendererResolver("bash", () => base) as {
            renderCall?: (args: { command: string }, theme: unknown, context: unknown) => Component;
        };
        const component = resolved.renderCall?.(
            { command },
            { fg: (_colour: string, text: string) => text },
            {
                state: {},
                toolCallId,
                args: { command },
                invalidate: vi.fn(),
                executionStarted: extra.executionStarted ?? false,
                durationMs: extra.durationMs,
            },
        );
        return component ? [...component.render(120)].map((line) => line.trimEnd()) : [];
    };
    return {
        calls,
        ctx,
        emit,
        renderBashCall,
        seedAssistantToolCalls,
        select,
        setStatus,
        toolCall,
        usage,
    };
}

describe("parseAutoModeDecision", () => {
    it("accepts allow and deny outcomes with optional detail", () => {
        expect(parseAutoModeDecision('{"outcome":"allow"}')).toEqual({
            risk_level: "low",
            user_authorization: "unknown",
            outcome: "allow",
            rationale: "Auto-review returned a low-risk allow decision.",
        });
        expect(
            parseAutoModeDecision(
                '{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"Deletes production data."}',
            ),
        ).toEqual({
            risk_level: "high",
            user_authorization: "low",
            outcome: "deny",
            rationale: "Deletes production data.",
        });
    });

    it("rejects malformed or invalid decisions", () => {
        expect(() => parseAutoModeDecision("no json")).toThrow("did not return JSON");
        expect(() => parseAutoModeDecision('{"outcome":"maybe"}')).toThrow("invalid outcome");
        expect(() => parseAutoModeDecision('{"outcome":"allow","risk_level":"extreme"}')).toThrow(
            "invalid risk_level",
        );
    });
});

describe("normalizeAutoModeConfig", () => {
    it("drops malformed config fields and keeps valid ones", () => {
        expect(normalizeAutoModeConfig(null)).toEqual({});
        expect(
            normalizeAutoModeConfig({
                model: " test/reviewer ",
                thinking: "high",
                policy: "custom",
            }),
        ).toEqual({ model: "test/reviewer", thinking: "high", policy: "custom" });
        expect(normalizeAutoModeConfig({ model: 1, thinking: "off", policy: 2 })).toEqual({});
    });
});

describe("Automode Bash review", () => {
    it("allows an approval-gated Bash command through the reviewer without a human prompt", async () => {
        const harness = createHarness({
            permissions: { mode: "auto" },
            autoMode: { model: "test/reviewer", thinking: "high" },
        });

        await expect(harness.toolCall("rm old-build.txt")).resolves.toBeUndefined();
        expect(harness.select).not.toHaveBeenCalled();
        expect(harness.calls).toHaveLength(1);
        expect(harness.calls[0]?.model.id).toBe("reviewer");
        expect(harness.calls[0]?.options.reasoning).toBe("high");
        expect(JSON.stringify(harness.calls[0]?.context.messages)).toContain("rm old-build.txt");
        expect(harness.usage[0]).toMatchObject({
            kind: "auto_mode",
            provider: "test",
            model: "reviewer",
        });
        expect(harness.setStatus.mock.calls.some(([key]) => key === "automode")).toBe(false);
    });

    it("escalates reviewer denial to the human in auto mode with its rationale", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            {
                hasUI: true,
                select: "Deny",
                response: assistantMessage(
                    '{"outcome":"deny","risk_level":"high","user_authorization":"low","rationale":"Broad deletion."}',
                ),
            },
        );

        await expect(harness.toolCall("rm old-build.txt")).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        expect(harness.select).toHaveBeenCalledWith(
            expect.stringContaining("Broad deletion."),
            ["Allow", "Allow for this session", "Deny"],
            expect.any(Object),
        );
        expect(harness.setStatus.mock.calls.some(([key]) => key === "automode")).toBe(false);
    });

    it("accepts a human override after reviewer denial", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            {
                hasUI: true,
                select: "Allow",
                response: assistantMessage('{"outcome":"deny","rationale":"Needs approval."}'),
            },
        );

        await expect(harness.toolCall("rm old-build.txt")).resolves.toBeUndefined();
    });

    it("denies without UI using the reviewer rationale", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            {
                response: assistantMessage(
                    '{"outcome":"deny","risk_level":"high","rationale":"Unsafe target."}',
                ),
            },
        );

        await expect(harness.toolCall("rm old-build.txt")).resolves.toEqual({
            block: true,
            reason: "Permissions: Automode denied Bash: Unsafe target.",
        });
        expect(harness.select).not.toHaveBeenCalled();
    });

    it("fails closed when the reviewer errors instead of asking the human", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            {
                hasUI: true,
                select: "Allow",
                response: assistantMessage("", {
                    stopReason: "error",
                    errorMessage: "provider unavailable",
                }),
            },
        );

        await expect(harness.toolCall("rm old-build.txt")).resolves.toEqual({
            block: true,
            reason: "Permissions: Automode review failed closed: provider unavailable",
        });
        expect(harness.select).not.toHaveBeenCalled();
    });

    it("fails closed on malformed reviewer output", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            { hasUI: true, response: assistantMessage("not json") },
        );

        await expect(harness.toolCall("rm old-build.txt")).resolves.toEqual({
            block: true,
            reason: expect.stringContaining("Permissions: Automode review failed closed:"),
        });
        expect(harness.select).not.toHaveBeenCalled();
    });

    it("skips the reviewer for tree-sitter-cleared commands and hard denials", async () => {
        const harness = createHarness({ permissions: { mode: "auto" } });

        await expect(harness.toolCall("cat README.md")).resolves.toBeUndefined();
        await expect(harness.toolCall("rm old-build.txt")).resolves.toBeUndefined();
        harness.calls.length = 0;
        await expect(harness.toolCall("cat .env")).resolves.toEqual({
            block: true,
            reason: "Permissions: operation is denied by policy.",
        });
        expect(harness.calls).toHaveLength(0);
    });

    it("does not run in guarded mode", async () => {
        const harness = createHarness(
            { permissions: { mode: "guarded" } },
            { hasUI: true, select: "Allow" },
        );

        await expect(harness.toolCall("rm old-build.txt")).resolves.toBeUndefined();
        expect(harness.calls).toHaveLength(0);
        expect(harness.select).toHaveBeenCalledOnce();
    });

    it("does not turn a reviewer allow into a session grant", async () => {
        const harness = createHarness({ permissions: { mode: "auto" } });

        await expect(harness.toolCall("rm one.txt", "b1")).resolves.toBeUndefined();
        await expect(harness.toolCall("rm two.txt", "b2")).resolves.toBeUndefined();
        expect(harness.calls).toHaveLength(2);
    });

    it("uses an existing human session grant before calling the reviewer", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            {
                hasUI: true,
                select: "Allow for this session",
                response: assistantMessage('{"outcome":"deny","rationale":"Needs approval."}'),
            },
        );

        await expect(harness.toolCall("rm one.txt", "b1")).resolves.toBeUndefined();
        await expect(harness.toolCall("rm one.txt", "b2")).resolves.toBeUndefined();
        expect(harness.calls).toHaveLength(1);
        expect(harness.select).toHaveBeenCalledOnce();
    });

    it("reuses a human family grant after an Automode denial without reviewing again", async () => {
        const harness = createHarness(
            { permissions: { mode: "auto" } },
            {
                hasUI: true,
                selectResponses: ["Allow similar commands this session"],
                response: assistantMessage('{"outcome":"deny","rationale":"Needs approval."}'),
            },
        );

        await expect(harness.toolCall("sed -i 's/a/b/' src/one.ts", "b1")).resolves.toBeUndefined();
        await expect(harness.toolCall("sed -n '1,10p' src/two.ts", "b2")).resolves.toBeUndefined();
        await expect(harness.toolCall("sed 's/x/y/' src/three.ts", "b3")).resolves.toBeUndefined();
        expect(harness.calls).toHaveLength(1);
        expect(harness.select).toHaveBeenCalledOnce();
    });

    it("reviews sibling Bash calls concurrently and then prompts for them sequentially", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const harness = createHarness(
            {
                permissions: { mode: "auto" },
                autoMode: { model: "test/reviewer", thinking: "high" },
            },
            {
                hasUI: true,
                responseGates: [gate, gate],
                response: assistantMessage(
                    '{"outcome":"deny","risk_level":"high","rationale":"Review the deletion target."}',
                ),
            },
        );
        harness.seedAssistantToolCalls([
            { id: "b1", command: "rm one.txt" },
            { id: "b2", command: "rm two.txt" },
        ]);

        const first = harness.toolCall("rm one.txt", "b1");
        await vi.waitFor(() => expect(harness.calls).toHaveLength(2));
        expect(harness.renderBashCall("b1", "rm one.txt")).toContain(
            "Reviewing... · test/reviewer",
        );
        expect(harness.renderBashCall("b2", "rm two.txt")).toContain(
            "Reviewing... · test/reviewer",
        );
        release();
        await expect(first).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        await expect(harness.toolCall("rm two.txt", "b2")).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        expect(harness.calls).toHaveLength(2);
        expect(harness.select).toHaveBeenCalledTimes(2);
        expect(harness.renderBashCall("b1", "rm one.txt")).toEqual(["$ rm one.txt"]);
    });

    it("shows the approved reviewer while the command runs and hands it to the result row after", async () => {
        const harness = createHarness({
            permissions: { mode: "auto" },
            autoMode: { model: "test/reviewer", thinking: "high" },
        });
        await harness.toolCall("rm one.txt", "b1");

        expect(harness.renderBashCall("b1", "rm one.txt", { executionStarted: true })).toEqual([
            "$ rm one.txt",
            "",
            "Reviewed by test/reviewer",
        ]);
        expect(
            harness.renderBashCall("b1", "rm one.txt", { executionStarted: true, durationMs: 12 }),
        ).toEqual(["$ rm one.txt"]);
    });

    it("returns promptly on abort and records late reviewer usage without allowing the command", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const controller = new AbortController();
        const harness = createHarness(
            {
                permissions: { mode: "auto" },
                autoMode: { model: "test/reviewer", thinking: "high" },
            },
            {
                responseGates: [gate],
                response: assistantMessage('{"outcome":"allow","rationale":"Routine."}'),
                signal: controller.signal,
            },
        );

        const pending = harness.toolCall("rm old-build.txt", "late-1");
        await vi.waitFor(() => expect(harness.calls).toHaveLength(1));
        controller.abort();
        await expect(pending).resolves.toEqual({
            block: true,
            reason: expect.stringContaining("Permissions: Automode review failed closed:"),
        });
        expect(harness.usage).toHaveLength(0);

        release();
        await vi.waitFor(() => expect(harness.usage).toHaveLength(1));
        expect(harness.usage[0]).toMatchObject({
            kind: "auto_mode",
            provider: "test",
            model: "reviewer",
        });
    });
});
