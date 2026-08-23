/**
 * types.ts — Type definitions for the subagent system.
 */

import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentSession, FileEntry } from "@earendil-works/pi-coding-agent";
import { isEffortLevel } from "../domain/effort.ts";
import type { CompactionInfo } from "../lifecycle/agent-manager.ts";
import type { ToolActivity } from "../runner/agent-runner.ts";
import type { AssistantUsage, LifetimeUsage } from "./usage.ts";

export type { ThinkingLevel };

export const isThinkingLevel = isEffortLevel;

export const MISSING_FINAL_RESPONSE_ERROR = "Agent completed without a final response.";

export function isMissingFinalResponse(status: string, result?: string): boolean {
    return status === "completed" && !result?.trim();
}

/** Agent type: any string name (built-in defaults or user-defined). */
export type SubagentType = string;

export type IsolationMode = "worktree";

export type BashGatePolicy = "deny" | "prompt";

/** Unified agent configuration — used for both default and user-defined agents. */
export interface AgentConfig {
    name: string;
    displayName?: string | undefined;
    description: string;
    builtinToolNames?: string[] | undefined;
    /** Tool denylist — these tools are removed even if `builtinToolNames` or extensions include them. */
    disallowedTools?: string[] | undefined;
    /** true = inherit all, string[] = only listed, false = none */
    extensions: true | string[] | false;
    /** true = inherit all, string[] = only listed, false = none */
    skills: true | string[] | false;
    model?: string | undefined;
    thinking?: string | undefined;
    /** Persist this subagent as a normal pi session instead of keeping it in memory only. */
    persistSession?: boolean | undefined;
    /** Optional session directory used when persistSession is true. Omitted = pi's normal session location. */
    sessionDir?: string | undefined;
    systemPrompt: string;
    promptMode: "replace" | "append";
    /** Default for spawn: fork parent conversation. undefined = caller decides. */
    inheritContext?: boolean | undefined;
    /** Default for spawn: no extension tools. undefined = caller decides. */
    isolated?: boolean | undefined;
    /** Gated bash policy for this subagent. */
    bashGatePolicy?: BashGatePolicy | undefined;
    /** Isolation mode — "worktree" runs the agent in a temporary git worktree */
    isolation?: IsolationMode | undefined;
    /** true = this is an embedded default agent (informational) */
    isDefault?: boolean | undefined;
    /** false = agent is hidden from the registry */
    enabled?: boolean | undefined;
    /** Where this agent was loaded from */
    source?: "default" | "project" | "global" | undefined;
}

export type JoinMode = "async" | "smart";

export interface AgentFailure {
    timestamp: number;
    phase: "assistant" | "runner" | "manager";
    message: string;
    name?: string | undefined;
    stop_reason?: string | undefined;
    provider?: string | undefined;
    model?: string | undefined;
    manager_signal_aborted?: boolean | undefined;
}

export interface AgentAbort {
    timestamp: number;
    source: "stop" | "interrupt" | "shutdown";
    reason?: string | undefined;
}

export interface AgentInvocation {
    /** Full effective provider/model identifier. */
    modelName?: string | undefined;
    thinking?: ThinkingLevel | undefined;
    isolated?: boolean | undefined;
    inheritContext?: boolean | undefined;
    isolation?: IsolationMode | undefined;
}

export interface AgentRecord {
    id: string;
    /** Canonical named-task identity, retained across runtime replacement. */
    taskName?: string | undefined;
    /** Original delegation ceiling; reload may narrow but never widen it. */
    allowedTools?: string[] | undefined;
    /** Conversation identity survives unloading its Pi runtime. */
    sessionId?: string | undefined;
    /** Manager-owned active branch, without extension state or approval allowances. */
    retainedConversation?: { sessionId: string; cwd: string; entries: FileEntry[] } | undefined;
    /** Random token for this live session; a reopened conversation gets a new one. */
    incarnation?: string | undefined;
    /** Turn generation within this live session. An idle reopen reserves generation 1 for its first input. */
    generation: number;
    type: SubagentType;
    parentSessionId: string;
    /** Root conversation trust boundary shared by every descendant. */
    rootSessionId?: string | undefined;
    /** Raw task supplied by the caller, without inherited parent context. */
    prompt: string;
    description: string;
    status: "idle" | "queued" | "running" | "completed" | "stopped" | "error";
    result?: string | undefined;
    error?: string | undefined;
    toolUses: number;
    /** Bounded tool-call summaries retained for expanded completion rendering. */
    toolCalls: string[];
    omittedToolCalls: number;
    startedAt: number;
    completedAt?: number | undefined;
    session?: AgentSession | undefined;
    abortController?: AbortController | undefined;
    promise?: Promise<string> | undefined;
    groupId?: string | undefined;
    /** Steering messages queued before the session was ready. */
    pendingSteers?: string[] | undefined;
    /** Message to resume with after cancelling the current operation. */
    pendingCancelSteer?: string | undefined;
    /** Worktree info if the agent is running in an isolated worktree. */
    worktree?: { path: string; branch: string; baseSha: string } | undefined;
    /** Parent repository root used to clean up the worktree. */
    worktreeBaseCwd?: string | undefined;
    /** Worktree cleanup result after agent completion. */
    worktreeResult?: { hasChanges: boolean; branch?: string | undefined } | undefined;
    /** The tool_use_id from the original spawn_agent tool call. */
    toolCallId?: string | undefined;
    /** Path to the streaming output transcript file. */
    outputFile?: string | undefined;
    /** Cleanup function for the output file stream subscription. */
    outputCleanup?: (() => void) | undefined;
    /**
     * Lifetime usage breakdown, accumulated via `message_end` events. Survives
     * compaction. Total = input + output + cacheWrite (cacheRead deliberately
     * excluded — see issue #38). Initialized to zeros at spawn.
     */
    lifetimeUsage: LifetimeUsage;
    /** Number of times this agent's session has compacted. Initialized to 0 at spawn. */
    compactionCount: number;
    /** Nesting level: root-spawned agents are depth 1. */
    depth: number;
    /** Manager id of the spawning agent; undefined when the root session spawned it. */
    parentId?: string | undefined;
    /** Manager-owned selection, finalized at session creation and retained across unload/close. */
    invocation: AgentInvocation;
    /** Chronological provider/runner failures, retained so a later abort cannot hide an earlier cause. */
    failureHistory: AgentFailure[];
    /** Explicit cancellation initiated by the subagent manager, if any. */
    abort?: AgentAbort | undefined;
}

