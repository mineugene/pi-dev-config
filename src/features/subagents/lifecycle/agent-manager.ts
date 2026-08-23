import { randomUUID } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentSession, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { resolveAgent } from "../config/agent-types.ts";
import {
    allowedSubagentModels,
    assertAgentModel,
    assertSubagentModel,
} from "../config/model-scope.ts";
import { assertValidSpawnCwd } from "../config/spawn-cwd.ts";
import { captureSubagentContext, type SubagentContext } from "../context/operation-context.ts";
import { type ParentSnapshot, snapshotParent } from "../context/parent-snapshot.ts";
import type { RegisterCollaboration } from "../context/subagent-context.ts";
import type { SubagentMessageDetails } from "../messaging/subagent-messages.ts";
import { resumeAgent, runAgent, steerAgent, type ToolActivity } from "../runner/agent-runner.ts";
import { cleanupWorktree, createWorktree, pruneWorktrees } from "../runner/worktree.ts";
import type { AgentRecord, SpawnOptions, SubagentType } from "../state/types.ts";
import { MISSING_FINAL_RESPONSE_ERROR } from "../state/types.ts";
import { type AssistantUsage, recordAssistantUsage } from "../state/usage.ts";
import { formatToolCall, summarizeToolArg } from "../ui/tool-call-format.ts";
import { AgentCloser, type ClosedAgentRecord } from "./agent-close.ts";
import { AgentDelivery, type TaskDelivery } from "./agent-delivery.ts";
import { AgentInterrupter } from "./agent-interruption.ts";
import { AgentReopener, type ReopenOptions } from "./agent-reopen.ts";
import { AgentRuntimes } from "./agent-runtimes.ts";
import { AgentTree, getAgentSessionId } from "./agent-tree.ts";
import { TaskPaths } from "./task-paths.ts";

export type OnAgentComplete = (record: AgentRecord, generation: number) => void;
export type OnAgentStart = (record: AgentRecord) => void;
export type OnAgentCompact = (record: AgentRecord, info: CompactionInfo) => void;
export type CompactionInfo = { reason: "manual" | "threshold" | "overflow"; tokensBefore: number };

// Codex V2 defaults to four total threads: root plus three shared child slots.
const DEFAULT_MAX_CONCURRENT = 4;

type SessionCtx = {
    sessionManager?:
        | {
              getSessionId?: () => string;
              buildContextEntries?: () =>
                  | ReturnType<ExtensionContext["sessionManager"]["buildContextEntries"]>
                  | undefined;
          }
        | undefined;
};
function sessionIdOf(ctx: SessionCtx): string {
    return ctx.sessionManager?.getSessionId?.() ?? "root";
}
function contextEntriesOf(ctx: SessionCtx) {
    return ctx.sessionManager?.buildContextEntries?.() ?? [];
}
export const MAX_RETAINED_TOOL_CALLS = 200;

interface SpawnArgs {
    pi: ExtensionAPI;
    parent: ParentSnapshot;
    parentEntries?:
        | ReturnType<ExtensionContext["sessionManager"]["buildContextEntries"]>
        | undefined;
    type: SubagentType;
    prompt: string;
    options: SpawnOptions;
}

interface QueuedTurn {
    id: string;
    generation: number;
    start: () => void;
}

interface TurnHooks {
    onToolActivity: (activity: ToolActivity) => void;
    onTurnEnd: (turnCount: number) => void;
    onTextDelta: (delta: string, fullText: string) => void;
    onAssistantUsage: (usage: AssistantUsage) => void;
    onCompaction: (info: CompactionInfo) => void;
    onAssistantFailure: (failure: AgentRecord["failureHistory"][number]) => void;
}

export type { SpawnOptions } from "../state/types.ts";

