import { randomUUID } from "node:crypto";
import { basename } from "node:path";

import type {
    AgentEndEvent,
    ExtensionAPI,
    ExtensionContext,
} from "@earendil-works/pi-coding-agent";

import { extractLastAssistantText } from "../../../shared/domain/messages.ts";
import {
    defaultRoutingTargetSetting,
    type PiDevConfig,
    type RoutingModelPool,
    routingModelId,
} from "../../../shared/infra/config.ts";
import { needsUserInput } from "../domain/session-needs-input.ts";
import {
    type AgentPaneRecord,
    type AgentPaneState,
    formatSessionSummary,
} from "../domain/session-tracker.ts";
import { TrackerClient } from "../infra/client.ts";
import { createTmux, type PaneMetadata } from "../infra/tmux.ts";

const HEARTBEAT_MS = 10_000;
const STATUS_POLL_MS = 200;
const TRACKER_STATUS_KEY = "session-tracker";
const NEXT_SESSION_SHORTCUT = "ctrl+shift+n";
type TrackerClientLike = Pick<
    TrackerClient,
    "focusNext" | "focusPane" | "heartbeat" | "release" | "report" | "snapshot"
>;
type TrackerTmux = {
    clearPaneMetadata(paneId: string, runtimeId: string): Promise<boolean>;
    currentClient(): Promise<string | undefined>;
    setPaneMetadata(paneId: string, metadata: PaneMetadata): Promise<void>;
};

interface SessionTrackerDependencies {
    classifyNeedsInput?: (text: string | undefined, ctx: ExtensionContext) => Promise<boolean>;
    client?: TrackerClientLike;
    configRef?: { current: PiDevConfig };
    paneId?: string;
    runtimeId?: () => string;
    tmux?: TrackerTmux;
    now?: () => number;
    nextSeq?: () => number;
}

function metadata(record: AgentPaneRecord): PaneMetadata {
    return {
        runtimeId: record.runtimeId,
        cwd: record.cwd,
        state: record.state,
        ...(record.sessionId === undefined ? {} : { sessionId: record.sessionId }),
        ...(record.sessionFile === undefined ? {} : { sessionFile: record.sessionFile }),
        ...(record.title === undefined ? {} : { title: record.title }),
        ...(record.role === undefined ? {} : { role: record.role }),
        ...(record.group === undefined ? {} : { group: record.group }),
        ...(record.parentPaneId === undefined ? {} : { parentPaneId: record.parentPaneId }),
    };
}

function classifierModel(setting: RoutingModelPool | undefined, ctx: ExtensionContext) {
    const configured = routingModelId(setting);
    if (!configured) return undefined;
    const slash = configured.indexOf("/");
    const available = ctx.modelRegistry.getAvailable();
    if (slash >= 0) {
        const provider = configured.slice(0, slash).toLowerCase();
        const id = configured.slice(slash + 1).toLowerCase();
        return available.find(
            (model) => model.provider.toLowerCase() === provider && model.id.toLowerCase() === id,
        );
    }
    const matches = available.filter(
        (model) => model.id.toLowerCase() === configured.toLowerCase(),
    );
    return matches.length === 1 ? matches[0] : undefined;
}

async function classifyNeedsInputWithModel(
    text: string | undefined,
    ctx: ExtensionContext,
    configRef: { current: PiDevConfig } | undefined,
): Promise<boolean> {
    if (needsUserInput(text)) return true;
    if (!text) return false;
    const setting =
        configRef?.current.sessionTracker?.needsInputModel ??
        defaultRoutingTargetSetting(configRef?.current.routing, "draft");
    const model = classifierModel(setting, ctx);
    if (!model || !ctx.modelRegistry.hasConfiguredAuth(model)) return false;
    try {
        const response = await ctx.modelRegistry.complete(
            model,
            {
                messages: [
                    {
                        role: "user",
                        content: [
                            {
                                type: "text",
                                text: [
                                    "Classify the assistant's final response.",
                                    "Return NEEDS_INPUT only when useful work cannot continue without a required user answer, choice, clarification, approval, or review.",
                                    "Return IDLE for completed work, summaries, rhetorical questions, and optional offers.",
                                    "Return exactly NEEDS_INPUT or IDLE.",
                                    "",
                                    "<assistant_response>",
                                    text.slice(-4_000),
                                    "</assistant_response>",
                                ].join("\n"),
                            },
                        ],
                        timestamp: Date.now(),
                    },
                ],
            },
            {
                cacheRetention: "none",
                maxRetries: 0,
                maxTokens: 32,
                sessionId: randomUUID(),
                signal: AbortSignal.timeout(10_000),
                temperature: 0,
                timeoutMs: 10_000,
            },
        );
        const verdict = response.content
            .filter((block) => block.type === "text")
            .map((block) => block.text)
            .join("")
            .trim()
            .toUpperCase();
        return verdict === "NEEDS_INPUT";
    } catch {
        return false;
    }
}

