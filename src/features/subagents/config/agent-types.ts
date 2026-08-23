/**
 * agent-types.ts — Unified agent type registry.
 *
 * Merges embedded default agents with user-defined agents from .pi/agents/*.md.
 * User agents override defaults with the same name. Disabled agents are kept but excluded from spawning.
 */

import { createCodingTools, createReadOnlyTools } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../state/types.ts";
import { DEFAULT_AGENTS } from "./default-agents.ts";

/**
 * All known built-in tool names, derived from pi's own tool factories rather
 * than hardcoded so the set tracks pi-mono if it adds/renames a built-in.
 * `createCodingTools` gives read/bash/edit/write; `createReadOnlyTools` gives
 * read/grep/find/ls; their de-duplicated union is the 7 built-ins
 * (read, bash, edit, write, grep, find, ls). The `cwd` only binds tool
 * operations we never invoke here — we read each tool's `.name` and discard it.
 */
export const BUILTIN_TOOL_NAMES: string[] = [
    ...new Set([...createCodingTools("."), ...createReadOnlyTools(".")].map((t) => t.name)),
];

/** Unified runtime registry of all agents (defaults + user-defined). */
const agents = new Map<string, AgentConfig>();

/** When true, DEFAULT_AGENTS are skipped during registration. */
let disableDefaults = false;

/** Check whether default agents are disabled. */
export function isDefaultsDisabled(): boolean {
    return disableDefaults;
}

/** Set whether default agents are disabled. */
export function setDefaultsDisabled(b: boolean): void {
    disableDefaults = b;
}

/**
 * Register agents into the unified registry.
 * Starts with DEFAULT_AGENTS, then overlays user agents (overrides defaults with same name).
 * Disabled agents (enabled === false) are kept in the registry but excluded from spawning.
 */
export function registerAgents(userAgents: Map<string, AgentConfig>): void {
    agents.clear();

    // Start with defaults (unless disabled via settings)
    if (!disableDefaults) {
        for (const [name, config] of DEFAULT_AGENTS) {
            agents.set(name, { ...config });
        }
    }

    // Overlay user agents (overrides defaults with same name)
    for (const [name, config] of userAgents) {
        agents.set(name, { ...config });
    }
}

/** Case-insensitive key resolution. */
function resolveKey(name: string): string | undefined {
    if (agents.has(name)) return name;
    const lower = name.toLowerCase();
    for (const key of agents.keys()) {
        if (key.toLowerCase() === lower) return key;
    }
    return undefined;
}

/** Resolve a type name case-insensitively. Returns the canonical key or undefined. */
export function resolveType(name: string): string | undefined {
    return resolveKey(name);
}

/** Get the agent config for a type (case-insensitive). */
export function getAgentConfig(name: string): AgentConfig | undefined {
    const key = resolveKey(name);
    return key ? agents.get(key) : undefined;
}

/** Get all enabled type names (for spawning and tool descriptions). */
export function getAvailableTypes(): string[] {
    return [...agents.entries()]
        .filter(([_, config]) => config.enabled !== false)
        .map(([name]) => name);
}

/** Get all type names including disabled (for UI listing). */
export function getAllTypes(): string[] {
    return [...agents.keys()];
}

/** Get built-in tool names for a type (case-insensitive). */
export function getToolNamesForType(type: string): string[] {
    const key = resolveKey(type);
    const raw = key ? agents.get(key) : undefined;
    const config = raw?.enabled !== false ? raw : undefined;
    // `undefined` (definition omitted the field) means all built-ins; an explicit `[]`
    // (`tools: none`) means zero built-ins.
    return config?.builtinToolNames ?? [...BUILTIN_TOOL_NAMES];
}

/** Get config for a type (case-insensitive, returns a SubagentTypeConfig-compatible object). Falls back to general. */
export function getConfig(type: string): {
    displayName: string;
    description: string;
    builtinToolNames: string[];
    extensions: true | string[] | false;
    skills: true | string[] | false;
    promptMode: "replace" | "append";
} {
    const key = resolveKey(type);
    const config = key ? agents.get(key) : undefined;
    if (config && config.enabled !== false) {
        return {
            displayName: config.displayName ?? config.name,
            description: config.description,
            builtinToolNames: config.builtinToolNames ?? BUILTIN_TOOL_NAMES,
            extensions: config.extensions,
            skills: config.skills,
            promptMode: config.promptMode,
        };
    }

    // Fallback for unknown/disabled types — general config
    const gp = agents.get("general");
    if (gp && gp.enabled !== false) {
        return {
            displayName: gp.displayName ?? gp.name,
            description: gp.description,
            builtinToolNames: gp.builtinToolNames ?? BUILTIN_TOOL_NAMES,
            extensions: gp.extensions,
            skills: gp.skills,
            promptMode: gp.promptMode,
        };
    }

    // Absolute fallback (should never happen)
    return {
        displayName: "Agent",
        description:
            "General-purpose agent for delegated implementation work with a concrete benefit",
        builtinToolNames: BUILTIN_TOOL_NAMES,
        extensions: true,
        skills: true,
        promptMode: "append",
    };
}

export type ResolvedAgent = { type: string; config: AgentConfig; matched: boolean };
export type SpawnAgentResolution = { agent: ResolvedAgent } | { error: string };

/** Resolve an agent type against the merged default/custom registry. */
export function resolveAgent(requestedType?: string): ResolvedAgent {
    const requested = requestedType?.trim() || "general";
    const key = resolveKey(requested);
    const config = key ? agents.get(key) : undefined;
    if (config && config.enabled !== false) {
        return { type: key ?? requested, config, matched: key === requested };
    }
    const fallback = getConfig(requested);
    return {
        type: requested,
        config: {
            name: requested,
            displayName: fallback.displayName,
            description: fallback.description,
            builtinToolNames: fallback.builtinToolNames,
            extensions: fallback.extensions,
            skills: fallback.skills,
            systemPrompt: config?.systemPrompt ?? "",
            promptMode: fallback.promptMode,
        },
        matched: false,
    };
}

/** Apply spawn_agent's role defaults and full-history inheritance rules. */
export function resolveSpawnAgent(
    requestedType: string | undefined,
    forkContext: boolean | undefined,
    parentType: string | undefined,
): SpawnAgentResolution {
    const requested = requestedType?.trim() || undefined;
    if (forkContext && requested !== undefined) {
        return {
            error: "Full-history forked agents inherit the parent agent type; omit agent_type, or spawn without a full-history fork.",
        };
    }
    const name = requested ?? (forkContext ? parentType : undefined) ?? "general";
    if (requested !== undefined && !resolveType(requested)) {
        return { error: `unknown agent_type '${requested}'` };
    }
    if (requested === undefined && name !== "general" && !resolveType(name)) {
        return { error: `Unknown inherited agent_type '${name}'.` };
    }
    return { agent: resolveAgent(name) };
}
