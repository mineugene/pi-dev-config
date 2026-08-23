/**
 * agent-runner.ts — Core execution engine: creates sessions, runs agents, collects results.
 */

import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import type {
    ExtensionContext,
    LoadExtensionsResult,
    ModelRegistry,
    ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import {
    type AgentSession,
    type AgentSessionEvent,
    createAgentSession,
    DefaultResourceLoader,
    type ExtensionAPI,
    getAgentDir,
    SessionManager,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { withSubagentTier } from "../../../shared/infra/process-tier.ts";
import {
    BUILTIN_TOOL_NAMES,
    getAgentConfig,
    getConfig,
    getToolNamesForType,
} from "../config/agent-types.ts";
import { DEFAULT_AGENTS } from "../config/default-agents.ts";
import type { ParentSnapshot } from "../context/parent-snapshot.ts";
import type { RegisterCollaboration } from "../context/subagent-context.ts";
import { runAsSubagent } from "../context/subagent-context.ts";
import {
    assertAgentNotCancelled,
    bindAgentSessionExtensions,
} from "../lifecycle/agent-session-shutdown.ts";
import { SUBAGENT_METADATA_ENTRY, type SubagentMetadata } from "../state/metadata.ts";
import type { AgentFailure } from "../state/types.ts";
import { isThinkingLevel, type SubagentType, type ThinkingLevel } from "../state/types.ts";
import type { AssistantUsage } from "../state/usage.ts";
import { SUBAGENT_TOOL_NAMES } from "../tools/tool-names.ts";
import { buildParentContext, extractText } from "./context.ts";
import { detectEnv } from "./env.ts";
import { extensionCanonicalName, parseExtensionsSpec } from "./extension-spec.ts";
import { buildAgentPrompt } from "./prompts.ts";

/** Names of tools registered by this extension that subagents must NOT inherit. */
const EXCLUDED_TOOL_NAMES: string[] = Object.values(SUBAGENT_TOOL_NAMES);

/**
 * Try to find the right model for an agent type.
 * Priority: explicit option > config.model > parent model.
 */
function resolveDefaultModel(
    parentModel: Model<Api> | undefined,
    registry: Pick<ModelRegistry, "find" | "getAvailable">,
    configModel?: string | undefined,
): Model<Api> | undefined {
    if (configModel) {
        const slashIdx = configModel.indexOf("/");
        if (slashIdx !== -1) {
            const provider = configModel.slice(0, slashIdx);
            const modelId = configModel.slice(slashIdx + 1);

            // Build a set of available model keys for fast lookup
            const availableKeys = new Set(
                registry.getAvailable().map((m) => `${m.provider}/${m.id}`),
            );
            const isAvailable = (p: string, id: string) => availableKeys.has(`${p}/${id}`);

            const found = registry.find(provider, modelId);
            if (found && isAvailable(provider, modelId)) return found;
        }
    }

    return parentModel;
}

/** Info about a tool event in the subagent. */
export interface ToolActivity {
    type: "start" | "end" | "call";
    toolName: string;
    arguments?: Record<string, unknown>;
}

export interface RunOptions {
    /** ExtensionAPI instance — used for pi.exec() instead of execSync. */
    pi: ExtensionAPI;
    /** Manager-assigned id; suffixes session name to disambiguate parallel spawns (e.g. `Explore#a1b2c3d4`). */
    agentId?: string | undefined;
    /** Identity of this live conversation, distinct from the retained agent id. */
    agentSessionId?: string | undefined;
    model?: Model<Api> | undefined;
    signal?: AbortSignal | undefined;
    isolated?: boolean | undefined;
    inheritContext?: boolean | undefined;
    parentContext?: string | undefined;
    /** Parent conversation entries imported for a forked child. */
    parentEntries?:
        | ReturnType<ExtensionContext["sessionManager"]["buildContextEntries"]>
        | undefined;
    /** Retained conversation restored on reopen. */
    conversation?:
        | {
              sessionId: string;
              cwd: string;
              entries: import("@earendil-works/pi-coding-agent").FileEntry[];
          }
        | undefined;
    /** Tool ceiling inherited from the caller. */
    allowedTools?: string[] | undefined;
    thinkingLevel?: ThinkingLevel | undefined;
    /** Override working directory (e.g. for worktree isolation). */
    cwd?: string | undefined;
    /** Directory used to discover project config; defaults to cwd. */
    configCwd?: string | undefined;
    /** Extra tools registered on the child session; their names are added to its allowlist. */
    customTools?: ToolDefinition[] | undefined;
    /** Register child collaboration tools on the child extension. */
    registerCollaboration?: RegisterCollaboration | undefined;
    /** Called on tool start/end with activity info (for streaming progress to UI). */
    onToolActivity?: ((activity: ToolActivity) => void) | undefined;
    /** Called on streaming text deltas from the assistant response. */
    onTextDelta?: ((delta: string, fullText: string) => void) | undefined;
    onSessionCreated?: ((session: AgentSession) => void) | undefined;
    /** Called at the end of each agentic turn with the cumulative count. */
    onTurnEnd?: ((turnCount: number) => void) | undefined;
    /**
     * Called once per assistant message_end with that message's usage delta.
     * Lets callers maintain a lifetime accumulator that survives compaction
     * (which replaces session.state.messages and resets stats-derived sums).
     */
    onAssistantUsage?: ((usage: AssistantUsage) => void) | undefined;
    /**
     * Called when the session successfully compacts. `tokensBefore` is upstream's
     * pre-compaction context size estimate. Aborted compactions don't fire.
     */
    onCompaction?:
        | ((info: { reason: "manual" | "threshold" | "overflow"; tokensBefore: number }) => void)
        | undefined;
    /** Called for every failed assistant response, not only the terminal one. */
    onAssistantFailure?: ((failure: AgentFailure) => void) | undefined;
}

export interface RunResult {
    responseText: string;
    session: AgentSession;
}

function getAssistantUsage(message: AssistantMessage): AssistantUsage {
    const { usage } = message;
    return {
        input: usage.input,
        output: usage.output,
        cacheRead: usage.cacheRead,
        cacheWrite: usage.cacheWrite,
        cost: usage.cost.total,
        provider: message.provider,
        model: message.model,
        timestamp: message.timestamp,
    };
}

/**
 * Subscribe to a session and collect the last assistant message text.
 * Returns an object with a `getText()` getter and an `unsubscribe` function.
 */
function collectResponseText(session: AgentSession) {
    let text: string | undefined;
    let terminal: AssistantMessage | undefined;
    const unsubscribe = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "message_start" && event.message.role === "assistant") {
            text = "";
            terminal = undefined;
        }
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            text = (text ?? "") + event.assistantMessageEvent.delta;
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
            terminal = event.message;
            text = extractText(event.message.content).trim();
        }
    });
    return {
        getText() {
            if (terminal?.stopReason === "error") {
                throw new Error(
                    terminal.errorMessage?.trim() || "Agent failed without provider error details.",
                );
            }
            return text ?? "";
        },
        unsubscribe,
    };
}