export class AgentManager {
    getAllowedModels?: (() => Model<Api>[]) | undefined;
    taskDelivery?: TaskDelivery | undefined;
    private agents = new Map<string, AgentRecord>();
    readonly taskPaths = new TaskPaths(() => this.listAgents());
    readonly tree = new AgentTree(this.agents, (id) => this.isClosing(id));
    private maxConcurrent: number;
    /** Queue of agents waiting to start. */
    private queue: QueuedTurn[] = [];
    private executing = new Set<AgentRecord>();
    private executionSubscriptions = new Map<AgentRecord, () => void>();
    private closer: AgentCloser;
    private completedGeneration = new WeakMap<AgentRecord, number>();
    private settledGeneration = new WeakMap<AgentRecord, number>();
    private interruptions: AgentInterrupter;
    private options = new WeakMap<AgentRecord, SpawnOptions>();
    private turnCounts = new WeakMap<AgentRecord, number>();
    private delivery = new AgentDelivery(
        this,
        (record) =>
            (this.settledGeneration.get(record) ?? 0) >= record.generation &&
            this.options.has(record),
    );
    private pendingAgents = new Set<Promise<string>>();
    onRuntimeLoaded?: ((record: AgentRecord) => void) | undefined;
    readonly runtimes = new AgentRuntimes({
        records: () => this.listAgents(),
        limit: () => this.maxConcurrent,
        getRecord: (id) => this.agents.get(id),
        isClosing: (id) => this.isClosing(id),
        isSettled: (record) =>
            !this.executing.has(record) &&
            (record.status === "idle" ||
                (this.settledGeneration.get(record) ?? 0) >= record.generation),
        retain: (record) => this.closer.retain(record),
        invalidate: (record) => {
            this.stopObservingExecution(record);
            this.onAgentInvalidated?.(record);
        },
    });
    private reopener: AgentReopener;
    private closing = false;
    private shutdownPromise?: Promise<void> | undefined;
    private cleanupInterval: ReturnType<typeof setInterval>;
    private childTools?: (
        callerId: string,
        depth: number,
    ) => import("@earendil-works/pi-coding-agent").ToolDefinition[];
    private maxDepth?: number | undefined;

    constructor(
        private onComplete?: OnAgentComplete | undefined,
        maxConcurrent = DEFAULT_MAX_CONCURRENT,
        private onStart?: OnAgentStart | undefined,
        private onCompact?: OnAgentCompact | undefined,
        private onAgentInvalidated?: (record: AgentRecord) => void,
        private registerCollaboration?: (record: AgentRecord) => RegisterCollaboration,
    ) {
        this.maxConcurrent = maxConcurrent;
        this.cleanupInterval = setInterval(() => this.cleanup(), 60_000);
        this.cleanupInterval.unref();
        this.interruptions = new AgentInterrupter({
            isSettled: (record, generation) =>
                (this.settledGeneration.get(record) ?? 0) >= generation,
            onFailure: (record, error) => {
                this.recordFailure(record, {
                    timestamp: Date.now(),
                    phase: "manager",
                    message: error instanceof Error ? error.message : String(error),
                    ...(error instanceof Error ? { name: error.name } : {}),
                    manager_signal_aborted: record.abortController?.signal.aborted ?? false,
                });
            },
        });
        this.closer = new AgentCloser(this.agents, {
            invalidate: (record) => {
                this.onAgentInvalidated?.(record);
                void this.reopener.cancelChildren(getAgentSessionId(record));
            },
            abort: (id) => void this.abort(id),
            teardown: async (record) => {
                await this.reopener.cancelChildren(getAgentSessionId(record));
                await this.runtimes.pending(record.id);
                if (record.session) await this.runtimes.teardown(record.session);
            },
            releaseExecution: (record) => this.stopObservingExecution(record),
        });
        this.reopener = new AgentReopener(this.agents, this.closer, {
            assertOwnerAvailable: (parentId, rootId) =>
                this.tree.assertOwnerAvailable(parentId, rootId),
            admitRuntime: (signal) => this.runtimes.admit(signal),
            invalidate: (record) => this.onAgentInvalidated?.(record),
            commit: (record) => {
                if (record.session) this.observeExecution(record, record.session);
                this.options.set(record, {
                    ...this.options.get(record),
                    description: record.description,
                    model: record.session?.model,
                    thinkingLevel: record.invocation.thinking,
                    allowedTools: record.allowedTools,
                });
                this.runtimes.touch(record.id);
                try {
                    this.onRuntimeLoaded?.(record);
                } catch {
                    /* Display cannot revoke a loaded runtime. */
                }
            },
            registerCollaboration,
        });
    }

    private notifyComplete(record: AgentRecord, generation = record.generation): void {
        if ((this.completedGeneration.get(record) ?? 0) >= generation) return;
        this.completedGeneration.set(record, generation);
        try {
            this.onComplete?.(record, generation);
        } catch {
            /* completion side effects must not change agent state */
        }
    }

    private notifyStart(record: AgentRecord): void {
        try {
            this.onStart?.(record);
        } catch {
            /* UI start side effects must not change turn accounting */
        }
    }

    private clearSessionQueue(session?: AgentSession): void {
        (session as Partial<AgentSession> | undefined)?.clearQueue?.();
    }

    /** Count active work, including startup before native agent_start settles. */
    private activeExecutionCount(): number {
        const active = new Set<AgentRecord>(this.executing);
        for (const record of this.agents.values()) {
            if (record.status === "running") active.add(record);
        }
        return active.size;
    }

