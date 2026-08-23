import { type Api, getPromptCacheTtlMs, type Model } from "@earendil-works/pi-ai";
import type {
    ExtensionAPI,
    ExtensionContext,
    ModelRoute,
    ModelRouteRequest,
} from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatClockTime } from "../../../shared/domain/format.ts";
import {
    assessRoutingRisk,
    buildRoutingRecoveryLadder,
    classifyRoutingFailure,
    classifyRoutingRetryFailure,
    classifyRoutingUserSignal,
    contentText,
    initialRoutingState,
    modelKey,
    normalizeRepeatedToolCallThreshold,
    RISK_SIGNAL_LABELS,
    ROUTING_MODEL_ENTRY,
    ROUTING_MODEL_IDS,
    ROUTING_MODES,
    ROUTING_PRESET_ENTRY,
    ROUTING_PROVIDER,
    type RoutingEntry,
    type RoutingFailure,
    type RoutingFailureInput,
    type RoutingMode,
    type RoutingModelRole,
    type RoutingRecoveryTarget,
    type RoutingRiskAssessment,
    type RoutingState,
    recordRoutingCorrection,
    recordRoutingFailure,
    routingModeForModelId,
    routingTargetKey,
    routingTaskComplexity,
} from "../../../shared/domain/routing.ts";
import type {
    PiDevConfig,
    RoutingModelPool,
    RoutingModelSetting,
    RoutingPreset,
    RoutingThinkingLevel,
} from "../../../shared/infra/config.ts";
import { defaultRoutingPresetName } from "../../../shared/infra/config.ts";

export interface RoutingTarget {
    model: Model<Api>;
    thinkingLevel?: RoutingThinkingLevel;
}

interface RolePools {
    base: RoutingTarget[];
    fast: RoutingTarget[];
    escalated: RoutingTarget[];
    deep: RoutingTarget[];
}

interface ResolvedPreset {
    name: string;
    base: RoutingTarget;
    fast?: RoutingTarget;
    escalated?: RoutingTarget;
    deep?: RoutingTarget;
    pools: RolePools;
}

interface ResolvedPlan {
    role: RoutingModelRole;
    /** Undefined when every model for the role is exhausted. */
    target: RoutingTarget | undefined;
    rationale: string;
}

interface RoutingModelEntryData {
    mode: RoutingMode;
    role?: RoutingModelRole;
    preset?: string;
    provider: string;
    model: string;
    thinkingLevel?: RoutingThinkingLevel;
    rationale?: string;
    /** False when the previous routed model and thinking level are kept. */
    switched?: boolean;
}

const activePresetReaders = new WeakMap<ExtensionAPI, () => string | undefined>();

/** Name of the routing preset active for this extension instance, or undefined when none is configured. */
export function activeRoutingPreset(pi: ExtensionAPI): string | undefined {
    return activePresetReaders.get(pi)?.();
}

const ROUTING_THINKING_LEVELS = new Set<RoutingThinkingLevel>([
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
]);

interface NormalizedTargetSetting {
    model: string;
    thinkingLevel?: RoutingThinkingLevel;
}

function normalizeThinkingLevel(value: unknown): RoutingThinkingLevel | undefined {
    return ROUTING_THINKING_LEVELS.has(value as RoutingThinkingLevel)
        ? (value as RoutingThinkingLevel)
        : undefined;
}

function normalizeTargetSetting(
    setting: RoutingModelSetting | undefined,
): NormalizedTargetSetting | undefined {
    if (typeof setting === "string") {
        const model = setting.trim();
        return model ? { model } : undefined;
    }
    if (!setting || typeof setting.model !== "string") return undefined;
    const model = setting.model.trim();
    const thinkingLevel = normalizeThinkingLevel(setting.thinkingLevel);
    return model
        ? {
              model,
              ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
          }
        : undefined;
}