function reportAssistantFailure(
    event: AgentSessionEvent,
    options: Pick<RunOptions, "onAssistantFailure" | "signal">,
): void {
    if (event.type !== "message_end" || event.message.role !== "assistant") return;
    const message = event.message;
    if (message.stopReason !== "error" && message.stopReason !== "aborted") return;
    try {
        options.onAssistantFailure?.({
            timestamp: message.timestamp,
            phase: "assistant",
            message:
                message.errorMessage?.trim() ||
                `Assistant response ended with ${message.stopReason}`,
            stop_reason: message.stopReason,
            provider: message.provider,
            model: message.model,
            manager_signal_aborted: options.signal?.aborted ?? false,
        });
    } catch {
        /* failure reporting must not replace the original failure */
    }
}

function parentSnapshotContext(source: ParentSnapshot): ExtensionContext {
    const registry = {
        find: (provider: string, id: string) =>
            source.availableModels.find((m) => m.provider === provider && m.id === id),
        getAvailable: () => [...source.availableModels],
        getAll: () => [...source.availableModels],
        getRegisteredProviderIds: () => source.providers.map(([id]) => id),
        getRegisteredProviderConfig: (id: string) =>
            source.providers.find(([provider]) => provider === id)?.[1],
    };
    return {
        cwd: source.cwd,
        model: source.model,
        modelRegistry: registry,
        scopedModels: source.scopedModels ?? [],
        getSystemPrompt: () => source.systemPrompt,
        sessionManager: {
            getSessionId: () => source.sessionId,
            getBranch: () => [],
        },
    } as unknown as ExtensionContext;
}