    /** Advisory admission, separate from native task start, as in Codex V2. */
    assertExecutionAvailable(): void {
        if (this.closing) throw new Error("AgentManager is shutting down.");
        if (this.activeExecutionCount() >= this.maxConcurrent)
            throw new Error(
                "No concurrency slot is available. Wait for running work to finish or interrupt a task.",
            );
    }

    private observeExecution(record: AgentRecord, session: AgentSession): void {
        this.stopObservingExecution(record);
        if (typeof session.subscribe !== "function") return;
        this.executionSubscriptions.set(
            record,
            session.subscribe((event) => {
                if (record.session !== session) return;
                if (event.type === "agent_start") this.executing.add(record);
                if (event.type === "agent_settled") {
                    this.executing.delete(record);
                    this.drainQueue();
                }
            }),
        );
    }

    private stopObservingExecution(record: AgentRecord): void {
        this.executionSubscriptions.get(record)?.();
        this.executionSubscriptions.delete(record);
        if (this.executing.delete(record)) this.drainQueue();
    }

    private recordFailure(
        record: AgentRecord,
        failure: AgentRecord["failureHistory"][number],
    ): void {
        record.failureHistory.push(failure);
    }

    setMaxDepth(n: number | undefined): void {
        this.maxDepth = n;
        this.tree.setMaxDepth(n);
    }

    getMaxDepth(): number | undefined {
        return this.maxDepth ?? this.tree.getMaxDepth();
    }

    canSpawnFrom(depth: number): boolean {
        const max = this.getMaxDepth();
        return max === undefined || depth < max;
    }

    setChildTools(
        factory: (
            callerId: string,
            depth: number,
        ) => import("@earendil-works/pi-coding-agent").ToolDefinition[],
    ): void {
        this.childTools = factory;
    }

    setMaxConcurrent(n = DEFAULT_MAX_CONCURRENT) {
        this.maxConcurrent = Math.max(1, n);
        this.drainQueue();
    }

    getMaxConcurrent(): number {
        return this.maxConcurrent;
    }

    /** Spawn immediately, rejecting at capacity unless explicitly queued. */
    spawn(
        pi: ExtensionAPI,
        ctx: SubagentContext,
        requestedType: string,
        prompt: string,
        options: SpawnOptions,
        capacityChecked = false,
    ): string {
        if (this.closing) throw new Error("AgentManager is shutting down.");
        const model = options.model ?? ctx.model;
        assertSubagentModel(model, this.getAllowedModels?.() ?? allowedSubagentModels(ctx));
        const parentRecord = [...this.agents.values()].find(
            (candidate) => getAgentSessionId(candidate) === sessionIdOf(ctx),
        );
        const maxDepth = this.getMaxDepth();
        const proposedDepth =
            options.parent?.depth !== undefined
                ? options.parent.depth + 1
                : parentRecord
                  ? parentRecord.depth + 1
                  : 1;
        if (maxDepth !== undefined && proposedDepth > maxDepth) {
            throw new Error(`Subagent depth limit reached (maxDepth ${maxDepth}).`);
        }
        if (maxDepth === undefined) this.tree.assertCanDelegate(sessionIdOf(ctx));
        const resolved = resolveAgent(requestedType);
        if (!requestedType.trim()) throw new Error(`Unknown agent type '${requestedType}'.`);
        const { type } = resolved;
        // Validate cwd before queuing, not minutes later at drain.
        assertValidSpawnCwd(options.cwd);
        if (options.queueIfBusy === false && !capacityChecked) this.assertExecutionAvailable();

        const taskName =
            options.taskName === undefined
                ? undefined
                : this.taskPaths.available(sessionIdOf(ctx), options.taskName);
        const id = randomUUID().slice(0, 17);
        const parent = snapshotParent(ctx);
        const parentEntries = options.forkContext
            ? structuredClone(contextEntriesOf(ctx))
            : undefined;
        const abortController = new AbortController();
        const depth = proposedDepth;
        const record: AgentRecord = {
            id,
            taskName,
            allowedTools: options.allowedTools && [...options.allowedTools],
            incarnation: randomUUID(),
            generation: 1,
            type,
            parentSessionId: parent.sessionId,
            rootSessionId: this.tree.rootSessionId(parent.sessionId),
            prompt,
            description: options.description,
            status: "queued",
            toolUses: 0,
            toolCalls: [],
            omittedToolCalls: 0,
            startedAt: Date.now(),
            abortController,
            lifetimeUsage: { input: 0, output: 0, cacheWrite: 0 },
            compactionCount: 0,
            depth,
            ...(options.parent?.id !== undefined
                ? { parentId: options.parent.id }
                : parentRecord
                  ? { parentId: parentRecord.id }
                  : {}),
            invocation: {
                ...options.invocation,
                modelName: model ? `${model.provider}/${model.id}` : undefined,
                thinking: options.thinkingLevel ?? options.invocation?.thinking,
            },
            failureHistory: [],
        };
        this.agents.set(id, record);
        this.options.set(record, options);
        this.turnCounts.set(record, 0);

        const args: SpawnArgs = { pi, parent, parentEntries, type, prompt, options };

        const start = () => this.startAgent(id, record, args);
        if (!capacityChecked && this.activeExecutionCount() >= this.maxConcurrent) {
            // Explicit internal queuing waits for native execution to settle, not runtime close.
            this.queue.push({ id, generation: record.generation, start });
        } else {
            // startAgent can throw — clean up the record so callers don't see an
            // orphan in `listAgents()`.
            try {
                start();
            } catch (err) {
                this.recordFailure(record, {
                    timestamp: Date.now(),
                    phase: "manager",
                    message: err instanceof Error ? err.message : String(err),
                    ...(err instanceof Error ? { name: err.name } : {}),
                    manager_signal_aborted: abortController.signal.aborted,
                });
                this.stopObservingExecution(record);
                this.agents.delete(id);
                throw err;
            }
        }

        pi.events?.emit("subagents:created", {
            id,
            generation: record.generation,
            type,
            description: record.description,
        });
        return id;
    }

