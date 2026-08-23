import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
    ExtensionAPI,
    ExtensionCommandContext,
    ExtensionContext,
    ModelRoute,
    ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { describe, expect, test, vi } from "vitest";

import {
    ROUTING_MODEL_ENTRY,
    ROUTING_PRESET_ENTRY,
    ROUTING_PROVIDER,
} from "../../../shared/domain/routing.ts";
import type { PiDevConfig } from "../../../shared/infra/config.ts";
import registerRouting, { activeRoutingPreset } from "./routing.ts";

function model(id: string, provider = "test", compat?: Record<string, unknown>): Model<Api> {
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
        ...(compat ? { compat } : {}),
    };
}

const config: PiDevConfig = {
    routing: {
        defaultPreset: "general",
        presets: {
            general: {
                draft: { model: "test/base", thinkingLevel: "low" },
            },
            other: {
                draft: { model: "test/other", thinkingLevel: "medium" },
            },
        },
    },
};

type Json = Record<string, unknown>;
type TestEntry = Json;
type Handler = (event: Json, ctx: ExtensionContext) => Promise<unknown> | unknown;
type EntryRendererFn = (entry: unknown, options: unknown, theme: unknown) => unknown;
type RouteFn = (
    request: ModelRouteRequest,
    ctx: ExtensionContext,
) => Promise<ModelRoute> | ModelRoute;
interface SentMessage {
    customType: string;
    content: string;
    details?: Json;
}
type Command = { handler: (args: string, ctx: ExtensionCommandContext) => Promise<void> };

function assistantMessage(
    id: string,
    text: string,
    options: {
        stopReason?: AssistantMessage["stopReason"];
        errorMessage?: string;
        totalTokens?: number;
    } = {},
): AssistantMessage {
    const total = options.totalTokens ?? 10;
    return {
        role: "assistant",
        content: [{ type: "text", text }],
        api: "openai-completions",
        provider: "test",
        model: id,
        usage: {
            input: total,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: total,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        },
        stopReason: options.stopReason ?? "stop",
        ...(options.errorMessage === undefined ? {} : { errorMessage: options.errorMessage }),
        timestamp: Date.now(),
    };
}

