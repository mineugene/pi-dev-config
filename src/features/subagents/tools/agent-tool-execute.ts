import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { sanitizeText } from "../../../shared/adapters/terminal-text.ts";
import type { ResolvedAgent } from "../config/agent-types.ts";
import { resolveAgentInvocationConfig } from "../config/invocation-config.ts";
import type { SubagentsSettings } from "../config/settings.ts";
import type { SubagentContext } from "../context/operation-context.ts";
import type { AgentManager } from "../lifecycle/agent-manager.ts";
import type { AgentInvocation, SpawnOptions, SubagentType } from "../state/types.ts";
import { type AgentDetails, buildInvocationTags, getDisplayName } from "../ui/agent-format.ts";
import type { FleetList } from "../ui/fleet-list.ts";
import { SubagentOperationError } from "./tool-result.ts";

type AgentToolUpdate = (update: {
    content: Array<{ type: "text"; text: string }>;
    details: AgentDetails;
}) => void;

type AgentToolExecuteDeps = {
    pi: ExtensionAPI;
    manager: AgentManager;
    fleet: FleetList;
    getModelDefaults?: () => Pick<SubagentsSettings, "defaultModel" | "defaultReasoningEffort">;
};

/** Already-normalized spawn policy; model authorization and manager tracking remain shared. */
export function createSpawnExecution(
    deps: AgentToolExecuteDeps,
    start: (
        ctx: SubagentContext,
        type: SubagentType,
        prompt: string,
        options: SpawnOptions,
        signal?: AbortSignal | undefined,
    ) => string | Promise<string>,
) {
    const { pi, manager, fleet } = deps;
    return async (
        toolCallId: string,
        params: {
            message: string;
            agent: ResolvedAgent;
            forkContext: boolean;
            taskName?: string | undefined;
            model?: string | undefined;
            reasoning_effort?: string | undefined;
        },
        signal: AbortSignal | undefined,
        _onUpdate: AgentToolUpdate | undefined,
        ctx: SubagentContext,
    ): Promise<{ agentId: string; details: AgentDetails }> => {
        signal?.throwIfAborted();
        ctx.signal?.throwIfAborted();
        if (!params.message.trim()) return failedResult("Empty message can't be sent to an agent.");
        const { type: subagentType, config: agentConfig } = params.agent;
        const description = params.taskName ?? deriveDisplayDescription(params.message);
        const displayName = description || getDisplayName(subagentType);
        let resolvedConfig: ReturnType<typeof resolveAgentInvocationConfig>;
        try {
            resolvedConfig = resolveAgentInvocationConfig(
                agentConfig,
                params,
                {
                    ...ctx,
                    thinking: ctx.thinking ?? pi.getThinkingLevel(),
                },
                deps.getModelDefaults?.(),
            );
        } catch (error) {
            return failedResult(
                error instanceof Error ? error.message : String(error),
                subagentType,
            );
        }
        const { model, thinking } = resolvedConfig;

        const agentInvocation: AgentInvocation = {
            ...(model ? { modelName: `${model.provider}/${model.id}` } : {}),
            thinking,
        };
        const { tags } = buildInvocationTags(agentInvocation);

        signal?.throwIfAborted();
        ctx.signal?.throwIfAborted();
        const options = {
            taskName: params.taskName,
            description: displayName,
            model,
            thinkingLevel: thinking,
            forkContext: params.forkContext,
            invocation: agentInvocation,
            allowedTools: ctx.allowedTools,
        };
        const id = await start(ctx, subagentType, params.message, options, signal);

        const record = manager.getRecord(id);
        if (record) record.toolCallId = toolCallId;
        fleet.ensureTimer();
        fleet.update();

        const status = record?.status === "queued" ? "queued" : "running";
        return {
            agentId: id,
            details: {
                displayName,
                description: displayName,
                subagentType,
                modelName: agentInvocation.modelName,
                thinking,
                tags: tags.length > 0 ? tags : undefined,
                toolUses: 0,
                tokens: "",
                durationMs: 0,
                status,
                agentId: id,
            },
        };
    };
}

function failedResult(message: string, subagentType = "default"): never {
    throw new SubagentOperationError(message, {
        displayName: subagentType,
        description: "",
        subagentType,
        toolUses: 0,
        tokens: "",
        durationMs: 0,
        status: "error" as const,
        error: message,
    });
}

function deriveDisplayDescription(message: string): string {
    const line = sanitizeText(message)
        .split("\n")
        .find((candidate) => candidate.trim().length > 0)
        ?.trim();
    if (!line) return "";
    return line.length > 60 ? `${line.slice(0, 59)}…` : line;
}
