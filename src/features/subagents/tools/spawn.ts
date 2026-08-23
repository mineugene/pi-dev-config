/**
 * spawn.ts — Starts background subagents, preserving pi-dev custom agents, model
 * scope, worktree isolation, output transcripts, activity tracking, and group joins.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getAgentConfig, resolveType } from "../config/agent-types.ts";
import {
    isModelInScope,
    readEnabledModels,
    resolveEnabledModels,
} from "../config/enabled-models.ts";
import { resolveModel } from "../config/model-resolver.ts";
import { createActivityTracker } from "../context/activity-tracker.ts";
import type { SubagentContext } from "../context/operation-context.ts";
import type { AgentManager } from "../lifecycle/agent-manager.ts";
import { spawnNamed } from "../lifecycle/task-paths.ts";
import {
    createOutputFilePath,
    streamToOutputFile,
    writeInitialEntry,
} from "../runner/output-file.ts";
import {
    type AgentInvocation,
    isThinkingLevel,
    type JoinMode,
    type SpawnOptions,
    type ThinkingLevel,
} from "../state/types.ts";
import type { AgentActivity } from "../ui/agent-format.ts";
import type { FleetList } from "../ui/fleet-list.ts";

export type SpawnDeps = {
    pi: ExtensionAPI;
    manager: AgentManager;
    agentActivity: Map<string, AgentActivity>;
    fleet: FleetList;
    reloadCustomAgents: () => void;
    isScopeModelsEnabled: () => boolean;
    getDefaultJoinMode: () => JoinMode;
    trackSpawned: (id: string, joinMode: JoinMode) => void;
};

export type SpawnRequest = {
    toolCallId: string;
    /** Agent type from the tool call; undefined means "general". */
    agentType: string | undefined;
    /** Task name, shown as the agent's description. */
    taskName: string;
    prompt: string;
    model?: string | undefined;
    thinking?: string | undefined;
    /** Explicit fork choice; undefined falls back to the agent type's default. */
    inheritContext?: boolean | undefined;
    /** Precomputed prompt prefix for bounded integer fork history. */
    parentContext?: string | undefined;
    caller?: { id: string; depth: number } | undefined;
    ctx: ExtensionContext;
};

/** Resolve the model: explicit request > agent config > parent. Config errors fall back silently. */
function resolveSpawnModel(
    request: SpawnRequest,
    configModel: string | undefined,
): Model<Api> | undefined {
    const { ctx } = request;
    const fallback = ctx.model as Model<Api> | undefined;
    const input = request.model ?? configModel;
    if (!input) return fallback;
    const resolved = resolveModel(input, ctx.modelRegistry);
    if (typeof resolved !== "string") return resolved;
    if (request.model !== undefined) throw new Error(resolved);
    return fallback;
}

function assertNativeModelScope(
    ctx: ExtensionContext,
    model: Model<Api> | undefined,
    requested: boolean,
): void {
    const scopedModels = ctx.scopedModels ?? [];
    if (!model || scopedModels.length === 0) return;
    const allowed = ctx.modelRegistry
        .getAvailable()
        .filter((candidate) =>
            scopedModels.some(
                ({ model: scoped }) =>
                    scoped.provider === candidate.provider && scoped.id === candidate.id,
            ),
        );
    if (
        allowed.some(
            (candidate) => candidate.provider === model.provider && candidate.id === model.id,
        )
    ) {
        return;
    }
    const label = `${model.provider}/${model.id}`;
    if (!requested && ctx.model === model) {
        ctx.ui.notify(`Agent using out-of-scope inherited model "${label}"`, "warning");
        return;
    }
    const list = allowed
        .map((candidate) => `  ${candidate.provider}/${candidate.id}`)
        .sort()
        .join("\n");
    throw new Error(
        `Model not in scope: "${label}".\n\nAllowed models (from session scope):\n${list}`,
    );
}

function checkEnabledModels(
    ctx: ExtensionContext,
    model: Model<Api> | undefined,
    configName: string,
    requested: boolean,
    isScopeModelsEnabled: () => boolean,
): void {
    if (!isScopeModelsEnabled() || !model) return;
    const allowed = resolveEnabledModels(readEnabledModels(ctx.cwd), ctx.modelRegistry, ctx.cwd);
    if (!allowed || isModelInScope(model, allowed)) return;
    const label = `${model.provider}/${model.id}`;
    if (requested) {
        const list = [...allowed]
            .sort()
            .map((entry) => `  ${entry}`)
            .join("\n");
        throw new Error(
            `Model not in scope: "${label}".\n\nAllowed models (from enabledModels):\n${list}`,
        );
    }
    ctx.ui.notify(`Agent "${configName}" using out-of-scope model "${label}"`, "warning");
}

function emitCreated(deps: SpawnDeps, id: string, type: string, description: string): void {
    deps.pi.events.emit("subagents:created", { id, type, description });
}