function resolveTarget(
    setting: NormalizedTargetSetting | undefined,
    ctx: ExtensionContext,
): RoutingTarget | string | undefined {
    if (!setting) return undefined;
    const available = ctx.modelRegistry.getAvailable();
    const slash = setting.model.indexOf("/");

    if (slash >= 0) {
        const provider = setting.model.slice(0, slash);
        const id = setting.model.slice(slash + 1);
        const model = available.find(
            (candidate) =>
                candidate.provider.toLowerCase() === provider.toLowerCase() &&
                candidate.id.toLowerCase() === id.toLowerCase(),
        );
        return model
            ? {
                  model,
                  ...(setting.thinkingLevel === undefined
                      ? {}
                      : { thinkingLevel: setting.thinkingLevel }),
              }
            : `Routing model not found or unavailable: ${setting.model}`;
    }

    const matches = available.filter(
        (candidate) => candidate.id.toLowerCase() === setting.model.toLowerCase(),
    );
    const [match] = matches;
    if (matches.length === 1 && match)
        return {
            model: match,
            ...(setting.thinkingLevel === undefined
                ? {}
                : { thinkingLevel: setting.thinkingLevel }),
        };
    if (matches.length === 0) return `Routing model not found or unavailable: ${setting.model}`;
    return `Routing model id is ambiguous; use provider/id: ${setting.model}`;
}

function restoredPresetName(branch: readonly RoutingEntry[]): string | undefined {
    for (let index = branch.length - 1; index >= 0; index--) {
        const entry = branch[index] as {
            type?: string;
            customType?: string;
            data?: unknown;
        };
        if (entry?.type !== "custom" || entry.customType !== ROUTING_PRESET_ENTRY) continue;
        if (!entry.data || typeof entry.data !== "object") continue;
        const name = (entry.data as { name?: unknown }).name;
        if (typeof name === "string" && name.trim()) return name.trim();
    }
    return undefined;
}

function normalizePool(setting: RoutingModelPool | undefined): NormalizedTargetSetting[] {
    const settings = Array.isArray(setting) ? setting : setting === undefined ? [] : [setting];
    const normalized: NormalizedTargetSetting[] = [];
    for (const item of settings) {
        const target = normalizeTargetSetting(item);
        if (target) normalized.push(target);
    }
    return normalized;
}

function resolvePool(
    setting: RoutingModelPool | undefined,
    ctx: ExtensionContext,
): { targets: RoutingTarget[]; warnings: string[] } {
    const targets: RoutingTarget[] = [];
    const warnings: string[] = [];
    const seen = new Set<string>();
    for (const item of normalizePool(setting)) {
        const resolved = resolveTarget(item, ctx);
        if (typeof resolved === "string") {
            warnings.push(resolved);
            continue;
        }
        if (!resolved) continue;
        const key = modelKey(resolved.model);
        if (seen.has(key)) continue;
        seen.add(key);
        targets.push(resolved);
    }
    return { targets, warnings };
}

function resolvePreset(
    name: string,
    preset: RoutingPreset | undefined,
    ctx: ExtensionContext,
): { resolved?: ResolvedPreset; error?: string; warnings: string[] } {
    if (!preset) return { error: `Unknown routing preset: ${name}`, warnings: [] };
    const warnings: string[] = [];
    const basePool = resolvePool(preset.base ?? preset.draft, ctx);
    warnings.push(...basePool.warnings);
    const base = basePool.targets[0];
    if (!base) {
        return {
            error: basePool.warnings[0] ?? `Routing preset requires a base or draft model: ${name}`,
            warnings: basePool.warnings.slice(1),
        };
    }

    const fastPool = resolvePool(preset.fast, ctx);
    warnings.push(...fastPool.warnings);
    const escalatedPool = resolvePool(preset.escalated, ctx);
    warnings.push(...escalatedPool.warnings);
    const deepPool = resolvePool(preset.deep, ctx);
    warnings.push(...deepPool.warnings);

    const fast = fastPool.targets[0];
    const escalated = escalatedPool.targets[0];
    const deep = deepPool.targets[0] ?? escalated;

    return {
        resolved: {
            name,
            base,
            ...(fast && routingTargetKey(fast) !== routingTargetKey(base) ? { fast } : {}),
            ...(escalated ? { escalated } : {}),
            ...(deep ? { deep } : {}),
            pools: {
                base: basePool.targets,
                fast: fastPool.targets,
                escalated: escalatedPool.targets,
                deep: deepPool.targets,
            },
        },
        warnings,
    };
}