    private createTurnHooks(
        record: AgentRecord,
        options: SpawnOptions,
        generation: number,
        turnCountMode: "absolute" | "increment",
    ): TurnHooks {
        const current = () => record.generation === generation;
        return {
            onToolActivity: (activity) => {
                if (!current()) return;
                if (activity.type === "end") record.toolUses++;
                if (activity.type === "call") {
                    if (record.toolCalls.length >= MAX_RETAINED_TOOL_CALLS) {
                        record.toolCalls.shift();
                        record.omittedToolCalls++;
                    }
                    record.toolCalls.push(
                        summarizeToolArg(
                            formatToolCall(activity.toolName, activity.arguments ?? {}),
                        ),
                    );
                }
                options.onToolActivity?.(activity);
            },
            onTurnEnd: (reportedCount) => {
                if (!current()) return;
                const turnCount =
                    turnCountMode === "absolute"
                        ? reportedCount
                        : (this.turnCounts.get(record) ?? 0) + 1;
                this.turnCounts.set(record, turnCount);
                options.onTurnEnd?.(turnCount);
            },
            onTextDelta: (delta, fullText) => {
                if (current()) options.onTextDelta?.(delta, fullText);
            },
            onAssistantUsage: (usage) => {
                if (!current()) return;
                recordAssistantUsage(record, usage, options.model);
                options.onAssistantUsage?.(usage);
            },
            onCompaction: (info) => {
                if (!current()) return;
                record.compactionCount++;
                this.onCompact?.(record, info);
                options.onCompaction?.(info);
            },
            onAssistantFailure: (failure) => {
                if (current()) this.recordFailure(record, failure);
            },
        };
    }

    private cleanupTurnArtifacts(record: AgentRecord): void {
        if (record.outputCleanup) {
            try {
                record.outputCleanup();
            } catch {
                /* ignore output flush errors */
            }
            record.outputCleanup = undefined;
        }
        if (record.worktree && !record.worktreeResult) {
            try {
                const result = cleanupWorktree(
                    record.worktreeBaseCwd ?? process.cwd(),
                    record.worktree,
                    record.description,
                );
                record.worktreeResult = result;
                if (result.hasChanges && result.branch) {
                    record.result =
                        (record.result ?? "") +
                        `\n\n---\nChanges saved to branch \`${result.branch}\`. Merge with: \`git merge ${result.branch}\``;
                }
            } catch {
                /* ignore worktree cleanup errors */
            }
        }
    }

    private finishGeneration(
        record: AgentRecord,
        generation: number,
        responseText: string,
        session: AgentSession,
    ): void {
        if (record.status !== "stopped") {
            if (responseText.trim()) {
                record.status = "completed";
                record.result = responseText;
            } else {
                record.status = "error";
                record.error = MISSING_FINAL_RESPONSE_ERROR;
                record.result = undefined;
            }
        } else if (responseText.trim()) {
            record.result = responseText;
        }
        record.session = session;
        getAgentSessionId(record);
        record.completedAt ??= Date.now();
        this.cleanupTurnArtifacts(record);
        this.settleGeneration(record, generation);
    }