export function isParentSnapshot(
    source: ParentSnapshot | ExtensionContext,
): source is ParentSnapshot {
    return "systemPrompt" in source && typeof source.systemPrompt === "string";
}

/** Get the last assistant text from the completed session history. */
function getLastAssistantText(session: AgentSession): string {
    for (let index = session.messages.length - 1; index >= 0; index--) {
        const msg = session.messages[index];
        if (msg?.role !== "assistant") continue;
        const text = extractText(msg.content).trim();
        if (text) return text;
    }
    return "";
}

/**
 * Wire an AbortSignal to abort a session.
 * Returns a cleanup function to remove the listener.
 */
function forwardAbortSignal(session: AgentSession, signal?: AbortSignal): () => void {
    if (!signal) return () => {};
    const onAbort = () => session.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
}

function resolveConfiguredSessionDir(
    sessionDir: string | undefined,
    cwd: string,
): string | undefined {
    if (!sessionDir) return undefined;
    if (sessionDir === "~" || sessionDir.startsWith("~/"))
        return resolve(homedir(), sessionDir.slice(2));
    if (isAbsolute(sessionDir)) return sessionDir;
    return resolve(cwd, sessionDir);
}

export async function openAgentSession(
    parentSource: ParentSnapshot | ExtensionContext,
    type: SubagentType,
    options: RunOptions,
): Promise<AgentSession> {
    const ctx = isParentSnapshot(parentSource) ? parentSnapshotContext(parentSource) : parentSource;
    assertAgentNotCancelled(options.signal);
    const config = getConfig(type);
    const agentConfig = getAgentConfig(type);

    // Resolve working directory: worktree override > parent cwd
    const effectiveCwd = options.cwd ?? ctx.cwd;
    const configCwd = options.configCwd ?? effectiveCwd;

    const env = await detectEnv(options.pi, effectiveCwd);

    // Get parent system prompt for append-mode agents
    const parentSystemPrompt = ctx.getSystemPrompt();

    // Resolve extensions/skills: isolated overrides to false
    const extensions = options.isolated ? false : config.extensions;
    const skills = options.isolated ? false : config.skills;

    const toolNames = getToolNamesForType(type);

    // Build system prompt from agent config
    let systemPrompt: string;
    if (agentConfig) {
        systemPrompt = buildAgentPrompt(agentConfig, effectiveCwd, env, parentSystemPrompt);
    } else {
        // Unknown type fallback: spread the canonical general config (defensive —
        // unreachable in practice since index.ts resolves unknown types before calling runAgent).
        const fallback = DEFAULT_AGENTS.get("general");
        if (!fallback) throw new Error(`No fallback config available for unknown type "${type}"`);
        systemPrompt = buildAgentPrompt(
            { ...fallback, name: type },
            effectiveCwd,
            env,
            parentSystemPrompt,
        );
    }

    const noSkills = skills === false;

    const agentDir = getAgentDir();

    // Extension loading:
    // - true: all default-discovered extensions
    // - false: none (noExtensions)
    // - string[]: loader-level allowlist. Bare names keep the matching
    //   default-discovered extension; path entries load that extension fresh;
    //   "*" keeps all default-discovered extensions.
    //
    // Suppress AGENTS.md/CLAUDE.md and APPEND_SYSTEM.md — upstream's
    // buildSystemPrompt() re-appends both AFTER systemPromptOverride, which
    // would defeat prompt_mode: replace and isolated: true. Parent context, if
    // wanted, reaches the subagent via prompt_mode: append (parentSystemPrompt
    // is embedded in systemPromptOverride) or inherit_context (conversation).
    const noExtensions = extensions === false;

    const extensionsSpec = Array.isArray(extensions)
        ? parseExtensionsSpec(extensions, configCwd)
        : undefined;
    const keepNames = extensionsSpec?.names ?? new Set<string>();
    const loadAll = extensions === true || extensionsSpec?.wildcard === true;
    const additionalExtensionPaths = extensionsSpec?.paths.length
        ? extensionsSpec.paths
        : undefined;
    const extensionsOverride: ((base: LoadExtensionsResult) => LoadExtensionsResult) | undefined =
        noExtensions || loadAll
            ? undefined
            : (base) => ({
                  ...base,
                  extensions: base.extensions.filter((e) =>
                      keepNames.has(extensionCanonicalName(e.path)),
                  ),
              });
    const selectedSkills = Array.isArray(skills) ? new Set(skills) : undefined;

    const extensionFactories: NonNullable<
        ConstructorParameters<typeof DefaultResourceLoader>[0]["extensionFactories"]
    > = [];
    if (!noExtensions && options.registerCollaboration) {
        const registerCollaboration = options.registerCollaboration;
        extensionFactories.push((pi) => {
            const controller = registerCollaboration(pi, () => pi.getActiveTools());
            controller.registerTools();
        });
    }
    const loaderOptions: ConstructorParameters<typeof DefaultResourceLoader>[0] = {
        cwd: configCwd,
        agentDir,
        noExtensions,
        ...(extensionFactories.length > 0 ? { extensionFactories } : {}),
        ...(additionalExtensionPaths !== undefined ? { additionalExtensionPaths } : {}),
        ...(extensionsOverride !== undefined ? { extensionsOverride } : {}),
        noSkills,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        systemPromptOverride: () => systemPrompt,
        appendSystemPromptOverride: () => [],
    };
    if (selectedSkills) {
        loaderOptions.skillsOverride = (base) => ({
            ...base,
            skills: base.skills.filter((skill) => selectedSkills.has(skill.name)),
        });
    }
    const loader = new DefaultResourceLoader(loaderOptions);

    await withSubagentTier(type, () =>
        runAsSubagent(
            {
                type,
                ...(options.registerCollaboration
                    ? { registerCollaboration: options.registerCollaboration }
                    : {}),
            },
            () => loader.reload(),
        ),
    );

    // Entries in `tools:` are expected to be built-in names, so an unknown name is
    // unambiguously a typo. Previously this produced a silently broken agent (#75) —
    // pi-mono accepted the bogus name
    // into the allowlist, then dropped it at registration with no signal back.
    if (agentConfig?.builtinToolNames?.length) {
        const knownBuiltins = new Set(BUILTIN_TOOL_NAMES);
        for (const name of agentConfig.builtinToolNames) {
            if (!knownBuiltins.has(name)) {
                options.onToolActivity?.({
                    type: "end",
                    toolName: `tools-error:tool "${name}" requested by agent "${type}" is not a known built-in`,
                });
            }
        }
    }

    // A subagent spawns mid-task, so a bad `extensions:` entry warns rather than aborts.
    if (keepNames.size > 0) {
        const survivingNames = new Set(
            loader.getExtensions().extensions.map((e) => extensionCanonicalName(e.path)),
        );
        for (const name of keepNames) {
            if (!survivingNames.has(name)) {
                options.onToolActivity?.({
                    type: "end",
                    toolName: `extension-error:extension "${name}" requested by agent "${type}" was not loaded`,
                });
            }
        }
    }

    // Resolve model: explicit option > config.model > parent model
    const model =
        options.model ?? resolveDefaultModel(ctx.model, ctx.modelRegistry, agentConfig?.model);

    // Resolve thinking level: explicit option > agent config > undefined (inherit)
    const configuredThinking = options.thinkingLevel ?? agentConfig?.thinking;
    const thinkingLevel = isThinkingLevel(configuredThinking) ? configuredThinking : undefined;

    const disallowedSet = agentConfig?.disallowedTools
        ? new Set(agentConfig.disallowedTools)
        : undefined;

    // Enumerate extension-registered tool names from the loaded resource loader.
    // Extensions populate `extension.tools` during `loader.reload()` and the set
    // is stable afterwards — `bindExtensions` does not register new tools.
    //
    const extensionToolNames: string[] = [];
    if (!noExtensions) {
        for (const extension of loader.getExtensions().extensions) {
            for (const toolName of extension.tools.keys()) {
                extensionToolNames.push(toolName);
            }
        }
    }

    // Build the master tool allowlist applied at session construction.
    // pi-mono's `allowedToolNames` gates BOTH registration and the initial active
    // set, so listing the exact final set here means the session is correctly
    // scoped from the first instant — no post-construction narrowing required.
    const builtinToolNameSet = new Set(toolNames);
    const computedAllowedTools = [
        ...[...toolNames, ...extensionToolNames].filter((t) => {
            if (EXCLUDED_TOOL_NAMES.includes(t)) return false;
            if (disallowedSet?.has(t)) return false;
            if (builtinToolNameSet.has(t)) return true;
            // Reached only for extension tools. The extension set was already filtered
            // at the loader (extensionsOverride / noExtensions).
            return !noExtensions;
        }),
        ...(options.customTools ?? [])
            .map((tool) => tool.name)
            .filter((name) => !disallowedSet?.has(name)),
    ];
    const allowedTools = options.allowedTools
        ? computedAllowedTools.filter((name) => options.allowedTools?.includes(name))
        : computedAllowedTools;

    const settingsManager = SettingsManager.create(configCwd, agentDir);
    const configuredSessionDir = resolveConfiguredSessionDir(agentConfig?.sessionDir, effectiveCwd);
    const defaultSessionDir =
        process.env.PI_CODING_AGENT_SESSION_DIR ?? settingsManager.getSessionDir();
    const sessionManager = options.conversation
        ? SessionManager.inMemory(
              effectiveCwd,
              { id: options.conversation.sessionId },
              options.conversation.entries,
          )
        : options.parentEntries
          ? SessionManager.inMemory(
                effectiveCwd,
                { parentSession: ctx.sessionManager.getSessionId?.() },
                options.parentEntries,
            )
          : agentConfig?.persistSession
            ? SessionManager.create(effectiveCwd, configuredSessionDir ?? defaultSessionDir)
            : SessionManager.inMemory(effectiveCwd);

    // pi 0.80 replaced the modelRegistry session option with modelRuntime. Share
    // the parent's runtime (unwrapped from the ModelRegistry facade) so provider
    // registrations and auth carry into the child; if the private field moves,
    // fall back to the default runtime built from the same agentDir.
    const scopedModels = ctx.scopedModels ?? [];
    const parentRuntime = (
        ctx.modelRegistry as unknown as {
            runtime?:
                | NonNullable<Parameters<typeof createAgentSession>[0]>["modelRuntime"]
                | undefined;
        }
    )?.runtime;
    const sessionOpts: NonNullable<Parameters<typeof createAgentSession>[0]> = {
        cwd: effectiveCwd,
        agentDir,
        sessionManager,
        settingsManager,
        ...(model !== undefined ? { model } : {}),
        tools: allowedTools,
        resourceLoader: loader,
        ...(scopedModels.length > 0 ? { scopedModels: [...scopedModels] } : {}),
        ...(options.customTools !== undefined ? { customTools: options.customTools } : {}),
    };
    if (parentRuntime) sessionOpts.modelRuntime = parentRuntime;
    if (thinkingLevel) {
        sessionOpts.thinkingLevel = thinkingLevel;
    }

    const { session } = await createAgentSession(sessionOpts);

    sessionManager.appendCustomEntry(SUBAGENT_METADATA_ENTRY, {
        ...(options.agentId !== undefined ? { agentId: options.agentId } : {}),
        ...(options.agentSessionId !== undefined ? { agentSessionId: options.agentSessionId } : {}),
        type,
        title: agentConfig?.displayName ?? agentConfig?.name ?? type,
        ...(agentConfig?.bashGatePolicy !== undefined
            ? { bashGatePolicy: agentConfig.bashGatePolicy }
            : {}),
    } satisfies SubagentMetadata);

    const baseSessionName = agentConfig?.name ?? type;
    session.setSessionName(
        options.agentId ? `${baseSessionName}#${options.agentId.slice(0, 8)}` : baseSessionName,
    );

    // Bind extensions so that session_start fires and extensions can initialize
    // (e.g. loading credentials, setting up state). Tool gating already happened
    // at session construction via the `tools:` allowlist above — no separate
    // post-bind filter is needed. All ExtensionBindings fields are optional.
    await bindAgentSessionExtensions(
        session,
        {
            onError: (err) => {
                options.onToolActivity?.({
                    type: "end",
                    toolName: `extension-error:${err.extensionPath}`,
                });
            },
        },
        options.signal,
    );

    options.onSessionCreated?.(session);

    return session;
}

