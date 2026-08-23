import type { Api, Model } from "@earendil-works/pi-ai";
import type { ProviderConfig } from "@earendil-works/pi-coding-agent";
import { allowedSubagentModels } from "../config/model-scope.ts";
import type { SubagentContext } from "./operation-context.ts";

/** Session data a spawned agent may safely use after its parent context becomes stale. */
export interface ParentSnapshot {
    cwd: string;
    sessionId: string;
    systemPrompt: string;
    model?: Model<Api> | undefined;
    availableModels: Model<Api>[];
    scopedModels?: Array<{ model: Model<Api> }> | undefined;
    providers: Array<[string, ProviderConfig]>;
}

export function snapshotParent(ctx: SubagentContext): ParentSnapshot {
    const registry = ctx.modelRegistry;
    const providers: Array<[string, ProviderConfig]> = [];
    if (registry) {
        for (const id of registry.getRegisteredProviderIds?.() ?? []) {
            const config = registry.getRegisteredProviderConfig?.(id);
            if (config) providers.push([id, config]);
        }
    }
    return {
        cwd: ctx.cwd,
        sessionId: ctx.sessionManager?.getSessionId?.() ?? "root",
        systemPrompt: ctx.getSystemPrompt?.() ?? "",
        model: ctx.model,
        availableModels: registry?.getAvailable?.() ?? (ctx.model ? [ctx.model] : []),
        scopedModels: allowedSubagentModels(ctx).map((model) => ({ model })),
        providers,
    };
}