    private failGeneration(
        record: AgentRecord,
        generation: number,
        abortController: AbortController,
        error: unknown,
    ): void {
        const message = error instanceof Error ? error.message : String(error);
        if (record.status !== "stopped") {
            record.status = "error";
            record.error = message;
        } else if (record.abort?.source !== "interrupt") {
            record.error = message;
        }
        this.recordFailure(record, {
            timestamp: Date.now(),
            phase: "manager",
            message,
            ...(error instanceof Error ? { name: error.name } : {}),
            manager_signal_aborted: abortController.signal.aborted,
        });
        record.completedAt ??= Date.now();
        this.cleanupTurnArtifacts(record);
        this.settleGeneration(record, generation);
    }

    private settleGeneration(record: AgentRecord, generation: number): void {
        this.settledGeneration.set(record, generation);
        this.runtimes.touch(record.id);
        this.notifyComplete(record, generation);
        this.drainQueue();
    }

    private manageGeneration(
        record: AgentRecord,
        generation: number,
        abortController: AbortController,
        started: Promise<{ responseText: string; session: AgentSession }>,
        resumeHooks: TurnHooks,
    ): void {
        const promise = started
            .then(async ({ responseText, session }) => {
                if (record.generation !== generation) return responseText;
                if (record.pendingCancelSteer && record.status !== "stopped") {
                    const message = record.pendingCancelSteer;
                    record.pendingCancelSteer = undefined;
                    responseText = await resumeAgent(session, message, {
                        signal: abortController.signal,
                        ...resumeHooks,
                    });
                }
                // Pi may have settled just before input arrived, while manager status is still running.
                // Keep ownership here rather than letting sendCustomMessage launch an untracked turn.
                while (
                    record.generation === generation &&
                    record.status === "running" &&
                    !this.isClosing(record.id) &&
                    this.delivery.hasPending(record)
                ) {
                    responseText = await resumeAgent(
                        session,
                        "Continue with the queued follow-up task.",
                        {
                            taskContinuation: true,
                            signal: abortController.signal,
                            ...resumeHooks,
                        },
                    );
                }
                if (record.generation === generation)
                    this.finishGeneration(record, generation, responseText, session);
                return responseText;
            })
            .catch(async (error) => {
                if (
                    record.generation === generation &&
                    record.pendingCancelSteer &&
                    record.session &&
                    !this.closing
                ) {
                    const message = record.pendingCancelSteer;
                    record.pendingCancelSteer = undefined;
                    try {
                        const responseText = await resumeAgent(record.session, message, {
                            signal: abortController.signal,
                            ...resumeHooks,
                        });
                        this.finishGeneration(record, generation, responseText, record.session);
                        return responseText;
                    } catch (resumeError) {
                        this.failGeneration(record, generation, abortController, resumeError);
                        return "";
                    }
                }
                if (record.generation === generation)
                    this.failGeneration(record, generation, abortController, error);
                return "";
            });

        record.promise = promise;
        this.pendingAgents.add(promise);
        void promise.then(
            () => this.pendingAgents.delete(promise),
            () => this.pendingAgents.delete(promise),
        );
    }

    /** Actually start an agent (called immediately or from queue drain). */
    private startAgent(
        id: string,
        record: AgentRecord,
        { pi, parent, parentEntries, type, prompt, options }: SpawnArgs,
    ) {
        const generation = record.generation;
        // Queued spawns revalidate cwd: the directory may have disappeared.
        assertValidSpawnCwd(options.cwd);
        if (options.isolation === "worktree" && !record.worktree) {
            const wt = createWorktree(parent.cwd, id);
            if (!wt) {
                throw new Error(
                    'Cannot run with isolation: "worktree" — not a git repo, no commits yet, or `git worktree add` failed. ' +
                        "Initialize git and commit at least once, or omit `isolation`.",
                );
            }
            record.worktree = wt;
            record.worktreeBaseCwd = parent.cwd;
        }
        const customCwd = options.cwd ?? record.worktree?.path; // null (RPC "unset") → undefined

        record.status = "running";
        record.startedAt = Date.now();

        const abortController = record.abortController;
        if (!abortController) throw new Error(`Agent ${id} has no abort controller`);
        if (options.signal) {
            const parentSignal = options.signal;
            const onParentAbort = () => void this.abort(id);
            if (parentSignal.aborted) onParentAbort();
            else parentSignal.addEventListener("abort", onParentAbort, { once: true });
        }
        const initialHooks = this.createTurnHooks(record, options, generation, "absolute");
        const resumeHooks = this.createTurnHooks(record, options, generation, "increment");
        const started = runAgent(parent, type, prompt, {
            pi,
            registerCollaboration: this.registerCollaboration?.(record),
            agentId: id,
            agentSessionId: record.incarnation,
            model: options.model,
            isolated: options.isolated,
            inheritContext: options.inheritContext,
            parentContext: options.parentContext,
            thinkingLevel: options.thinkingLevel,
            parentEntries,
            allowedTools: options.allowedTools,
            ...(this.childTools && this.canSpawnFrom(record.depth)
                ? { customTools: this.childTools(id, record.depth) }
                : {}),
            cwd: customCwd,
            configCwd: customCwd !== undefined ? parent.cwd : undefined,
            signal: abortController.signal,
            ...initialHooks,
            onSessionCreated: (session) => {
                record.session = session;
                const { model, thinkingLevel } = session;
                if (model) record.invocation.modelName = `${model.provider}/${model.id}`;
                record.invocation.thinking = thinkingLevel;
                this.observeExecution(record, session);
                getAgentSessionId(record);
                if (abortController.signal.aborted) {
                    void this.runtimes.teardown(session);
                    return;
                }
                // Flush any steers that arrived before the session was ready
                if (record.pendingSteers?.length) {
                    for (const msg of record.pendingSteers) {
                        session.steer(msg).catch(() => {});
                    }
                    record.pendingSteers = undefined;
                }
                options.onSessionCreated?.(session);
            },
        });
        this.manageGeneration(record, generation, abortController, started, resumeHooks);
        this.notifyStart(record);
    }