/** Ordered pool for a role, falling back along the role's configured chain. */
function rolePool(preset: ResolvedPreset, role: RoutingModelRole): RoutingTarget[] {
    switch (role) {
        case "fast":
            return preset.pools.fast.length > 0 ? preset.pools.fast : rolePool(preset, "base");
        case "escalated":
            return preset.pools.escalated.length > 0
                ? preset.pools.escalated
                : rolePool(preset, "base");
        case "deep":
            return preset.pools.deep.length > 0 ? preset.pools.deep : rolePool(preset, "escalated");
        default:
            return preset.pools.base;
    }
}

function latestUserText(branch: readonly RoutingEntry[]): string {
    for (let index = branch.length - 1; index >= 0; index--) {
        const entry = branch[index];
        if (entry?.type !== "message") continue;
        const { message } = entry as unknown as {
            message: { role?: string; content?: unknown };
        };
        if (message.role === "user") return contentText(message.content);
    }
    return "";
}

function latestRequestUserText(request: ModelRouteRequest): string {
    for (let index = request.messages.length - 1; index >= 0; index--) {
        const message = request.messages[index];
        if (message?.role === "user") return contentText(message.content);
    }
    return "";
}

interface TurnFailureInput {
    assistant?: { stopReason?: string; errorMessage?: string; repeatedToolCalls?: number };
    toolResults: Array<{ toolName?: string; isError: boolean; output?: string }>;
}

function assistantFailureInput(message: unknown): TurnFailureInput["assistant"] {
    if (!message || typeof message !== "object") return undefined;
    const candidate = message as {
        stopReason?: unknown;
        errorMessage?: unknown;
        content?: unknown;
    };
    const callCounts = new Map<string, number>();
    let repeatedToolCalls = 0;
    if (Array.isArray(candidate.content)) {
        for (const block of candidate.content) {
            if (!block || typeof block !== "object") continue;
            const tool = block as { type?: unknown; name?: unknown; arguments?: unknown };
            if (tool.type !== "toolCall" || typeof tool.name !== "string") continue;
            let signature: string;
            try {
                signature = `${tool.name}\0${JSON.stringify(tool.arguments)}`;
            } catch {
                continue;
            }
            const count = (callCounts.get(signature) ?? 0) + 1;
            callCounts.set(signature, count);
            repeatedToolCalls = Math.max(repeatedToolCalls, count);
        }
    }
    return {
        ...(typeof candidate.stopReason === "string" ? { stopReason: candidate.stopReason } : {}),
        ...(typeof candidate.errorMessage === "string"
            ? { errorMessage: candidate.errorMessage }
            : {}),
        ...(repeatedToolCalls > 1 ? { repeatedToolCalls } : {}),
    };
}

function toolResultOutput(result: unknown): string {
    if (!result || typeof result !== "object") return "";
    const content = (result as { content?: unknown }).content;
    return typeof content === "string" ? content : contentText(content);
}

function toolResultAttemptsRemediation(result: unknown): boolean {
    if (!result || typeof result !== "object") return false;
    const candidate = result as { toolName?: unknown; isError?: unknown };
    return (
        candidate.isError !== true &&
        (candidate.toolName === "edit" || candidate.toolName === "write")
    );
}

function toolResultSignalsDevelopmentSuccess(result: unknown): boolean {
    if (!result || typeof result !== "object") return false;
    const { toolName, isError } = result as { toolName?: unknown; isError?: unknown };
    if (toolName !== "bash" || isError === true) return false;
    const output = toolResultOutput(result);
    return /\b(?:pass(?:ed|es)|tests?:?\s*\d+\s+passed|all tests? pass|0 failures?|success(?:ful|fully)?)\b/i.test(
        output,
    );
}

function failureReason(kind: string, signature: string | undefined): string {
    if (kind === "assistant") return "assistant failure";
    if (kind === "context-limit") return "context limit";
    if (kind === "repeated") return "repeated tool calls";
    if (signature?.startsWith("tsc:")) return "repeated compiler failure";
    if (signature?.startsWith("test:")) return "repeated test failure";
    if (signature?.startsWith("runtime:")) return "repeated runtime failure";
    return "meaningful failure";
}

/** Capability order used to decide whether a continuation may keep its warm model. */
const ROLE_RANK: Partial<Record<RoutingModelRole, number>> = {
    fast: 0,
    base: 1,
    escalated: 2,
    deep: 3,
};