export interface NotificationDetails {
    id: string;
    description: string;
    status: string;
    toolUses: number;
    turnCount: number;
    totalTokens: number;
    durationMs: number;
    outputFile?: string | undefined;
    error?: string | undefined;
    resultPreview: string;
    /** Additional agents in a group notification. */
    others?: NotificationDetails[] | undefined;
}

export interface WaitAgentSender {
    id: string;
    type: SubagentType;
    title: string;
    /** UI-only invocation metadata; omitted from the tool's text result. */
    model_name?: string | undefined;
    thinking?: ThinkingLevel | undefined;
}

export type WaitAgentStatus =
    | "pending_init"
    | "running"
    | "interrupted"
    | "shutdown"
    | "not_found"
    | { completed: string | null }
    | { errored: string };

export interface EnvInfo {
    isGitRepo: boolean;
    branch: string;
    platform: string;
}

export interface SpawnOptions {
    /** Harness-only named task segment; validated and reserved by the manager. */
    taskName?: string | undefined;
    description: string;
    allowedTools?: string[] | undefined;
    /** Explicitly wait for another agent to close when capacity is exhausted. */
    queueIfBusy?: boolean | undefined;
    model?: Model<Api> | undefined;
    isolated?: boolean | undefined;
    thinkingLevel?: ThinkingLevel | undefined;
    /** Copy the active parent conversation into the child session. */
    forkContext?: boolean | undefined;
    /** Selected parent conversation entries imported into an independent child. */
    parentEntries?: import("@earendil-works/pi-coding-agent").SessionEntry[] | undefined;
    /** Inherited parent context text for append-mode agents. */
    inheritContext?: boolean | undefined;
    parentContext?: string | undefined;
    /**
     * Working directory for the agent (absolute path). Default: parent session
     * cwd. The agent's tools operate here, but .pi config (extensions, skills,
     * settings) still loads from the parent session's project — the
     * target directory's `.pi` extensions never execute.
     */
    cwd?: string | undefined;
    /** Resolved invocation snapshot captured for UI display. */
    invocation?: AgentInvocation | undefined;
    /** Isolation mode — "worktree" creates a temp git worktree for the agent. */
    isolation?: IsolationMode | undefined;
    /** Parent abort signal — when aborted, the subagent is also stopped. */
    signal?: AbortSignal | undefined;
    /** Called on tool start/end with activity info (for streaming progress to UI). */
    onToolActivity?: ((activity: ToolActivity) => void) | undefined;
    /** Called on streaming text deltas from the assistant response. */
    onTextDelta?: ((delta: string, fullText: string) => void) | undefined;
    /** Called when the agent session is created (for accessing session stats). */
    onSessionCreated?: ((session: AgentSession) => void) | undefined;
    /** Called at the end of each agentic turn with the cumulative count. */
    onTurnEnd?: ((turnCount: number) => void) | undefined;
    /** Called once per assistant message_end with that message's usage delta. */
    onAssistantUsage?: ((usage: AssistantUsage) => void) | undefined;
    /** Called when the session successfully compacts. */
    onCompaction?: ((info: CompactionInfo) => void) | undefined;
    /** Called for every failed assistant response, not only the terminal one. */
    onAssistantFailure?: ((failure: AgentFailure) => void) | undefined;
    /** Spawning agent, when the caller is a child. */
    parent?: { id: string | undefined; depth: number };
}

export type { LifetimeUsage };