// Simpler harness dedicated to route(), command, and hook tests.
function harness(
    options: {
        cfg?: PiDevConfig;
        branch?: TestEntry[];
        responses?: Record<string, AssistantMessage | Error>;
        responseGate?: Promise<void>;
        currentModel?: { provider: string; id: string };
    } = {},
) {
    const cfg = options.cfg ?? config;
    const physical = [
        { ...model("base"), promptCache: { short: 300, long: 3600 } },
        model("judge"),
        model("escalate"),
        model("reviewer"),
        model("other"),
        model("sibling", "vendor"),
        model("midconv", "test", { supportsMidConvoEffort: true }),
    ];
    const branch: TestEntry[] = options.branch ?? [];
    const routes = new Map<string, RouteFn>();
    const handlers = new Map<string, Handler>();
    const renderers = new Map<string, EntryRendererFn>();
    const commands = new Map<string, Command>();
    const sent: SentMessage[] = [];
    const usage: Json[] = [];
    const statuses: Array<[string, string | undefined]> = [];
    const notified: Array<[string, string | undefined]> = [];
    const calls: Array<{ model: string; prompt: string }> = [];
    const setModels: string[] = [];
    let stale = false;
    const assertActive = (): void => {
        if (stale)
            throw new Error("This extension ctx is stale after session replacement or reload.");
    };
    let ctxModel: Json | Model<Api> = options.currentModel ?? {
        provider: ROUTING_PROVIDER,
        id: "standard",
        api: "pi-virtual",
    };
    const ctx = {
        model: ctxModel,
        signal: undefined,
        hasUI: true,
        isIdle: vi.fn(() => true),
        waitForIdle: vi.fn(async () => {}),
        ui: {
            notify: vi.fn((message: string, level?: string) => {
                assertActive();
                notified.push([message, level]);
            }),
            select: vi.fn(),
            setStatus: vi.fn((key: string, value?: string) => {
                assertActive();
                statuses.push([key, value]);
            }),
        },
        sessionManager: { getBranch: () => branch, getEntries: () => branch },
        modelRegistry: {
            getAvailable: () => physical,
            find: (provider: string, id: string) => {
                if (provider === ROUTING_PROVIDER) return { provider, id, api: "pi-virtual" };
                return physical.find((item) => item.provider === provider && item.id === id);
            },
            streamSimple: (
                target: Model<Api>,
                context: { messages: Array<{ content: string }> },
            ) => {
                calls.push({
                    model: target.id,
                    prompt: String(context.messages[0]?.content ?? ""),
                });
                return {
                    result: async () => {
                        if (options.responseGate) await options.responseGate;
                        const response =
                            options.responses?.[target.id] ??
                            assistantMessage(target.id, "APPROVE");
                        if (response instanceof Error) throw response;
                        return response;
                    },
                };
            },
        },
    } as unknown as ExtensionContext;
    const pi = {
        on(name: string, handler: Handler) {
            handlers.set(name, handler);
        },
        registerVirtualModel(definition: { id: string; route: RouteFn }) {
            routes.set(definition.id, definition.route);
        },
        registerCommand(name: string, command: Command) {
            commands.set(name, command);
        },
        registerEntryRenderer(customType: string, renderer: unknown) {
            renderers.set(customType, renderer as EntryRendererFn);
        },
        appendEntry(customType: string, data: unknown) {
            assertActive();
            branch.push({ type: "custom", customType, data });
        },
        appendUsage(record: Json) {
            assertActive();
            usage.push(record);
        },
        sendMessage(message: SentMessage) {
            assertActive();
            sent.push(message);
            branch.push({
                type: "custom_message",
                customType: message.customType,
                content: message.content,
                details: message.details,
            });
        },
        async setModel(next: Model<Api>) {
            ctxModel = next;
            ctx.model = next;
            setModels.push(`${next.provider}/${next.id}`);
            return true;
        },
    } as unknown as ExtensionAPI;
    Object.defineProperty(ctx, "signal", {
        configurable: true,
        get() {
            assertActive();
            return undefined;
        },
    });
    registerRouting(pi, { current: cfg });
    return {
        pi,
        invalidate: () => {
            stale = true;
        },
        ctx,
        branch,
        routes,
        commands,
        sent,
        usage,
        statuses,
        notified,
        calls,
        setModels,
        route: (
            id: string,
            request: Partial<ModelRouteRequest> & { reason: ModelRouteRequest["reason"] },
        ) => {
            const route = routes.get(id);
            if (!route) throw new Error(`missing route ${id}`);
            return route(
                {
                    model: { provider: ROUTING_PROVIDER, id },
                    thinkingLevel: "off",
                    messages: [],
                    ...request,
                } as ModelRouteRequest,
                ctx,
            );
        },
        emit: async (name: string, event: Record<string, unknown> = {}) => {
            return await handlers.get(name)?.(event, ctx);
        },
        renderEntry: (customType: string, data: unknown): string[] => {
            const renderer = renderers.get(customType);
            if (!renderer) throw new Error(`missing renderer ${customType}`);
            const component = renderer(
                { type: "custom", customType, data },
                {},
                { fg: (_colour: string, text: string) => text },
            );
            if (!component || typeof component !== "object" || !("render" in component)) return [];
            const render = (component as { render(width: number): readonly string[] }).render;
            return [...render.call(component, 120)].map((line) => line.trimEnd());
        },
        command: (name: string, args = "") =>
            commands.get(name)?.handler(args, ctx as unknown as ExtensionCommandContext),
    };
}