    /** Start queued agents up to the concurrency limit. */
    private drainQueue() {
        if (this.closing) return;
        while (this.queue.length > 0 && this.activeExecutionCount() < this.maxConcurrent) {
            const next = this.queue.shift();
            if (!next) break;
            const record = this.agents.get(next.id);
            if (
                !record ||
                this.closer.isClosing(next.id) ||
                record.status !== "queued" ||
                record.generation !== next.generation
            )
                continue;
            try {
                next.start();
            } catch (err) {
                // Surface late failures on the record so the user/agent can see them
                // via collaboration status, then keep draining.
                record.status = "error";
                record.error = err instanceof Error ? err.message : String(err);
                record.completedAt = Date.now();
                this.settledGeneration.set(record, record.generation);
                this.recordFailure(record, {
                    timestamp: Date.now(),
                    phase: "manager",
                    message: record.error,
                    ...(err instanceof Error ? { name: err.name } : {}),
                    manager_signal_aborted: record.abortController?.signal.aborted ?? false,
                });
                this.notifyComplete(record);
                this.stopObservingExecution(record);
            }
        }
    }

    /** Queue user input at Pi's next tool-batch boundary, buffering until initialization. */
    steer(id: string, message: string): boolean {
        const record = this.agents.get(id);
        if (
            !record ||
            this.closer.isClosing(id) ||
            (record.status !== "running" && record.status !== "queued" && record.status !== "idle")
        )
            return false;
        if (record.status === "idle") return this.startTurn(id, message);
        if (record.session && record.status === "running") {
            record.session.steer(message).catch(() => {});
        } else {
            if (!record.pendingSteers) record.pendingSteers = [];
            record.pendingSteers.push(message);
        }
        return true;
    }

    /** Submit ordinary input through the manager's close-aware lifecycle gate. */
    async sendInput(id: string, message: string, signal?: AbortSignal): Promise<boolean> {
        signal?.throwIfAborted();
        const record = this.agents.get(id);
        if (!record || this.closer.isClosing(id)) return false;
        // A settled open conversation can accept another turn after success, error, or interruption.
        if (record.status !== "running" && record.status !== "queued")
            return this.startTurn(id, message);
        if (record.session && record.status === "running") {
            await steerAgent(record.session, message);
            return true;
        }
        return this.steer(id, message);
    }

    /** Deliver retained-task mail or work without exposing reload/acceptance ordering. */
    deliverTask(
        pi: ExtensionAPI,
        ctx: SubagentContext,
        id: string,
        details: SubagentMessageDetails,
        signal?: AbortSignal | undefined,
    ): Promise<boolean> {
        if (!this.taskDelivery) throw new Error("Task delivery is unavailable");
        return this.delivery.deliver(pi, ctx, id, details, this.taskDelivery, signal);
    }