export async function runAgent(
    parentSource: ParentSnapshot | ExtensionContext,
    type: SubagentType,
    prompt: string,
    options: RunOptions,
): Promise<RunResult> {
    const ctx = isParentSnapshot(parentSource) ? parentSnapshotContext(parentSource) : parentSource;
    const session = await openAgentSession(parentSource, type, options);
    let turnCount = 0;
    let currentMessageText = "";
    const unsubTurns = session.subscribe((event: AgentSessionEvent) => {
        if (event.type === "turn_end") {
            turnCount++;
            options.onTurnEnd?.(turnCount);
        }
        if (event.type === "message_start") currentMessageText = "";
        if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
            currentMessageText += event.assistantMessageEvent.delta;
            options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
        }
        if (event.type === "tool_execution_start") {
            options.onToolActivity?.({ type: "start", toolName: event.toolName });
        }
        if (event.type === "tool_execution_end") {
            options.onToolActivity?.({ type: "end", toolName: event.toolName });
        }
        if (event.type === "message_end" && event.message.role === "assistant") {
            for (const part of event.message.content) {
                if (part.type === "toolCall") {
                    options.onToolActivity?.({
                        type: "call",
                        toolName: part.name,
                        arguments: part.arguments,
                    });
                }
            }
            options.onAssistantUsage?.(getAssistantUsage(event.message));
        }
        if (event.type === "entry_appended" && event.entry.type === "compaction") {
            options.onCompaction?.({ reason: "threshold", tokensBefore: event.entry.tokensBefore });
        }
        if (event.type === "compaction_end" && !event.aborted && event.result) {
            options.onCompaction?.({
                reason: event.reason,
                tokensBefore: event.result.tokensBefore,
            });
        }
        reportAssistantFailure(event, options);
    });
    const collector = collectResponseText(session);
    const cleanupAbort = forwardAbortSignal(session, options.signal);
    let effectivePrompt = prompt;
    if (options.inheritContext && !options.parentEntries && !options.conversation) {
        const parentContext =
            options.parentContext ??
            (isParentSnapshot(parentSource) ? undefined : buildParentContext(ctx));
        if (parentContext) effectivePrompt = parentContext + prompt;
    }
    try {
        await session.prompt(effectivePrompt);
    } finally {
        unsubTurns();
        collector.unsubscribe();
        cleanupAbort();
    }
    const responseText = collector.getText().trim() || getLastAssistantText(session);
    return { responseText, session };
}

