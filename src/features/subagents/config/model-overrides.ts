import {
    defaultRoutingTargetSetting,
    type PiDevConfig,
    routingModelId,
} from "../../../shared/infra/config.ts";
import { getAgentConfig } from "./agent-types.ts";

/** Apply explicit per-agent models, then the active routing preset's draft fallback. */
export function applyAgentModelOverrides(config: PiDevConfig, activePresetName?: string): void {
    for (const [type, value] of Object.entries(config.subagents ?? {})) {
        if (!value.model) continue;
        const agent = getAgentConfig(type);
        if (agent) agent.model = value.model;
    }

    const explore = getAgentConfig("explore");
    const exploreOverride = Object.entries(config.subagents ?? {}).find(
        ([type]) => type.toLowerCase() === "explore",
    )?.[1].model;
    const draftModel = routingModelId(
        defaultRoutingTargetSetting(config.routing, "draft", activePresetName),
    );
    if (explore?.isDefault && !exploreOverride && draftModel) explore.model = draftModel;
}