    /** Start another turn on a retained, settled session. */
    startTurn(
        id: string,
        prompt: string,
        taskContinuation = false,
        capacityChecked = false,
    ): boolean {
        if (this.closing) return false;
        const record = this.agents.get(id);
        if (
            !record?.session ||
            this.closer.isClosing(id) ||
            this.isRuntimeDisposing(id) ||
            record.status === "running" ||
            record.status === "queued" ||
            (record.status !== "idle" &&
                (this.settledGeneration.get(record) ?? 0) < record.generation)
        ) {
            return false;
        }

        const options = this.options.get(record);
        if (!options) return false;
        assertAgentModel(record, this.getAllowedModels?.());
        if (!capacityChecked) this.assertExecutionAvailable();
        this.runtimes.touch(id);
        const session = record.session;

        if (record.status !== "idle") record.generation++;
        const generation = record.generation;
        record.prompt = prompt;
        record.status = "queued";
        record.result = undefined;
        record.error = undefined;
        record.abort = undefined;
        record.pendingSteers = undefined;
        record.completedAt = undefined;
        record.startedAt = Date.now();
        const abortController = new AbortController();
        record.abortController = abortController;
        const start = () =>
            this.startRetainedTurn(
                record,
                session,
                prompt,
                options,
                abortController,
                generation,
                taskContinuation,
            );
        start();
        return true;
    }

    private startRetainedTurn(
        record: AgentRecord,
        session: AgentSession,
        prompt: string,
        options: SpawnOptions,
        abortController: AbortController,
        generation: number,
        taskContinuation: boolean,
    ): void {
        if (record.generation !== generation || record.status !== "queued") return;
        record.status = "running";
        record.startedAt = Date.now();
        try {
            const hooks = this.createTurnHooks(record, options, generation, "increment");
            if (!record.taskName) this.clearSessionQueue(session);
            if (record.pendingSteers?.length) {
                for (const message of record.pendingSteers) session.steer(message).catch(() => {});
                record.pendingSteers = undefined;
            }
            const started = resumeAgent(session, prompt, {
                taskContinuation,
                signal: abortController.signal,
                ...hooks,
            }).then((responseText) => ({ responseText, session }));
            this.manageGeneration(record, generation, abortController, started, hooks);
            this.notifyStart(record);
        } catch (error) {
            this.failGeneration(record, generation, abortController, error);
        }
    }

    /** Abort the active turn after session creation without disposing the retained session. */
    async interruptTurn(id: string): Promise<boolean> {
        const record = this.agents.get(id);
        if (
            !record?.session ||
            this.closer.isClosing(id) ||
            record.status !== "running" ||
            !record.promise
        )
            return false;

        const session = record.session;
        const promise = record.promise;
        const interrupted = await this.interruptions.interrupt(record, session);
        if (!interrupted) return false;
        await promise;
        return true;
    }

    /** Compatibility: cancel current turn and resume with a replacement message. */
    cancelAndSteer(id: string, message: string): boolean {
        const record = this.agents.get(id);
        if (!record?.session || record.status !== "running") return false;
        record.pendingCancelSteer = message;
        void record.session.abort();
        return true;
    }

    isClosing(id: string): boolean {
        return this.closer.isClosing(id) || this.closing;
    }

    getRecord(id: string): AgentRecord | undefined {
        return this.agents.get(id);
    }

    listAgents(): AgentRecord[] {
        return [...this.agents.values()].sort((a, b) => b.startedAt - a.startedAt);
    }

    private cleanup(): void {
        const cutoff = Date.now() - 10 * 60_000;
        for (const record of [...this.agents.values()]) {
            if (
                record.status === "running" ||
                record.status === "queued" ||
                record.status === "idle"
            )
                continue;
            if ((record.completedAt ?? 0) >= cutoff) continue;
            void this.close(record.id).catch(() => undefined);
        }
    }

    /** Remove settled records immediately, disposing any loaded session. */
    clearCompleted(): void {
        for (const record of [...this.agents.values()]) {
            if (
                record.status === "running" ||
                record.status === "queued" ||
                record.status === "idle"
            )
                continue;
            record.session?.dispose();
            record.session = undefined;
            this.stopObservingExecution(record);
            this.agents.delete(record.id);
        }
    }

    getClosedRecord(id: string): ClosedAgentRecord | undefined {
        return this.closer.get(id);
    }

    reopen(pi: ExtensionAPI, ctx: SubagentContext, id: string, options?: ReopenOptions) {
        this.tree.assertCanDelegate(sessionIdOf(ctx));
        const reopenCtx = {
            ...ctx,
            getAllowedModels: this.getAllowedModels ?? ctx.getAllowedModels,
        };
        return this.reopener.open(pi, reopenCtx, id, {
            ...options,
            rootSessionId: this.tree.rootSessionId(reopenCtx.sessionManager.getSessionId()),
        });
    }