/**
 * Send a new prompt to an existing session (resume).
 */
export async function resumeAgent(
    session: AgentSession,
    prompt: string,
    options: {
        onToolActivity?: (activity: ToolActivity) => void;
        onTurnEnd?: (turnCount: number) => void;
        onTextDelta?: (delta: string, fullText: string) => void;
        onAssistantUsage?: (usage: AssistantUsage) => void;
        onCompaction?: (info: {
            reason: "manual" | "threshold" | "overflow";
            tokensBefore: number;
        }) => void;
        onAssistantFailure?: (failure: AgentFailure) => void;
        signal?: AbortSignal | undefined;
        taskContinuation?: boolean | undefined;
    } = {},
): Promise<string> {
    assertAgentNotCancelled(options.signal);
    const collector = collectResponseText(session);
    const cleanupAbort = forwardAbortSignal(session, options.signal);
    let turnCount = 0;
    let currentMessageText = "";
    const needsEvents = Boolean(
        options.onToolActivity ||
            options.onTurnEnd ||
            options.onTextDelta ||
            options.onAssistantUsage ||
            options.onCompaction ||
            options.onAssistantFailure,
    );
    const unsubEvents = needsEvents
        ? session.subscribe((event: AgentSessionEvent) => {
              if (event.type === "turn_end") options.onTurnEnd?.(++turnCount);
              if (event.type === "message_start") currentMessageText = "";
              if (
                  event.type === "message_update" &&
                  event.assistantMessageEvent.type === "text_delta"
              ) {
                  currentMessageText += event.assistantMessageEvent.delta;
                  options.onTextDelta?.(event.assistantMessageEvent.delta, currentMessageText);
              }
              if (event.type === "tool_execution_start")
                  options.onToolActivity?.({ type: "start", toolName: event.toolName });
              if (event.type === "tool_execution_end")
                  options.onToolActivity?.({ type: "end", toolName: event.toolName });
              if (event.type === "message_end" && event.message.role === "assistant") {
                  for (const part of event.message.content) {
                      if (part.type === "toolCall") {
                          options.onToolActivity?.({
                              type: "call",
                              toolName: part.name,
                              arguments: part.arguments,
                          });
                      }
                  }
                  options.onAssistantUsage?.(getAssistantUsage(event.message));
              }
              if (event.type === "entry_appended" && event.entry.type === "compaction") {
                  options.onCompaction?.({
                      reason: "threshold",
                      tokensBefore: event.entry.tokensBefore,
                  });
              }
              if (event.type === "compaction_end" && !event.aborted && event.result) {
                  options.onCompaction?.({
                      reason: event.reason,
                      tokensBefore: event.result.tokensBefore,
                  });
              }
              reportAssistantFailure(event, options);
          })
        : () => {};
    try {
        if (options.taskContinuation) {
            await session.sendCustomMessage(
                {
                    customType: "subagent-task-continuation",
                    content: prompt,
                    display: false,
                },
                { triggerTurn: true },
            );
        } else {
            await session.prompt(prompt);
        }
    } finally {
        collector.unsubscribe();
        unsubEvents();
        cleanupAbort();
    }
    return collector.getText().trim() || getLastAssistantText(session);
}

/**
 * Send a steering message to a running subagent.
 * The message will interrupt the agent after its current tool execution.
 */
export async function steerAgent(session: AgentSession, message: string): Promise<void> {
    await session.steer(message);
}