function pickerLabel(record: AgentPaneRecord): string {
    const name = (record.title || basename(record.cwd) || record.cwd)
        .replace(/[\r\n\t]+/gu, " ")
        .trim();
    return `${record.state} · ${name} · ${record.paneId}`;
}

/**
 * `ExtensionContext.ui` is one shared, session-scoped object: pi core binds it once
 * per session (`AgentSession.bindExtensions` calls `ExtensionRunner.setUIContext`) and
 * hands every extension event handler the same instance. There is no lifecycle event
 * for "a blocking dialog is open", so this wraps the three blocking dialog methods
 * once per session to bracket every call, ours or another extension's, with
 * onStart/onEnd. Wrapping is idempotent per `ui` object in case session_start fires
 * again for the same context.
 */
const instrumentedUis = new WeakSet<ExtensionContext["ui"]>();

function trackBlockingPrompts(
    ui: ExtensionContext["ui"],
    onStart: () => Promise<void>,
    onEnd: () => Promise<void>,
): void {
    if (instrumentedUis.has(ui)) return;
    instrumentedUis.add(ui);

    const originalSelect = ui.select.bind(ui);
    const originalConfirm = ui.confirm.bind(ui);
    const originalInput = ui.input.bind(ui);

    async function bracket<T>(call: () => Promise<T>): Promise<T> {
        await onStart();
        try {
            return await call();
        } finally {
            await onEnd();
        }
    }

    ui.select = (...args) => bracket(() => originalSelect(...args));
    ui.confirm = (...args) => bracket(() => originalConfirm(...args));
    ui.input = (...args) => bracket(() => originalInput(...args));
}