    async reload(pi: ExtensionAPI, ctx: SubagentContext, id: string, signal?: AbortSignal) {
        const reloadCtx = captureSubagentContext(
            pi,
            ctx,
            false,
            ctx.allowedTools ?? pi.getActiveTools(),
        );
        reloadCtx.getAllowedModels = this.getAllowedModels ?? reloadCtx.getAllowedModels;
        const record = this.agents.get(id);
        if (record) assertAgentModel(record, this.getAllowedModels?.());
        await this.runtimes.pending(id);
        signal?.throwIfAborted();
        if (this.isClosing(id)) throw new Error("Subagent owner is closed");
        return this.reopener.open(pi, reloadCtx, id, {
            ...(signal !== undefined ? { signal } : {}),
            rootSessionId: this.tree.rootSessionId(reloadCtx.sessionManager.getSessionId()),
        });
    }

    isRuntimeReopening(id: string): boolean {
        return !!this.reopener.pending(id);
    }

    isRuntimeDisposing(id: string): boolean {
        return this.runtimes.isDisposing(id);
    }

    disposeRuntime(id: string): Promise<void> {
        return this.runtimes.dispose(id);
    }

    /** Close a retained agent and every descendant represented by this manager. */
    close(id: string) {
        const pending = this.reopener.pending(id);
        if (pending && this.agents.get(id)?.taskName) this.reopener.cancel(id);
        if (pending) return pending.catch(() => undefined).then(() => this.closer.close(id));
        return this.closer.close(id);
    }

    abort(id: string): boolean {
        const record = this.agents.get(id);
        if (!record) return false;

        // Remove from queue if queued
        if (record.status === "queued" || record.status === "idle") {
            this.queue = this.queue.filter((q) => q.id !== id);
            record.pendingSteers = undefined;
            record.status = "stopped";
            record.completedAt = Date.now();
            this.settledGeneration.set(record, record.generation);
            record.abort = { timestamp: Date.now(), source: "stop", reason: "stop" };
            this.notifyComplete(record);
            return true;
        }

        if (record.status !== "running") return false;
        record.status = "stopped";
        record.error = "aborted";
        record.completedAt = Date.now();
        record.abort = { timestamp: Date.now(), source: "stop", reason: "stop" };
        try {
            this.clearSessionQueue(record.session);
        } finally {
            record.abortController?.abort(record.abort.reason);
        }
        return true;
    }

    /** Whether any agents are still running or queued. */
    hasRunning(): boolean {
        return [...this.agents.values()].some(
            (r) => r.status === "running" || r.status === "queued",
        );
    }

    /** Abort all running and queued agents immediately. */
    abortAll(): number {
        let count = 0;
        // Clear queued agents first
        for (const queued of this.queue) {
            const record = this.agents.get(queued.id);
            if (record) {
                record.pendingSteers = undefined;
                record.status = "stopped";
                record.completedAt = Date.now();
                this.settledGeneration.set(record, record.generation);
                record.abort = { timestamp: Date.now(), source: "shutdown", reason: "shutdown" };
                count++;
            }
        }
        this.queue = [];
        // Abort running agents
        for (const record of this.agents.values()) {
            if (record.status === "running") {
                record.pendingSteers = undefined;
                record.abort = { timestamp: Date.now(), source: "shutdown", reason: "shutdown" };
                this.clearSessionQueue(record.session);
                record.abortController?.abort(record.abort.reason);
                record.status = "stopped";
                record.completedAt = Date.now();
                count++;
            }
        }
        return count;
    }

    /** Wait for every started agent to settle, including agents cancelled during shutdown. */
    async waitForAll(): Promise<void> {
        // Loop because an available slot can start queued work that also needs awaiting.
        for (;;) {
            this.drainQueue();
            if (this.pendingAgents.size === 0) break;
            await Promise.allSettled(this.pendingAgents);
        }
    }

    shutdown(): Promise<void> {
        if (this.shutdownPromise) return this.shutdownPromise;
        clearInterval(this.cleanupInterval);
        this.closing = true;
        void this.reopener.shutdown();
        this.shutdownPromise = Promise.resolve().then(() => this.finishShutdown());
        return this.shutdownPromise;
    }

    private async finishShutdown(): Promise<void> {
        this.abortAll();
        await this.reopener.shutdown();
        await this.waitForAll();
        await this.runtimes.waitForAll();
        for (const record of this.agents.values()) {
            if (record.session) void this.runtimes.teardown(record.session);
            this.stopObservingExecution(record);
        }
        await this.runtimes.waitForAll();
        this.agents.clear();
        this.closer.clear();
    }

    dispose(): Promise<void> {
        clearInterval(this.cleanupInterval);
        try {
            pruneWorktrees(process.cwd());
        } catch {
            /* ignore worktree prune errors */
        }
        return this.shutdown();
    }
}
