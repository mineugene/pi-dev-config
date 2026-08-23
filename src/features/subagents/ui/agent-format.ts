/** Shared formatting/types for subagent inline results, FleetView, and notifications. */

import { getConfig } from "../config/agent-types.ts";
import type { AgentInvocation, SubagentType } from "../state/types.ts";
import type { LifetimeUsage, SessionLike } from "../state/usage.ts";

// ---- Constants ----

/** Horizontal scan frames for animated running indicators. */
export const SPINNER = [
    "⠀⠀⠀⠀",
    "⡇⠀⠀⠀",
    "⣿⠀⠀⠀",
    "⢸⡇⠀⠀",
    "⠀⣿⠀⠀",
    "⠀⢸⡇⠀",
    "⠀⠀⣿⠀",
    "⠀⠀⢸⡇",
    "⠀⠀⠀⣿",
    "⠀⠀⠀⢸",
];

/** Maps a tool name to a human-readable action for activity descriptions. */
const TOOL_DISPLAY: Record<string, string> = {
    read: "reading",
    bash: "running command",
    edit: "editing",
    write: "writing",
    grep: "searching",
    find: "finding files",
    ls: "listing",
};

// ---- Types ----

export type Theme = {
    fg(color: string, text: string): string;
    bold(text: string): string;
};

/** Per-agent live activity state. */
export interface AgentActivity {
    activeTools: Map<string, string>;
    toolUses: number;
    responseText: string;
    session?: SessionLike | undefined;
    /** Current turn count. */
    turnCount: number;
    /** Lifetime usage breakdown — see LifetimeUsage docs. */
    lifetimeUsage: LifetimeUsage;
    /** Completed tool call names, in order. */
    toolCalls?: string[] | undefined;
    /** Bash-gate request currently awaiting a parent decision. */
    bashApproval?: { requestId: string; command: string } | undefined;
}

/** Metadata attached to Agent tool results for custom rendering. */
export interface AgentDetails {
    displayName: string;
    description: string;
    subagentType: string;
    toolUses: number;
    tokens: string;
    durationMs: number;
    status: "queued" | "running" | "completed" | "stopped" | "error" | "background";
    /** Human-readable description of what the agent is currently doing. */
    activity?: string | undefined;
    /** Command blocked pending a parent bash-gate decision. */
    bashApprovalCommand?: string | undefined;
    /** Current spinner frame index (for animated running indicator). */
    spinnerFrame?: number | undefined;
    /** Full effective provider/model identifier. */
    modelName?: string | undefined;
    thinking?: string | undefined;
    /** Notable config tags (e.g. ["thinking: high", "isolated"]). */
    tags?: string[] | undefined;
    /** Current turn count. */
    turnCount?: number | undefined;
    agentId?: string | undefined;
    error?: string | undefined;
    toolCalls?: string[] | undefined;
    lifetimeUsage?: LifetimeUsage | undefined;
}

// ---- Formatting helpers ----

/** Format a token count compactly: "33.8k token", "1.2M token". */
export function formatTokens(count: number): string {
    if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M token`;
    if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k token`;
    return `${count} token`;
}

/**
 * Token count with optional context-fill % and compaction-count annotations.
 * Percent colours: below 70 dim, 70 to 85 warning, 85 and above error.
 * Compaction count rendered as `⇊N` in dim.
 *
 *   "12.3k token"               — no annotations
 *   "12.3k token (45%)"         — percent only
 *   "12.3k token (⇊2)"          — compactions only (e.g. right after compact)
 *   "12.3k token (45% · ⇊2)"    — both
 */
export function formatSessionTokens(
    tokens: number,
    percent: number | null,
    theme: Theme,
    compactions = 0,
): string {
    const tokenStr = formatTokens(tokens);
    const annot: string[] = [];
    if (percent !== null) {
        const color = percent >= 85 ? "error" : percent >= 70 ? "warning" : "dim";
        annot.push(theme.fg(color, `${Math.round(percent)}%`));
    }
    if (compactions > 0) {
        annot.push(theme.fg("dim", `⇊${compactions}`));
    }
    if (annot.length === 0) return tokenStr;
    return `${tokenStr} (${annot.join(" · ")})`;
}

/** Format turn count. */
export function formatTurns(turnCount: number): string {
    return `↻${turnCount}`;
}

/** Format milliseconds as human-readable duration. */
export function formatMs(ms: number): string {
    return `${(ms / 1000).toFixed(1)}s`;
}

/** Format duration from start/completed timestamps. */
export function formatDuration(startedAt: number, completedAt?: number): string {
    if (completedAt) return formatMs(completedAt - startedAt);
    return `${formatMs(Date.now() - startedAt)} (running)`;
}

/** Get display name for any agent type (built-in or custom). */
export function getDisplayName(type: SubagentType): string {
    return getConfig(type).displayName;
}

/** Format effective invocation metadata for user-facing displays. */
export function buildInvocationTags(invocation: AgentInvocation | undefined): {
    modelName?: string | undefined;
    thinking?: string | undefined;
    tags: string[];
} {
    const tags: string[] = [];
    if (!invocation) return { tags };
    if (invocation.thinking) tags.push(`thinking: ${invocation.thinking}`);
    if (invocation.isolated) tags.push("isolated");
    if (invocation.isolation === "worktree") tags.push("worktree");
    if (invocation.inheritContext) tags.push("inherit context");
    return {
        ...(invocation.modelName !== undefined ? { modelName: invocation.modelName } : {}),
        tags,
    };
}

/** Truncate text to a single line, max `len` chars. */
function truncateLine(text: string, len = 60): string {
    const line =
        text
            .split("\n")
            .find((l) => l.trim())
            ?.trim() ?? "";
    if (line.length <= len) return line;
    return `${line.slice(0, len)}…`;
}

export function formatBashApprovalActivity(command: string): string {
    return `Waiting for bash approval · ${command}`;
}

/** Build a human-readable activity string from currently-running tools or response text. */
export function describeActivity(activeTools: Map<string, string>, responseText?: string): string {
    if (activeTools.size > 0) {
        const groups = new Map<string, number>();
        for (const toolName of activeTools.values()) {
            const action = TOOL_DISPLAY[toolName] ?? toolName;
            groups.set(action, (groups.get(action) ?? 0) + 1);
        }

        const parts: string[] = [];
        for (const [action, count] of groups) {
            if (count > 1) {
                parts.push(`${action} ${count} ${action === "searching" ? "patterns" : "files"}`);
            } else {
                parts.push(action);
            }
        }
        return `${parts.join(", ")}…`;
    }

    // No tools active — show truncated response text if available
    if (responseText && responseText.trim().length > 0) {
        return truncateLine(responseText);
    }

    return "thinking…";
}