/** Start a background agent from the normalized direct-tool request. */
export async function spawnExecutionAgent(
    deps: SpawnDeps & {
        pi: ExtensionAPI;
        manager: AgentManager;
        fleet: FleetList;
    },
    ctx: SubagentContext,
    subagentType: string,
    prompt: string,
    options: SpawnOptions,
    signal?: AbortSignal | undefined,
): Promise<string> {
    const {
        pi,
        manager,
        agentActivity,
        fleet,
        reloadCustomAgents,
        isScopeModelsEnabled,
        getDefaultJoinMode,
        trackSpawned,
    } = deps;
    reloadCustomAgents();
    if (!resolveType(subagentType)) throw new Error(`Unknown agent type "${subagentType}".`);
    const config = getAgentConfig(subagentType);
    checkEnabledModels(
        ctx as ExtensionContext,
        options.model ?? (ctx.model as Model<Api> | undefined),
        config?.displayName ?? subagentType,
        options.invocation?.modelName !== undefined,
        isScopeModelsEnabled,
    );

    const { state: bgState, callbacks: bgCallbacks } = createActivityTracker();
    const id = await spawnNamed(
        manager,
        pi,
        ctx,
        subagentType,
        prompt,
        {
            ...options,
            isolation: options.isolation ?? config?.isolation,
            queueIfBusy: true,
            ...bgCallbacks,
        },
        signal,
    );
    const record = manager.getRecord(id);
    if (record) {
        record.toolCallId = options.taskName ?? id;
        record.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
        writeInitialEntry(record.outputFile, id, prompt, ctx.cwd);
        if (record.session) {
            record.outputCleanup = streamToOutputFile(
                record.session,
                record.outputFile,
                id,
                ctx.cwd,
            );
        }
    }
    trackSpawned(id, getDefaultJoinMode());
    agentActivity.set(id, bgState);
    fleet.ensureTimer();
    fleet.update();
    emitCreated(deps, id, subagentType, options.description);
    return id;
}

/** Legacy direct spawn path used by compatibility tests and programmatic callers. */
export function spawnBackgroundAgent(deps: SpawnDeps, request: SpawnRequest): string {
    const {
        pi,
        manager,
        agentActivity,
        fleet,
        reloadCustomAgents,
        isScopeModelsEnabled,
        getDefaultJoinMode,
        trackSpawned,
    } = deps;
    const { ctx } = request;
    reloadCustomAgents();

    const subagentType = request.agentType ?? "general";
    if (!resolveType(subagentType)) throw new Error(`Unknown agent type "${subagentType}".`);
    const config = getAgentConfig(subagentType);

    const model = resolveSpawnModel(request, config?.model);
    const modelFromRequest = request.model !== undefined;
    assertNativeModelScope(ctx, model, modelFromRequest);
    checkEnabledModels(
        ctx,
        model,
        config?.displayName ?? subagentType,
        modelFromRequest,
        isScopeModelsEnabled,
    );

    const thinking: ThinkingLevel =
        model?.reasoning === false
            ? "off"
            : isThinkingLevel(request.thinking)
              ? request.thinking
              : isThinkingLevel(config?.thinking)
                ? config.thinking
                : pi.getThinkingLevel();
    const inheritContext = request.inheritContext ?? config?.inheritContext ?? true;

    const isolated = config?.isolated ?? false;
    const invocation: AgentInvocation = {
        ...(model !== undefined ? { modelName: `${model.provider}/${model.id}` } : {}),
        thinking,
        isolated,
        inheritContext,
        ...(config?.isolation !== undefined ? { isolation: config.isolation } : {}),
    };
    const { state: bgState, callbacks: bgCallbacks } = createActivityTracker();

    // The output file is set synchronously after spawn, before onSessionCreated fires.
    let id = "";
    const origOnSession = bgCallbacks.onSessionCreated;
    bgCallbacks.onSessionCreated = (session) => {
        origOnSession(session);
        const rec = manager.getRecord(id);
        if (rec?.outputFile)
            rec.outputCleanup = streamToOutputFile(session, rec.outputFile, id, ctx.cwd);
    };

    id = manager.spawn(pi, ctx, subagentType, request.prompt, {
        ...(request.taskName !== undefined ? { taskName: request.taskName } : {}),
        description: request.taskName,
        ...(model !== undefined ? { model } : {}),
        isolated,
        inheritContext,
        ...(request.parentContext !== undefined ? { parentContext: request.parentContext } : {}),
        thinkingLevel: thinking,
        ...(config?.isolation !== undefined ? { isolation: config.isolation } : {}),
        invocation,
        queueIfBusy: true,
        ...(request.caller !== undefined ? { parent: request.caller } : {}),
        ...bgCallbacks,
    });

    const record = manager.getRecord(id);
    if (record) {
        record.toolCallId = request.toolCallId;
        record.outputFile = createOutputFilePath(ctx.cwd, id, ctx.sessionManager.getSessionId());
        writeInitialEntry(record.outputFile, id, request.prompt, ctx.cwd);
    }

    trackSpawned(id, getDefaultJoinMode());
    agentActivity.set(id, bgState);
    fleet.ensureTimer();
    fleet.update();
    emitCreated(deps, id, subagentType, request.taskName);
    return id;
}