export default function registerRouting(
    pi: ExtensionAPI,
    configRef: { current: PiDevConfig },
): void {
    let active = true;
    let activePresetName: string | undefined;
    let activePreset: ResolvedPreset | undefined;
    let taskState: RoutingState = initialRoutingState();
    activePresetReaders.set(pi, () => activePresetName);
    const MINUTE_MS = 60_000;

    let activeRole: RoutingModelRole = "base";
    let activeTarget: RoutingTarget | undefined;
    let activeRationale: string | undefined;
    let lastModelUse: { key: string; at: number; ttlMs: number; missed: boolean } | undefined;
    let lastRole: RoutingModelRole | undefined;
    let plannedPlan: ResolvedPlan | undefined;
    let pendingRecovery: ResolvedPlan | undefined;
    let recoveryLadder: RoutingRecoveryTarget<RoutingTarget>[] = [];
    let pendingInputs: Array<{ text: string; hasImages: boolean }> = [];
    const exhaustedModels = new Set<string>();
    const transientFailed = new Set<string>();

    const warn = (ctx: ExtensionContext, message: string): void => {
        if (!active) return;
        ctx.ui.notify(message, "warning");
    };

    pi.registerEntryRenderer<RoutingModelEntryData>(
        ROUTING_MODEL_ENTRY,
        (entry, _options, theme) => {
            const data = entry.data;
            if (!data || typeof data.model !== "string") return new Text("", 0, 0);
            const role = data.role ?? "base";
            const preset = data.preset ? `preset ${data.preset}` : "the active preset";
            const level = data.thinkingLevel ? ` with ${data.thinkingLevel} thinking` : "";
            const reason = data.rationale
                ? `${data.rationale}; selected ${role} in ${preset} for ${data.mode}`
                : `it is the first available ${role} model in ${preset} for ${data.mode}`;
            const verb = data.switched === false ? "Continuing on" : "Using";
            return new Text(
                theme.fg("dim", `${verb} \`${data.model}\` because ${reason}${level}`),
                1,
                0,
            );
        },
    );

    const cacheNote = (model: Model<Api>): string | undefined => {
        if (!lastModelUse || lastModelUse.key !== modelKey(model)) return undefined;
        const { at, ttlMs, missed } = lastModelUse;
        if (!missed && Date.now() >= at + ttlMs) return undefined;
        const since = formatClockTime(new Date(at)).slice(0, 5);
        const minutes = Math.round(ttlMs / MINUTE_MS);
        return `${missed ? "↯" : "↺"}${since} w/ ${minutes}m TTL`;
    };

    const publishRoute = (ctx: ExtensionContext): void => {
        publishStatus(
            ctx,
            "standard",
            [
                `standard · ${activeRole}`,
                activeRationale,
                activeTarget && cacheNote(activeTarget.model),
            ]
                .filter(Boolean)
                .join(" · "),
        );
    };

    const publishStatus = (ctx: ExtensionContext, mode?: RoutingMode, note?: string): void => {
        if (!active) return;
        ctx.ui.setStatus("routing-profile", activePresetName);
        if (!mode) {
            ctx.ui.setStatus("routing", undefined);
            return;
        }
        ctx.ui.setStatus("routing", `routing: ${note ?? mode}`);
    };

    const roleTarget = (
        preset: ResolvedPreset,
        role: RoutingModelRole,
    ): RoutingTarget | undefined =>
        rolePool(preset, role).find((target) => !exhaustedModels.has(modelKey(target.model)));

    const rebuildRecoveryLadder = (): void => {
        if (!activePreset) {
            recoveryLadder = [];
            return;
        }
        recoveryLadder = buildRoutingRecoveryLadder(
            activePreset.base,
            activePreset.escalated,
            activePreset.deep,
        );
        if (taskState.recoveryIndex >= recoveryLadder.length) {
            taskState = {
                ...taskState,
                recoveryIndex: Math.max(0, recoveryLadder.length - 1),
            };
        }
    };

    const activatePreset = (
        name: string,
        ctx: ExtensionContext,
        notifyWarnings = true,
    ): boolean => {
        const config = configRef.current.routing;
        const result = resolvePreset(name, config?.presets?.[name], ctx);
        if (result.error) {
            warn(ctx, result.error);
            return false;
        }
        if (!result.resolved) return false;
        if (notifyWarnings) {
            for (const warning of result.warnings) warn(ctx, warning);
        }
        activePresetName = name;
        activePreset = result.resolved;
        rebuildRecoveryLadder();
        publishStatus(ctx);
        return true;
    };

    const ensurePreset = (ctx: ExtensionContext): ResolvedPreset | undefined => {
        if (activePreset) return activePreset;
        const name = defaultRoutingPresetName(configRef.current.routing);
        if (!name) return undefined;
        return activatePreset(name, ctx) ? activePreset : undefined;
    };

    const describeRisk = (assessment: RoutingRiskAssessment): string => {
        const reason = assessment.reasons[0];
        return `${assessment.risk} risk${reason ? `: ${RISK_SIGNAL_LABELS[reason]}` : ""}`;
    };

    const ladderIndexOf = (role: RoutingModelRole | undefined): number =>
        role === undefined ? -1 : recoveryLadder.findIndex((entry) => entry.role === role);

    const planForPrompt = (
        prompt: string,
        hasImages: boolean,
        preset: ResolvedPreset,
    ): ResolvedPlan => {
        const assessment = assessRoutingRisk(prompt, hasImages);
        const signal = classifyRoutingUserSignal(prompt);
        if (signal === "new-task" || signal === "complete") {
            taskState = initialRoutingState();
        }
        if (signal === "negative" && lastRole && lastRole !== "manual") {
            taskState = recordRoutingCorrection(taskState, 2, recoveryLadder.length, lastRole);
        }
        if (signal === "continuation" && activeRole === "fast" && assessment.risk !== "low") {
            taskState = { ...taskState, forceBase: true };
        }

        const summary = describeRisk(assessment);
        const recovery = recoveryLadder[taskState.recoveryIndex];
        const lastLadderIndex = ladderIndexOf(lastRole);
        let role: RoutingModelRole = "base";
        let rationale = summary;
        if (recovery && taskState.recoveryIndex > Math.max(lastLadderIndex, 0)) {
            role = recovery.role;
            rationale = `recovery after repeated failures (${summary})`;
        } else if (taskState.forceBase) {
            role = "base";
            rationale = lastRole === "fast" ? `base handover (${summary})` : `base (${summary})`;
        } else {
            const complexity = routingTaskComplexity(prompt);
            const needsEscalation =
                complexity.score >= 4 || complexity.reasons.includes("security");
            const desired: RoutingModelRole =
                assessment.risk === "low" && preset.fast
                    ? "fast"
                    : needsEscalation && preset.escalated
                      ? "escalated"
                      : "base";
            // Keep the warm model unless the prompt needs more capability, since a switch loses the prompt cache.
            if (
                signal === "continuation" &&
                lastRole &&
                lastRole !== "manual" &&
                (ROLE_RANK[lastRole] ?? -1) >= (ROLE_RANK[desired] ?? -1)
            ) {
                role = lastRole;
                rationale = `${summary} continuation`;
            } else {
                role = desired;
                if (role === "escalated") {
                    const index = ladderIndexOf("escalated");
                    if (index > taskState.recoveryIndex) {
                        taskState = { ...taskState, recoveryIndex: index };
                    }
                }
            }
        }
        return { role, target: roleTarget(preset, role), rationale };
    };

    const resolveThinkingLevel = (
        target: RoutingTarget,
        request: ModelRouteRequest,
    ): RoutingThinkingLevel => {
        let thinkingLevel: RoutingThinkingLevel =
            target.thinkingLevel ?? request.previous?.thinkingLevel ?? "medium";
        const previous = request.previous;
        if (
            previous &&
            modelKey(previous.model) === modelKey(target.model) &&
            previous.thinkingLevel &&
            previous.thinkingLevel !== thinkingLevel &&
            (target.model.compat as { supportsMidConvoEffort?: boolean } | undefined)
                ?.supportsMidConvoEffort !== true
        ) {
            thinkingLevel = previous.thinkingLevel;
        }
        return thinkingLevel;
    };

    const stickyResult = (
        sticky: NonNullable<ModelRouteRequest["previous"]>,
        request: ModelRouteRequest,
    ): ModelRoute => ({
        model: sticky.model,
        thinkingLevel:
            resolveThinkingLevel(
                {
                    model: sticky.model,
                    ...(sticky.thinkingLevel === undefined
                        ? {}
                        : { thinkingLevel: sticky.thinkingLevel }),
                },
                request,
            ) ?? "medium",
    });

    const selectStandard = (
        plan: ResolvedPlan,
        request: ModelRouteRequest,
        ctx: ExtensionContext,
        appendEntry: boolean,
    ): ModelRoute => {
        if (!plan.target) {
            throw new Error(
                `Routing stopped: every ${plan.role} model in preset ${activePresetName ?? "unknown"} failed with billing errors this session.`,
            );
        }
        const target: RoutingTarget = {
            model: plan.target.model,
            ...(plan.target.thinkingLevel === undefined
                ? {}
                : { thinkingLevel: plan.target.thinkingLevel }),
        };
        const thinkingLevel = resolveThinkingLevel(target, request);
        const switched =
            activeTarget === undefined ||
            modelKey(activeTarget.model) !== modelKey(target.model) ||
            activeTarget.thinkingLevel !== thinkingLevel;
        activeRole = plan.role;
        lastRole = plan.role;
        activeRationale = plan.rationale;
        activeTarget = { model: target.model, thinkingLevel };
        if (appendEntry) {
            pi.appendEntry(ROUTING_MODEL_ENTRY, {
                mode: "standard",
                role: plan.role,
                ...(activePresetName ? { preset: activePresetName } : {}),
                provider: target.model.provider,
                model: target.model.id,
                thinkingLevel,
                rationale: plan.rationale,
                switched,
            } satisfies RoutingModelEntryData);
        }
        publishRoute(ctx);
        return { model: target.model, thinkingLevel };
    };

    const sidewaysTarget = (
        preset: ResolvedPreset,
        role: RoutingModelRole,
    ): RoutingTarget | undefined =>
        rolePool(preset, role).find(
            (target) =>
                !exhaustedModels.has(modelKey(target.model)) &&
                !transientFailed.has(modelKey(target.model)),
        );

    const routeStandard = (
        request: ModelRouteRequest,
        preset: ResolvedPreset,
        ctx: ExtensionContext,
    ): ModelRoute => {
        if (request.reason === "user") {
            const prompt =
                latestRequestUserText(request) || latestUserText(ctx.sessionManager.getBranch());
            const plan = plannedPlan ?? planForPrompt(prompt, false, preset);
            plannedPlan = undefined;
            pendingRecovery = undefined;
            return selectStandard(plan, request, ctx, true);
        }

        if (request.reason === "direct") {
            const previous = request.previous;
            if (previous) return stickyResult(previous, request);
            const target = preset.pools.base[0] ?? preset.base;
            return { model: target.model, thinkingLevel: target.thinkingLevel ?? "medium" };
        }

        if (request.reason === "retry" && request.failed) {
            const failed = request.failed;
            const failedActive =
                activeTarget !== undefined &&
                modelKey(activeTarget.model) === modelKey(failed.model);
            if (failedActive) {
                const kind = classifyRoutingRetryFailure(failed.message.errorMessage);
                if (kind === "transient") transientFailed.add(modelKey(failed.model));
                if (kind === "billing") exhaustedModels.add(modelKey(failed.model));
                const role: RoutingModelRole =
                    lastRole === "manual" ? "base" : (lastRole ?? "base");
                if (kind === "billing" || kind === "transient") {
                    const target = sidewaysTarget(preset, role);
                    if (target) {
                        return selectStandard(
                            {
                                role,
                                target,
                                rationale: `retrying after ${failed.model.provider}/${failed.model.id} failure`,
                            },
                            request,
                            ctx,
                            true,
                        );
                    }
                    if (kind === "billing") {
                        return selectStandard(
                            { role, target: undefined, rationale: "billing pool exhausted" },
                            request,
                            ctx,
                            true,
                        );
                    }
                }
            }
        }

        if (request.reason === "continuation" && pendingRecovery) {
            const plan = pendingRecovery;
            pendingRecovery = undefined;
            return selectStandard(plan, request, ctx, true);
        }

        const sticky = request.failed ?? request.previous;
        if ((request.reason === "continuation" || request.reason === "retry") && sticky) {
            activeTarget = {
                model: sticky.model,
                ...(sticky.thinkingLevel === undefined
                    ? {}
                    : { thinkingLevel: sticky.thinkingLevel }),
            };
            publishRoute(ctx);
            return stickyResult(sticky, request);
        }

        const plan = plannedPlan ?? {
            role: "base" as const,
            target: roleTarget(preset, "base"),
            rationale: "base model",
        };
        plannedPlan = undefined;
        return selectStandard(plan, request, ctx, false);
    };

    const route = (request: ModelRouteRequest, ctx: ExtensionContext): ModelRoute => {
        const mode = routingModeForModelId(request.model.id);
        if (!mode)
            throw new Error(`Unknown routing model: ${request.model.provider}/${request.model.id}`);
        const preset = ensurePreset(ctx);
        if (!preset) throw new Error("Routing is not configured: no usable preset");
        return routeStandard(request, preset, ctx);
    };

    for (const mode of ROUTING_MODES) {
        pi.registerVirtualModel({
            provider: ROUTING_PROVIDER,
            id: ROUTING_MODEL_IDS[mode],
            name: `Auto ${mode[0]?.toUpperCase()}${mode.slice(1)}`,
            thinkingLevels: ["off"],
            route,
        });
    }

    pi.on("input", (event) => {
        if (!active || event.source === "extension") return;
        const images = (event as { images?: unknown }).images;
        pendingInputs.push({
            text: event.text,
            hasImages: Array.isArray(images) && images.length > 0,
        });
    });

    pi.on("before_agent_start", async (event, ctx) => {
        if (!active || !("prompt" in event)) return;
        const pending = pendingInputs.shift();
        const prompt = pending?.text ?? event.prompt;
        const images = (event as { images?: unknown }).images;
        const hasImages =
            pending?.hasImages === true || (Array.isArray(images) && images.length > 0);
        const preset = ensurePreset(ctx);
        if (!preset) return;
        transientFailed.clear();
        plannedPlan = planForPrompt(prompt, hasImages, preset);
        pendingRecovery = undefined;
    });

    pi.on("turn_end", (event, ctx) => {
        if (active && activeTarget) {
            const ttlMs = getPromptCacheTtlMs(activeTarget.model, undefined);
            if (ttlMs !== undefined) {
                const key = modelKey(activeTarget.model);
                const now = Date.now();
                const usage = (event as { message?: { usage?: Record<string, unknown> } }).message
                    ?.usage;
                const cacheRead = typeof usage?.cacheRead === "number" ? usage.cacheRead : 0;
                const totalTokens = typeof usage?.totalTokens === "number" ? usage.totalTokens : 0;
                const expectedWarm =
                    lastModelUse?.key === key && now < lastModelUse.at + lastModelUse.ttlMs;
                const missed = cacheRead === 0 && expectedWarm && totalTokens > 0;
                lastModelUse = { key, at: now, ttlMs, missed };
                publishRoute(ctx);
            }
        }
        if (!active || !activePreset || !lastRole) return;
        const role = lastRole;
        if (role === "manual") return;
        const rawResults = Array.isArray((event as { toolResults?: unknown }).toolResults)
            ? (event as { toolResults: unknown[] }).toolResults
            : [];
        const toolResults = rawResults.map((result) => {
            const candidate = result as {
                toolName?: unknown;
                isError?: unknown;
                content?: unknown;
            };
            return {
                ...(typeof candidate?.toolName === "string"
                    ? { toolName: candidate.toolName }
                    : {}),
                isError: candidate?.isError === true,
                output: toolResultOutput(result),
            };
        });
        const assistant = assistantFailureInput((event as { message?: unknown }).message);
        const failure: RoutingFailure = classifyRoutingFailure({
            ...(assistant === undefined ? {} : { assistant }),
            repeatedToolCallThreshold: normalizeRepeatedToolCallThreshold(undefined),
            toolResults: toolResults as RoutingFailureInput["toolResults"],
        });
        if (failure.kind === "billing" && activeTarget) {
            exhaustedModels.add(modelKey(activeTarget.model));
        }
        const previous = taskState;
        taskState = recordRoutingFailure(taskState, role, failure, {
            failureThreshold: 2,
            stagnationThreshold: 2,
            recoveryTargetCount: recoveryLadder.length,
            attemptedRemediation: rawResults.some(toolResultAttemptsRemediation),
            developmentSucceeded: rawResults.some(toolResultSignalsDevelopmentSuccess),
        });
        if (role === "fast" && taskState.forceBase && !previous.forceBase) {
            const rationale = "base handover after failure";
            pendingRecovery = {
                role: "base",
                target: roleTarget(activePreset, "base"),
                rationale,
            };
            publishStatus(ctx, "standard", `standard · base · ${rationale}`);
            return;
        }
        if (taskState.recoveryIndex > previous.recoveryIndex) {
            const entry = recoveryLadder[taskState.recoveryIndex];
            if (entry) {
                const rationale =
                    taskState.stagnationEvents > previous.stagnationEvents
                        ? "recovery after repeated stagnation"
                        : `recovery after ${failureReason(failure.kind, failure.signature)}`;
                pendingRecovery = {
                    role: entry.role,
                    target: roleTarget(activePreset, entry.role),
                    rationale,
                };
                publishStatus(ctx, "standard", `standard · ${entry.role} · ${rationale}`);
            }
        }
    });

    pi.on("session_start", async (_event, ctx) => {
        active = true;
        activePresetName = undefined;
        activePreset = undefined;
        taskState = initialRoutingState();
        exhaustedModels.clear();
        transientFailed.clear();
        activeRole = "base";
        activeTarget = undefined;
        activeRationale = undefined;
        lastModelUse = undefined;
        lastRole = undefined;
        plannedPlan = undefined;
        pendingRecovery = undefined;
        recoveryLadder = [];
        pendingInputs = [];
        const config = configRef.current.routing;
        const presets = config?.presets ?? {};
        if (Object.keys(presets).length === 0) {
            publishStatus(ctx);
            return;
        }
        const restored = restoredPresetName(ctx.sessionManager.getBranch());
        const names = [restored, defaultRoutingPresetName(config)].filter(
            (name, index, list): name is string => Boolean(name) && list.indexOf(name) === index,
        );
        for (const name of names) {
            if (activatePreset(name, ctx)) break;
        }
        const mode = ctx.model ? routingModeForModelId(ctx.model.id) : undefined;
        if (mode && ctx.model?.provider === ROUTING_PROVIDER) publishStatus(ctx, mode);
    });

    pi.on("session_shutdown", () => {
        active = false;
    });

    pi.registerCommand("routing-preset", {
        description: "Select a routing model preset after current work finishes",
        getArgumentCompletions: (prefix) => {
            const normalized = prefix.trim().toLowerCase();
            const items = Object.keys(configRef.current.routing?.presets ?? {})
                .filter((name) => name.toLowerCase().startsWith(normalized))
                .sort()
                .map((name) => ({ value: name, label: name }));
            return items.length > 0 ? items : null;
        },
        handler: async (args, ctx) => {
            const presets = configRef.current.routing?.presets ?? {};
            const names = Object.keys(presets).sort();
            if (names.length === 0) {
                warn(ctx, "No routing presets are configured");
                return;
            }
            let name = args.trim();
            if (!name) {
                if (!ctx.hasUI) {
                    warn(ctx, `Usage: /routing-preset <${names.join("|")}>`);
                    return;
                }
                name = (await ctx.ui.select("Routing preset", names)) ?? "";
            }
            if (!name) return;
            if (!ctx.isIdle()) {
                ctx.ui.notify(
                    `Routing preset will apply after the current work is done: ${name}`,
                    "info",
                );
            }
            await ctx.waitForIdle();
            if (activatePreset(name, ctx)) {
                pi.appendEntry(ROUTING_PRESET_ENTRY, { name });
                ctx.ui.notify(`Routing preset activated: ${name}`, "info");
            }
        },
    });

    pi.registerCommand("routing-auto", {
        description: "Clear manual model overrides and return to autopilot/standard",
        handler: async (_args, ctx) => {
            const model = ctx.modelRegistry.find(ROUTING_PROVIDER, ROUTING_MODEL_IDS.standard);
            if (!model) {
                warn(ctx, "Routing model autopilot/standard is not available");
                return;
            }
            if (!ctx.isIdle()) await ctx.waitForIdle();
            if (!(await pi.setModel(model))) {
                warn(ctx, "Routing could not select autopilot/standard");
                return;
            }
            ensurePreset(ctx);
            ctx.ui.notify("Routing restored to autopilot/standard", "info");
        },
    });
}