export default function registerSessionTracker(
    pi: ExtensionAPI,
    dependencies: SessionTrackerDependencies = {},
): void {
    const paneId = dependencies.paneId ?? process.env.TMUX_PANE;
    // TODO: Add a Windows tracker transport and terminal endpoint integration.
    if (process.platform === "win32" || !paneId || !/^%\d+$/u.test(paneId)) return;

    const client = dependencies.client ?? new TrackerClient();
    const tmux = dependencies.tmux ?? createTmux();
    const now = dependencies.now ?? Date.now;
    let localSeq = -1;
    const nextSeq =
        dependencies.nextSeq ??
        (() => {
            localSeq += 1;
            return localSeq;
        });
    const runtimeId = dependencies.runtimeId?.() ?? randomUUID();
    const classifyNeedsInput =
        dependencies.classifyNeedsInput ??
        ((text: string | undefined, ctx: ExtensionContext) =>
            classifyNeedsInputWithModel(text, ctx, dependencies.configRef));

    let active = false;
    let currentCtx: ExtensionContext | undefined;
    let currentRecord: AgentPaneRecord | undefined;
    let heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    let statusTimer: ReturnType<typeof setInterval> | undefined;
    let mainWorking = false;
    let needsInput = false;
    let permissionWaits = 0;
    let uiPromptWaits = 0;
    let lastAssistantText: string | undefined;
    let lastStatus: string | undefined;
    let hasReportedStatus = false;
    const backgroundAgents = new Set<string>();
    const runningCompactions = new Set<symbol>();

    function derivedState(): AgentPaneState {
        if (permissionWaits > 0) return "needs-permission";
        // A blocking ctx.ui prompt is a certain wait on the human, even mid-turn.
        if (uiPromptWaits > 0) return "needs-input";
        if (mainWorking || backgroundAgents.size > 0 || runningCompactions.size > 0)
            return "working";
        if (needsInput) return "needs-input";
        return "idle";
    }

    async function updateStatus(ctx = currentCtx): Promise<void> {
        if (!active || !ctx || !paneId) return;
        const records = await client.snapshot();
        if (!active || ctx !== currentCtx) return;
        const status = records === undefined ? undefined : formatSessionSummary(records);
        if (hasReportedStatus && status === lastStatus) return;
        hasReportedStatus = true;
        lastStatus = status;
        try {
            ctx.ui.setStatus(TRACKER_STATUS_KEY, status);
        } catch {
            // The lifecycle context can expire before its replacement starts.
        }
    }

    async function sendRecord(kind: "report" | "heartbeat" = "report"): Promise<void> {
        if (!active || !currentRecord || !paneId) return;
        currentRecord = {
            ...currentRecord,
            state: derivedState(),
            seq: nextSeq(),
            heartbeatAt: now(),
        };
        const sent =
            kind === "heartbeat"
                ? await client.heartbeat(currentRecord)
                : await client.report(currentRecord);
        if (!active) return;
        if (!sent) {
            try {
                await tmux.setPaneMetadata(paneId, metadata(currentRecord));
            } catch {
                // tmux metadata and the tracker are both optional projections.
            }
        }
    }

    async function transition(): Promise<void> {
        if (!active) return;
        const next = derivedState();
        if (currentRecord?.state === next) return;
        await sendRecord();
    }

    async function compactionStarted(signal?: AbortSignal): Promise<void> {
        if (!active) return;
        const compaction = Symbol();
        runningCompactions.add(compaction);
        signal?.addEventListener(
            "abort",
            () => {
                if (!runningCompactions.delete(compaction)) return;
                void transition();
            },
            { once: true },
        );
        await transition();
    }

    async function compactionFinished(): Promise<void> {
        if (!active) return;
        const first = runningCompactions.values().next();
        if (!first.done) runningCompactions.delete(first.value);
        await transition();
    }

    async function targetClient(): Promise<string | undefined> {
        try {
            return await tmux.currentClient();
        } catch {
            return undefined;
        }
    }

    async function focusNext(ctx: ExtensionContext): Promise<void> {
        if (!active) return;
        if (!paneId) {
            ctx.ui.notify("Session tracking is available only inside tmux.", "warning");
            return;
        }
        const response = await client.focusNext(paneId, await targetClient());
        if (!active) return;
        if (!response?.ok) {
            ctx.ui.notify(response?.error ?? "Session tracker is unavailable.", "warning");
        }
    }

    pi.on("session_start", async (_event, ctx) => {
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (statusTimer) clearInterval(statusTimer);
        heartbeatTimer = undefined;
        statusTimer = undefined;
        active = true;
        currentCtx = ctx;
        trackBlockingPrompts(
            ctx.ui,
            async () => {
                uiPromptWaits += 1;
                await transition();
            },
            async () => {
                uiPromptWaits = Math.max(0, uiPromptWaits - 1);
                await transition();
            },
        );
        if (ctx.mode !== "tui" || !paneId) return;
        mainWorking = false;
        needsInput = false;
        permissionWaits = 0;
        uiPromptWaits = 0;
        lastAssistantText = undefined;
        lastStatus = undefined;
        hasReportedStatus = false;
        backgroundAgents.clear();
        runningCompactions.clear();
        const title = pi.getSessionName() ?? process.env.PIDEV_AGENT_TITLE;
        const sessionFile = ctx.sessionManager.getSessionFile();
        currentRecord = {
            paneId,
            runtimeId,
            sessionId: ctx.sessionManager.getSessionId(),
            ...(sessionFile === undefined ? {} : { sessionFile }),
            cwd: ctx.cwd,
            state: "idle",
            seq: -1,
            heartbeatAt: now(),
            ...(title === undefined ? {} : { title }),
            ...(process.env.PIDEV_AGENT_ROLE === undefined
                ? {}
                : { role: process.env.PIDEV_AGENT_ROLE }),
            ...(process.env.PIDEV_AGENT_GROUP === undefined
                ? {}
                : { group: process.env.PIDEV_AGENT_GROUP }),
            ...(process.env.PIDEV_PARENT_PANE === undefined
                ? {}
                : { parentPaneId: process.env.PIDEV_PARENT_PANE }),
        };
        await sendRecord();
        if (!active) return;
        await updateStatus(ctx);
        if (!active) return;
        heartbeatTimer = setInterval(() => void sendRecord("heartbeat"), HEARTBEAT_MS);
        heartbeatTimer.unref();
        statusTimer = setInterval(() => void updateStatus(), STATUS_POLL_MS);
        statusTimer.unref();
    });

    pi.on("input", async (event) => {
        if (!active || event.source === "extension") return;
        needsInput = false;
        await transition();
    });

    pi.on("agent_start", async () => {
        if (!active) return;
        mainWorking = true;
        needsInput = false;
        lastAssistantText = undefined;
        await transition();
    });

    pi.on("agent_end", (event: AgentEndEvent) => {
        lastAssistantText = extractLastAssistantText(event.messages);
    });

    pi.on("session_before_compact", async (event) => {
        await compactionStarted(event.signal);
    });

    pi.on("session_compact", async () => {
        await compactionFinished();
    });

    pi.on("agent_settled", async (_event, ctx) => {
        if (!active) return;
        mainWorking = false;
        runningCompactions.clear();
        needsInput = await classifyNeedsInput(lastAssistantText, ctx);
        if (!active) return;
        await transition();
    });

    const unsubscribers = [
        pi.events.on("pidev:bash_gate", async (data) => {
            if ((data as { requiresHuman?: boolean })?.requiresHuman !== true) return;
            permissionWaits += 1;
            await transition();
        }),
        pi.events.on("pidev:bash_gate_resolved", async (data) => {
            if ((data as { requiresHuman?: boolean })?.requiresHuman !== true) return;
            permissionWaits = Math.max(0, permissionWaits - 1);
            await transition();
        }),
        pi.events.on("subagents:started", async (data) => {
            const id = (data as { id?: unknown })?.id;
            if (typeof id !== "string") return;
            backgroundAgents.add(id);
            await transition();
        }),
        pi.events.on("subagents:completed", async (data) => {
            const id = (data as { id?: unknown })?.id;
            if (typeof id !== "string") return;
            backgroundAgents.delete(id);
            await transition();
        }),
        pi.events.on("subagents:failed", async (data) => {
            const id = (data as { id?: unknown })?.id;
            if (typeof id !== "string") return;
            backgroundAgents.delete(id);
            await transition();
        }),
    ];

    pi.on("session_info_changed", async (event) => {
        if (!active || !currentRecord) return;
        if (event.name === undefined) {
            const { title, ...rest } = currentRecord;
            void title;
            currentRecord = rest;
        } else currentRecord = { ...currentRecord, title: event.name };
        await sendRecord();
    });

    pi.registerCommand("sessions", {
        description: "List and focus tracked Pi panes",
        handler: async (_args, ctx) => {
            if (!paneId) {
                ctx.ui.notify("Session tracking is available only inside tmux.", "warning");
                return;
            }
            for (;;) {
                const records = await client.snapshot();
                if (records === undefined) {
                    ctx.ui.notify("Session tracker is unavailable.", "warning");
                    return;
                }
                if (records.length === 0) {
                    ctx.ui.notify("No tracked Pi panes.", "info");
                    return;
                }
                const choices = records.map(pickerLabel);
                const selected = await ctx.ui.select("Pi sessions", choices);
                if (!selected) return;
                const record = records[choices.indexOf(selected)];
                if (!record) return;
                const response = await client.focusPane(record.paneId, await targetClient());
                if (response?.ok) return;
                ctx.ui.notify(
                    response?.error ?? "Tracked pane disappeared; refreshing.",
                    "warning",
                );
            }
        },
    });

    pi.registerCommand("next-session", {
        description: "Focus the next tracked Pi pane needing attention",
        handler: async (_args, ctx) => focusNext(ctx),
    });

    pi.registerShortcut(NEXT_SESSION_SHORTCUT, {
        description: "Focus the next tracked Pi pane needing attention",
        handler: focusNext,
    });

    pi.registerCommand("sessions-ack", {
        description: "Dismiss this pane's needs-input state",
        handler: async () => {
            if (!active || derivedState() !== "needs-input") return;
            needsInput = false;
            await transition();
        },
    });

    pi.on("session_shutdown", async () => {
        active = false;
        if (heartbeatTimer) clearInterval(heartbeatTimer);
        if (statusTimer) clearInterval(statusTimer);
        heartbeatTimer = undefined;
        statusTimer = undefined;
        runningCompactions.clear();
        currentCtx?.ui.setStatus(TRACKER_STATUS_KEY, undefined);
        lastStatus = undefined;
        hasReportedStatus = false;
        for (const unsubscribe of unsubscribers) unsubscribe();
        if (paneId && currentRecord) {
            const released = await client.release(paneId, runtimeId);
            if (!released) {
                try {
                    await tmux.clearPaneMetadata(paneId, runtimeId);
                } catch {
                    // The pane may already be gone.
                }
            }
        }
        currentCtx = undefined;
        currentRecord = undefined;
    });
}