describe("routing virtual models", () => {
    test("registers only standard under autopilot", () => {
        const h = harness();
        expect([...h.routes.keys()]).toEqual(["standard"]);
    });

    test("routes user prompts to the baseline role and explains why", async () => {
        const h = harness();
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "update the readme" });
        const routed = await h.route("standard", { reason: "user" });
        expect(routed.model.id).toBe("base");
        expect(routed.thinkingLevel).toBe("low");
        expect(h.statuses.at(-1)).toEqual(["routing", "routing: standard · base · uncertain risk"]);
        expect(h.branch).toContainEqual({
            type: "custom",
            customType: "pidev:routing-model",
            data: {
                mode: "standard",
                role: "base",
                preset: "general",
                provider: "test",
                model: "base",
                thinkingLevel: "low",
                rationale: "uncertain risk",
                switched: true,
            },
        });
        expect(h.renderEntry(ROUTING_MODEL_ENTRY, h.branch.at(-1)?.data)).toEqual([
            " Using `base` because uncertain risk; selected base in preset general for standard with low thinking",
        ]);
    });

    test("selects fast, base, and escalated models from task complexity", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        fast: { model: "test/other", thinkingLevel: "low" },
                        base: { model: "test/base", thinkingLevel: "medium" },
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                        deep: { model: "test/midconv", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");

        await h.emit("before_agent_start", { prompt: "What is the status?" });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("other");

        await h.emit("before_agent_start", { prompt: "Please update the README file." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("base");

        await h.emit("before_agent_start", {
            prompt: "Fix the failing test and refactor auth. Tests: 3 failed.",
        });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");
        expect(h.branch.at(-1)).toMatchObject({
            customType: ROUTING_MODEL_ENTRY,
            data: {
                role: "escalated",
                model: "escalate",
                rationale: "high risk: test output",
            },
        });
        expect(h.renderEntry(ROUTING_MODEL_ENTRY, h.branch.at(-1)?.data)).toEqual([
            " Using `escalate` because high risk: test output; selected escalated in preset hybrid for standard with high thinking",
        ]);
    });

    test("recovers to the next ladder model after repeated failures", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        base: { model: "test/base", thinkingLevel: "low" },
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                        deep: { model: "test/midconv", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", {
            prompt: "Fix the failing test and refactor auth. Tests: 3 failed.",
        });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");

        const failed = { model: model("escalate"), thinkingLevel: "high" as const };
        expect(
            await h.route("standard", {
                reason: "retry",
                failed: { ...failed, message: assistantMessage("escalate", "x") },
            }),
        ).toMatchObject({ model: { id: "escalate" }, thinkingLevel: "high" });
        expect(h.notified).toEqual([]);

        const h2 = harness({ cfg });
        await h2.emit("session_start");
        await h2.emit("before_agent_start", {
            prompt: "Fix the failing test and refactor auth. Tests: 3 failed.",
        });
        await h2.route("standard", { reason: "user" });
        const errorTurn = {
            message: { stopReason: "error", errorMessage: "maximum context length exceeded" },
            toolResults: [],
        };
        await h2.emit("turn_end", errorTurn);
        await h2.emit("turn_end", errorTurn);
        expect(
            await h2.route("standard", {
                reason: "continuation",
                previous: { model: model("escalate"), thinkingLevel: "high" },
            }),
        ).toMatchObject({ model: { id: "midconv" } });
        expect(h2.branch.at(-1)?.data).toMatchObject({
            role: "deep",
            rationale: "recovery after context limit",
        });
    });

    test("moves sideways within the role pool on transient retry failures", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "p",
                presets: {
                    p: {
                        base: [
                            { model: "test/base", thinkingLevel: "low" },
                            { model: "test/other", thinkingLevel: "medium" },
                        ],
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                        deep: { model: "test/midconv", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "Please update the README file." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("base");

        const failed = { model: model("base"), thinkingLevel: "low" as const };
        expect(
            await h.route("standard", {
                reason: "retry",
                failed: {
                    ...failed,
                    message: assistantMessage("base", "x", {
                        stopReason: "error",
                        errorMessage: "429: rate-limited upstream",
                    }),
                },
            }),
        ).toMatchObject({ model: { id: "other" }, thinkingLevel: "medium" });
        expect(h.branch.at(-1)?.data).toMatchObject({
            role: "base",
            model: "other",
            rationale: "retrying after test/base failure",
        });

        const second = { model: model("other"), thinkingLevel: "medium" as const };
        expect(
            await h.route("standard", {
                reason: "retry",
                failed: {
                    ...second,
                    message: assistantMessage("other", "x", {
                        stopReason: "error",
                        errorMessage: "503 service unavailable",
                    }),
                },
            }),
        ).toMatchObject({ model: { id: "other" }, thinkingLevel: "medium" });
    });

    test("does not let a direct request reset the active role", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "p",
                presets: {
                    p: {
                        base: { model: "test/base", thinkingLevel: "low" },
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", {
            prompt: "Fix the failing test and refactor auth. Tests: 3 failed.",
        });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");
        const previous = { model: model("escalate"), thinkingLevel: "high" as const };
        expect(await h.route("standard", { reason: "direct", previous })).toMatchObject({
            model: { id: "escalate" },
            thinkingLevel: "high",
        });
        await h.emit("before_agent_start", { prompt: "Continue with the next step." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");
    });

    test("moves to the next pool model on billing and stops when the pool is exhausted", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        base: [
                            { model: "test/base", thinkingLevel: "medium" },
                            { model: "vendor/sibling", thinkingLevel: "medium" },
                        ],
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        const billing = {
            message: { stopReason: "error", errorMessage: "402 Insufficient credits" },
            toolResults: [],
        };

        await h.emit("before_agent_start", { prompt: "Update the README file." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("base");
        await h.emit("turn_end", billing);

        await h.emit("before_agent_start", { prompt: "Update the README file." });
        expect((await h.route("standard", { reason: "user" })).model).toMatchObject({
            provider: "vendor",
            id: "sibling",
        });
        await h.emit("turn_end", billing);

        await h.emit("before_agent_start", { prompt: "Update the README file." });
        expect(() => h.route("standard", { reason: "user" })).toThrow(
            /every base model in preset hybrid failed with billing errors/,
        );
    });

    test("does not change model for generic assistant errors", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        base: { model: "test/base", thinkingLevel: "medium" },
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "Update the README file." });
        await h.route("standard", { reason: "user" });
        const generic = {
            message: { stopReason: "error", errorMessage: "boom" },
            toolResults: [],
        };
        await h.emit("turn_end", generic);
        await h.emit("turn_end", generic);
        await h.emit("before_agent_start", { prompt: "Continue." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("base");
    });

    test("hands a low-risk fast turn to base on correction or failure", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        fast: { model: "test/other", thinkingLevel: "low" },
                        base: { model: "test/base", thinkingLevel: "medium" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "What is this?" });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("other");
        await h.emit("input", { source: "interactive", text: "This is wrong, fix it now." });
        await h.emit("before_agent_start", { prompt: "This is wrong, fix it now." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("base");
    });

    test("escalates a continuation when its prompt raises a security concern", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        base: { model: "test/base", thinkingLevel: "medium" },
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "Update the README file." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("base");

        await h.emit("before_agent_start", { prompt: "Continue, also rotate the API keys." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");
    });

    test("keeps a warm escalated model on a continuation that needs less capability", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        fast: { model: "test/other", thinkingLevel: "low" },
                        base: { model: "test/base", thinkingLevel: "medium" },
                        escalated: { model: "test/escalate", thinkingLevel: "high" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", {
            prompt: "Fix the failing test and refactor auth. Tests: 3 failed.",
        });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");

        await h.emit("before_agent_start", { prompt: "Continue." });
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("escalate");
    });

    test("marks a routing entry as a continuation when the model and thinking level are kept", async () => {
        const h = harness();
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "Fix the failing test. Tests: 3 failed." });
        await h.route("standard", { reason: "user" });
        const routingEntries = () =>
            h.branch.filter((entry) => entry.customType === ROUTING_MODEL_ENTRY);
        expect(routingEntries().at(-1)?.data).toMatchObject({ switched: true });

        await h.emit("before_agent_start", {
            prompt: "Fix the failing test again. Tests: 3 failed.",
        });
        await h.route("standard", { reason: "user" });
        expect(routingEntries()).toHaveLength(2);
        const continued = routingEntries().at(-1)?.data;
        expect(continued).toMatchObject({ switched: false });
        expect(h.renderEntry(ROUTING_MODEL_ENTRY, continued)?.[0]).toMatch(
            /^ Continuing on `base` because high risk/,
        );
    });

    test("shows when the kept model was last used and its cache TTL while the cache is warm", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(2026, 0, 1, 14, 32, 0));
        try {
            const h = harness();
            await h.emit("session_start");
            await h.emit("before_agent_start", {
                prompt: "Fix the failing test. Tests: 3 failed.",
            });
            const first = await h.route("standard", { reason: "user" });
            await h.emit("turn_end", { message: { stopReason: "toolUse" }, toolResults: [] });

            const continuation = { reason: "continuation" as const, previous: first };
            vi.setSystemTime(new Date(2026, 0, 1, 14, 33, 0));
            await h.route("standard", continuation);
            expect(h.statuses.at(-1)?.[1]).toMatch(/ · ↺14:32 w\/ 5m TTL$/u);

            vi.setSystemTime(new Date(2026, 0, 1, 14, 38, 0));
            await h.route("standard", continuation);
            expect(h.statuses.at(-1)?.[1]).not.toContain("↺");
        } finally {
            vi.useRealTimers();
        }
    });

    test("reports a cache miss until the next prompt reads the cache again", async () => {
        const h = harness();
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "Fix the failing test. Tests: 3 failed." });
        const first = await h.route("standard", { reason: "user" });
        const usage = (cacheRead: number) => ({
            message: { stopReason: "toolUse", usage: { cacheRead, totalTokens: 1000 } },
            toolResults: [],
        });
        await h.emit("turn_end", usage(0));
        expect(h.statuses.at(-1)?.[1]).not.toContain("cache miss");

        await h.emit("turn_end", usage(0));
        expect(h.statuses.at(-1)?.[1]).toMatch(/ · ↯\d\d:\d\d w\/ 5m TTL$/u);

        await h.route("standard", { reason: "continuation", previous: first });
        expect(h.statuses.at(-1)?.[1]).toMatch(/ · ↯\d\d:\d\d w\/ 5m TTL$/u);

        await h.emit("turn_end", usage(900));
        expect(h.statuses.at(-1)?.[1]).not.toContain("cache miss");
    });

    test("keeps the prompt reason in the status line on a warm continuation", async () => {
        const h = harness();
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "Fix the failing test. Tests: 3 failed." });
        const first = await h.route("standard", { reason: "user" });
        await h.emit("before_agent_start", {
            prompt: "Fix the failing test again. Tests: 3 failed.",
        });
        await h.route("standard", {
            reason: "continuation",
            previous: { model: first.model, thinkingLevel: first.thinkingLevel },
        });
        expect(h.statuses.at(-1)).toEqual([
            "routing",
            expect.stringMatching(/^routing: standard · \w+ · .+/u),
        ]);
    });

    test("keeps a low-risk fast turn on fast across many responses", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "hybrid",
                presets: {
                    hybrid: {
                        fast: { model: "test/other", thinkingLevel: "low" },
                        base: { model: "test/base", thinkingLevel: "medium" },
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        await h.emit("before_agent_start", { prompt: "What is this?" });
        const benign = { message: { stopReason: "toolUse" }, toolResults: [] };
        for (let i = 0; i < 10; i++) {
            const previous = { model: model("other"), thinkingLevel: "low" as const };
            expect((await h.route("standard", { reason: "continuation", previous })).model.id).toBe(
                "other",
            );
            await h.emit("turn_end", benign);
        }
    });

    test("keeps previous model and thinking on continuation and retry", async () => {
        const previous = { model: model("escalate"), thinkingLevel: "high" as const };
        const continuation = harness();
        await continuation.emit("session_start");
        expect(
            await continuation.route("standard", { reason: "continuation", previous }),
        ).toMatchObject({
            model: { id: "escalate" },
            thinkingLevel: "high",
        });

        const retry = harness();
        await retry.emit("session_start");
        expect(
            await retry.route("standard", {
                reason: "retry",
                failed: { ...previous, message: assistantMessage("escalate", "x") },
            }),
        ).toMatchObject({
            model: { id: "escalate" },
            thinkingLevel: "high",
        });
    });

    test("changes thinking on the same model only with mid-conversation effort support", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "p",
                presets: {
                    p: {
                        draft: { model: "test/midconv", thinkingLevel: "high" },
                    },
                    plain: { draft: { model: "test/midconv", thinkingLevel: "high" } },
                },
            },
        };
        const support = model("midconv", "test", { supportsMidConvoEffort: true });
        const plain = model("midconv");
        void support;
        void plain;
        const h1 = harness({
            cfg: {
                routing: {
                    defaultPreset: "p",
                    presets: { p: { draft: { model: "test/midconv", thinkingLevel: "high" } } },
                },
            },
        });
        await h1.emit("session_start");
        expect(
            await h1.route("standard", {
                reason: "user",
                previous: {
                    model: model("midconv", "test", { supportsMidConvoEffort: true }),
                    thinkingLevel: "low",
                },
            }),
        ).toMatchObject({ thinkingLevel: "high" });
        void cfg;
    });

    test("keeps previous thinking for same model without mid-conversation support", async () => {
        const h = harness();
        await h.emit("session_start");
        expect(
            await h.route("standard", {
                reason: "user",
                previous: { model: model("base"), thinkingLevel: "xhigh" },
            }),
        ).toMatchObject({ model: { id: "base" }, thinkingLevel: "xhigh" });
    });

    test("ordered pools use the first available model", async () => {
        const cfg: PiDevConfig = {
            routing: {
                defaultPreset: "pool",
                presets: {
                    pool: {
                        base: ["test/missing", "test/other", "test/base"],
                    },
                },
            },
        };
        const h = harness({ cfg });
        await h.emit("session_start");
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("other");
    });

    test("restores a persisted preset on session start", async () => {
        const h = harness({
            branch: [{ type: "custom", customType: ROUTING_PRESET_ENTRY, data: { name: "other" } }],
        });
        await h.emit("session_start");
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("other");
    });
});

describe("routing commands", () => {
    test("/routing-preset activates and persists after idle", async () => {
        const h = harness();
        await h.emit("session_start");
        await h.command("routing-preset", "other");
        expect((await h.route("standard", { reason: "user" })).model.id).toBe("other");
        expect(
            h.branch.filter((entry) => entry.customType === ROUTING_PRESET_ENTRY).at(-1),
        ).toMatchObject({
            customType: ROUTING_PRESET_ENTRY,
            data: { name: "other" },
        });
    });

    test("/routing-auto selects autopilot/standard", async () => {
        const h = harness();
        await h.emit("session_start");
        await h.command("routing-auto");
        expect(h.setModels).toEqual(["autopilot/standard"]);
    });
});

describe("routing preset ownership", () => {
    test("keeps the active preset scoped to one extension instance", async () => {
        const first = harness();
        const second = harness();
        await first.emit("session_start");

        expect(activeRoutingPreset(first.pi)).toBe("general");
        expect(activeRoutingPreset(second.pi)).toBeUndefined();
    });
});
