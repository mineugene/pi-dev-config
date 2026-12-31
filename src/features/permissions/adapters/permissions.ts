import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
    type ExtensionAPI,
    type ExtensionContext,
    isReadToolResult,
    type SessionEntry,
    type ToolCallEvent,
    type ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";

import {
    analyzeBashFacts,
    authorizeBashFacts,
    type BashAuthorization,
    type BashGateRule,
    bashGuardDecision,
    DEFAULT_BASH_PROTECTED_RULES,
    hasGitCommitCommand,
    isCommitWorkflow,
    resolveBashAllowRules,
} from "../../../shared/domain/bash.ts";
import { evaluateMcpCall, isMcpTool, MCP_RESOURCE_TOOLS } from "../../../shared/domain/mcp.ts";
import {
    applyPermissionGuidance,
    formatPermissionGuidance,
} from "../../../shared/domain/permission-guidance.ts";
import {
    bashFamilyLabel,
    buildSessionGrant,
    canBypassApproval,
    formatPermissionRequest,
    PermissionSession,
    permissionRequestParts,
    similarBashPermissionIds,
    violatesDenyPolicy,
} from "../../../shared/domain/permission-policy.ts";
import {
    authorize,
    PERMISSION_MODES,
    type PermissionMode,
    type PermissionOperation,
    type PermissionPolicy,
    resolvePermissionPolicy,
    type SessionGrant,
} from "../../../shared/domain/permissions.ts";
import { hasPrSkillSentinel, isPullRequestWorkflow } from "../../../shared/domain/pr.ts";
import { DEFAULT_RUN_SECRETS_DIR } from "../../../shared/domain/secret-policy.ts";
import { extractBashFacts } from "../../../shared/infra/bash-parser.ts";
import { hasCommand } from "../../../shared/infra/command-availability.ts";
import type { PiDevConfig } from "../../../shared/infra/config.ts";
import { readProjectMcpServers } from "../../../shared/infra/mcp-project.ts";
import {
    type NormalizedToolCall,
    normalizePermissionToolCall,
} from "../../../shared/infra/permission-calls.ts";
import { directoryStatus } from "../../../shared/infra/search-scope.ts";
import {
    createSessionTempDirectory,
    removeSessionTempDirectory,
} from "../../../shared/infra/session-temp.ts";
import {
    type AutoModeDecision,
    type AutoModeReviewContext,
    getAutoModeController,
} from "../../automode/adapters/index.ts";
import { requestSubagentApproval } from "../../subagents/approval/events.ts";
import { subagentBashGatePolicy, subagentMetadata } from "../../subagents/approval/subagent.ts";
import { askPermission } from "./permission-dialog.ts";
import {
    type ShellAuthorizationStatus,
    ShellAuthorizationTransactions,
} from "./shell-authorization.ts";

/** Session entry recording one automode review and how it was resolved. Audit only; never read for authorization. */
export { normalizePermissionOperation } from "../../../shared/infra/permission-calls.ts";

export const AUTOMODE_REVIEW_ENTRY = "pidev:automode-review";

export interface AutomodeReviewEntry {
    toolCallId: string;
    command: string;
    outcome: "allow" | "deny" | "failed-closed";
    reviewer?: string | undefined;
    risk_level?: AutoModeDecision["risk_level"];
    user_authorization?: AutoModeDecision["user_authorization"];
    rationale?: string;
    error?: string;
    resolution?:
        | "allow-once"
        | "allow-session"
        | "deny"
        | "blocked-no-ui"
        | "blocked-subagent-policy"
        | `parent-${"allow" | "allow-session" | "deny"}`;
}

/** Bundled commit skill a model-initiated commit must load before it runs. */
const COMMIT_GUIDELINES_PATH = fileURLToPath(
    new URL("../../../../skills/commit/SKILL.md", import.meta.url),
);
function pathFromInput(input: Record<string, unknown>): string | undefined {
    return typeof input.path === "string" ? input.path : undefined;
}

const GUARDED_ICON = "\u{f0780}";
const AUTO_ICON = "\u{f0e7}"; // nf-fa-flash
const YOLO_ICON = "\uee15";

/**
 * External file reads grant their containing directory; directory reads grant
 * that directory itself. Unknown target types keep exact-resource grants.
 * Mutations remain exact, and directory grants never match writes or deletes.
 */
function sessionGrantFor(operation: PermissionOperation): SessionGrant {
    const externalRead =
        operation.resource !== undefined &&
        operation.effects.has("external-path") &&
        !operation.effects.has("write") &&
        !operation.effects.has("delete");
    const resourceIsDirectory =
        externalRead && operation.resource !== undefined
            ? directoryStatus(operation.resource)
            : undefined;
    return buildSessionGrant(operation, resourceIsDirectory);
}

function sessionGrantScope(entries: SessionEntry[]): string | undefined {
    const metadata = subagentMetadata(entries);
    if (metadata === undefined) return "main";
    return metadata?.agentId ? `subagent:${metadata.agentId}` : undefined;
}

async function bashAllowedWithoutApproval(
    command: string,
    policy: PermissionPolicy,
    configuredRules: readonly BashGateRule[] | undefined,
    configuredAllowRules: readonly BashGateRule[] | undefined,
    childPolicy: "deny" | "prompt" | undefined,
): Promise<boolean> {
    const facts = await extractBashFacts(command);
    const allowRules = resolveBashAllowRules(configuredAllowRules);
    const analysis = analyzeBashFacts(facts, allowRules);
    const operation: PermissionOperation = {
        tool: "bash",
        effects: new Set(analysis.effects),
        command,
        unknown: analysis.unknown,
    };
    const guardDecision = bashGuardDecision(facts, configuredRules ?? [], allowRules);
    return canBypassApproval(operation, policy, guardDecision, childPolicy);
}

export default function registerPermissions(
    pi: ExtensionAPI,
    configRef: { current: PiDevConfig },
): void {
    pi.registerFlag("yolo", {
        description:
            "Start in the bypass permission profile; Ctrl+Shift+y can still cycle away from it.",
        type: "boolean",
        default: false,
    });

    const permissionSession = new PermissionSession();
    /** Run-scoped: an explicit interactive `/commit` covers the commit workflow. */
    let commitWorkflow = false;
    /** Session-scoped: an explicit interactive to-pr invocation covers PR creation. */
    let toPrWorkflow = false;
    /** Session-scoped: the commit guidelines are in context once read or invoked. */
    let commitGuidelinesRead = false;
    let sessionTempDirectory: string | undefined;
    /** Session mode override; undefined follows the configured permission mode. */
    let modeOverride: PermissionMode | undefined;
    let githubCliAvailable = hasCommand("gh");
    const pendingReviews = new Map<string, Promise<AutoModeReviewOutcome | undefined>>();
    const seenToolCalls = new Set<string>();
    const usedToolCallIds = new Set<string>();
    const siblingDecisions = new Map<string, "allow" | "deny">();
    const promptedPermissionCalls = new Set<string>();
    const authorizations = new ShellAuthorizationTransactions(pi);
    let authorizationOwner = new AbortController();
    /** Project MCP servers seen this session stay denied even if the project file changes. */
    const projectMcpServers = new Set<string>();

    function configuredMode(): PermissionMode {
        return resolvePermissionPolicy(configRef.current.permissions).mode;
    }

    function syncStatus(ctx: { ui: { setStatus(key: string, text: string): void } }): void {
        const mode = modeOverride === "bypass" ? "yolo" : (modeOverride ?? configuredMode());
        const icon =
            mode === "yolo" || mode === "bypass"
                ? YOLO_ICON
                : mode === "auto"
                  ? AUTO_ICON
                  : GUARDED_ICON;
        ctx.ui.setStatus("bash-gate-permissions", `${icon} permissions: ${mode}`);
    }

    pi.on("session_start", (_event, ctx) => {
        authorizationOwner.abort(
            new Error("Permissions: owning session changed before authorization completed."),
        );
        authorizationOwner = new AbortController();
        authorizations.sessionStarted();
        permissionSession.reset();
        pendingReviews.clear();
        seenToolCalls.clear();
        usedToolCallIds.clear();
        siblingDecisions.clear();
        promptedPermissionCalls.clear();
        projectMcpServers.clear();
        commitWorkflow = false;
        toPrWorkflow = false;
        commitGuidelinesRead = false;
        removeSessionTempDirectory(sessionTempDirectory);
        try {
            sessionTempDirectory = createSessionTempDirectory(ctx.sessionManager.getSessionId());
        } catch {
            sessionTempDirectory = undefined;
        }
        modeOverride = pi.getFlag("yolo") ? "bypass" : undefined;
        githubCliAvailable = hasCommand("gh");
        syncStatus(ctx);
    });

    pi.on("session_shutdown", () => {
        authorizationOwner.abort(
            new Error("Permissions: owning session changed before authorization completed."),
        );
        authorizations.sessionEnded();
        pendingReviews.clear();
        seenToolCalls.clear();
        siblingDecisions.clear();
        promptedPermissionCalls.clear();
        removeSessionTempDirectory(sessionTempDirectory);
        sessionTempDirectory = undefined;
    });

    pi.on("session_before_tree", () => {
        authorizationOwner.abort(
            new Error("Permissions: session tree changed before authorization completed."),
        );
        authorizationOwner = new AbortController();
        authorizations.sessionStarted();
        pendingReviews.clear();
        seenToolCalls.clear();
        siblingDecisions.clear();
        promptedPermissionCalls.clear();
        projectMcpServers.clear();
    });

    // An interactive skill invocation is a human decision: it authorizes only
    // that skill's documented Bash workflow. Anything else remains gated.
    pi.on("input", (event) => {
        if (event.source !== "interactive") return;
        if (
            /(?:^|\s)(?:\/(?:commit|skill:(?:quick-)?commit)|\$skill:(?:quick-)?commit)(?=\s|$)/u.test(
                event.text,
            )
        ) {
            commitWorkflow = true;
            commitGuidelinesRead = true;
        }
        if (/(?:^|\s)(?:\/skill:to-pr|\$skill:to-pr)(?=\s|$)/u.test(event.text)) {
            toPrWorkflow = true;
        }
    });

    // A model-initiated commit must follow the commit skill. Reading its file marks
    // the guidelines as loaded; the commit itself still routes through approval.
    pi.on("tool_result", (event, ctx) => {
        if (commitGuidelinesRead || !isReadToolResult(event)) return;
        const path = pathFromInput(event.input);
        if (path === undefined) return;
        if (resolve(ctx.cwd, path) === COMMIT_GUIDELINES_PATH) commitGuidelinesRead = true;
    });

    pi.on("agent_settled", () => {
        pendingReviews.clear();
        seenToolCalls.clear();
        siblingDecisions.clear();
        promptedPermissionCalls.clear();
        commitWorkflow = false;
    });

    pi.on("before_agent_start", async (event, ctx) => {
        const configuredPolicy = resolvePermissionPolicy(configRef.current.permissions);
        const policy =
            modeOverride === undefined
                ? configuredPolicy
                : { ...configuredPolicy, mode: modeOverride };
        const childPolicy = subagentBashGatePolicy(ctx.sessionManager.getEntries());
        const activeTools = new Set(pi.getActiveTools());
        const configuredRules = configRef.current.bashGate?.rules;
        const configuredAllowRules = configRef.current.bashGate?.allowRules;
        const allowed = (command: string) =>
            bashAllowedWithoutApproval(
                command,
                policy,
                configuredRules,
                configuredAllowRules,
                childPolicy,
            );
        const [read, gitAdd, longRestore, shortRestore, checks] = activeTools.has("bash")
            ? await Promise.all([
                  allowed("git diff"),
                  allowed("git add src/file.ts"),
                  allowed("git restore --staged src/file.ts"),
                  allowed("git restore -S src/file.ts"),
                  allowed("npm run check"),
              ])
            : [false, false, false, false, false];
        const guidance = formatPermissionGuidance({
            policy,
            activeTools,
            configuredBashRestrictions: (configuredRules?.length ?? 0) > 0,
            bashExamples: {
                read,
                gitAdd,
                gitRestoreStaged: longRestore && shortRestore,
                checks,
            },
            ...(childPolicy === undefined ? {} : { subagentPolicy: childPolicy }),
            ...(sessionTempDirectory === undefined || childPolicy === "deny"
                ? {}
                : { sessionTempDirectory }),
            ...(githubCliAvailable ? { githubCliAvailable: true } : {}),
        });
        return { systemPrompt: applyPermissionGuidance(event.systemPrompt, guidance) };
    });

    pi.registerShortcut("ctrl+shift+y", {
        description: "Cycle the session permission mode: guarded, auto, yolo",
        handler: (ctx) => {
            const current = modeOverride ?? configuredMode();
            const next =
                PERMISSION_MODES[(PERMISSION_MODES.indexOf(current) + 1) % PERMISSION_MODES.length];
            modeOverride = next;
            syncStatus(ctx);
            ctx.ui.notify(`Permission mode: ${next === "bypass" ? "yolo" : next}.`, "info");
        },
    });

    interface PreparedCall {
        readonly normalized: NormalizedToolCall;
        readonly operation: PermissionOperation;
        readonly policy: PermissionPolicy;
        readonly bashDecision: ReturnType<typeof bashGuardDecision>;
        readonly bashAuthorization: BashAuthorization | undefined;
        readonly similarPermissionIds: string[];
        readonly similarFamilies: string[];
        readonly bashSource: "protected" | "unknown";
        readonly bashWait:
            | {
                  cwd: string;
                  command: string;
                  source: "protected" | "unknown";
                  permissionIds: string[];
                  requiresHuman: true;
              }
            | undefined;
        readonly entries: SessionEntry[];
        readonly grantScope: string | undefined;
        readonly subagentPolicy: ReturnType<typeof subagentBashGatePolicy>;
        readonly commitGate: boolean;
    }

    type AutoModeReviewOutcome =
        { ok: true; decision: AutoModeDecision } | { ok: false; error: string };

    async function prepareCall(
        event: ToolCallEvent,
        ctx: ExtensionContext,
    ): Promise<PreparedCall | { result: ToolCallEventResult | undefined }> {
        if (isMcpTool(event.toolName)) {
            const configuredPolicy = resolvePermissionPolicy(configRef.current.permissions);
            const policy =
                modeOverride === undefined
                    ? configuredPolicy
                    : { ...configuredPolicy, mode: modeOverride };
            const entries = ctx.sessionManager.getEntries();
            const metadata = subagentMetadata(entries);
            const isSubagent = metadata !== undefined;
            const trusted = typeof ctx.isProjectTrusted === "function" && ctx.isProjectTrusted();
            const project = trusted ? readProjectMcpServers(ctx.cwd) : undefined;
            if (project?.malformed) {
                return {
                    result: {
                        block: true,
                        reason: "Permissions: project MCP configuration is malformed; MCP is denied.",
                    },
                };
            }
            for (const server of project?.servers ?? []) projectMcpServers.add(server);
            const annotations = pi
                .getAllTools()
                .find((tool) => tool.name === event.toolName)?.annotations;
            const decision = evaluateMcpCall({
                toolName: event.toolName,
                input: event.input as Record<string, unknown>,
                annotations,
                classification: policy.mcp,
                projectServers: projectMcpServers,
            });
            if (decision.kind === "deny") {
                return { result: { block: true, reason: decision.reason } };
            }
            const { operation } = decision;
            if (isSubagent) {
                if (operation.effects.has("write") || MCP_RESOURCE_TOOLS.has(event.toolName)) {
                    return {
                        result: {
                            block: true,
                            reason: "Permissions: MCP writes and resource calls are not allowed for this subagent.",
                        },
                    };
                }
                if (authorize(operation, policy) !== "allow") {
                    return {
                        result: {
                            block: true,
                            reason: "Permissions: MCP reads needing approval are not allowed for this subagent.",
                        },
                    };
                }
            }
            return {
                normalized: { operation },
                operation,
                policy,
                bashDecision: "allow",
                bashAuthorization: undefined,
                similarPermissionIds: [],
                similarFamilies: [],
                bashSource: "protected",
                bashWait: undefined,
                entries,
                grantScope: sessionGrantScope(entries),
                subagentPolicy: undefined,
                commitGate: false,
            };
        }
        const configuredSecretPatterns = configRef.current.secretGuard?.paths;
        const normalized = await normalizePermissionToolCall(
            event,
            ctx.cwd,
            Array.isArray(configuredSecretPatterns)
                ? configuredSecretPatterns.filter((pattern) => typeof pattern === "string")
                : [],
            configRef.current.bashGate?.allowRules ?? [],
            sessionTempDirectory,
            configRef.current.secretGuard?.runSecretsDir ?? DEFAULT_RUN_SECRETS_DIR,
        );
        if (normalized === undefined) return { result: undefined };

        const { operation } = normalized;
        const configuredPolicy = resolvePermissionPolicy(configRef.current.permissions);
        const policy =
            modeOverride === undefined
                ? configuredPolicy
                : { ...configuredPolicy, mode: modeOverride };
        const policyDecision = authorize(operation, policy);
        const configuredBashRules = configRef.current.bashGate?.rules ?? [];
        const bashAllowRules = resolveBashAllowRules(configRef.current.bashGate?.allowRules);
        const bashDecision = normalized.bashFacts
            ? bashGuardDecision(normalized.bashFacts, configuredBashRules, bashAllowRules)
            : "allow";
        const bashAuthorization = normalized.bashFacts
            ? authorizeBashFacts(normalized.bashFacts, {
                  protectedRules: DEFAULT_BASH_PROTECTED_RULES,
                  configuredProtectedRules: configuredBashRules,
                  allowRules: bashAllowRules,
              })
            : undefined;
        if (policyDecision === "deny") {
            return {
                result: { block: true, reason: "Permissions: operation is denied by policy." },
            };
        }
        if (bashDecision === "deny") {
            return {
                result: {
                    block: true,
                    reason: "Permissions: Bash operation is denied by safety policy.",
                },
            };
        }

        const similarPermissionIds = similarBashPermissionIds(bashAuthorization, operation);
        const similarFamilies = similarPermissionIds.map(bashFamilyLabel);
        const bashSource =
            bashAuthorization?.decision === "prompt" ? bashAuthorization.source : "protected";
        const bashWait = normalized.bashFacts
            ? {
                  cwd: ctx.cwd,
                  command: operation.command ?? "",
                  source: bashSource,
                  permissionIds: similarPermissionIds,
                  requiresHuman: true as const,
              }
            : undefined;
        const entries = ctx.sessionManager.getEntries();
        const grantScope = sessionGrantScope(entries);
        const subagentPolicy = normalized.bashFacts ? subagentBashGatePolicy(entries) : undefined;
        if (subagentPolicy === "deny" && violatesDenyPolicy(operation)) {
            return {
                result: {
                    block: true,
                    reason: "Permissions: state-changing or ambiguous Bash is not allowed for this subagent.",
                },
            };
        }

        if (
            commitWorkflow &&
            subagentMetadata(entries) === undefined &&
            normalized.bashFacts &&
            isCommitWorkflow(normalized.bashFacts)
        ) {
            return { result: undefined };
        }

        if (
            (toPrWorkflow || hasPrSkillSentinel(entries)) &&
            subagentMetadata(entries) === undefined &&
            normalized.bashFacts &&
            isPullRequestWorkflow(normalized.bashFacts)
        ) {
            return { result: undefined };
        }

        // A model-initiated commit is a human decision. It never rides the mode's
        // write allowance: the guidelines must be in context, then the user approves.
        const commitGate =
            policy.mode !== "bypass" &&
            subagentMetadata(entries) === undefined &&
            normalized.bashFacts !== undefined &&
            hasGitCommitCommand(normalized.bashFacts);
        if (commitGate && !commitGuidelinesRead) {
            return {
                result: {
                    block: true,
                    reason: `Permissions: read the commit guidelines at ${COMMIT_GUIDELINES_PATH} before creating a commit, then retry.`,
                },
            };
        }

        return {
            normalized,
            operation,
            policy,
            bashDecision,
            bashAuthorization,
            similarPermissionIds,
            similarFamilies,
            bashSource,
            bashWait,
            entries,
            grantScope,
            subagentPolicy,
            commitGate,
        };
    }

    function finalDecisionFor(
        prepared: PreparedCall,
    ): ReturnType<PermissionSession["finalDecision"]> {
        return permissionSession.finalDecision({
            operation: prepared.operation,
            policy: prepared.policy,
            scope: prepared.grantScope,
            bashDecision: prepared.bashDecision,
            commitGate: prepared.commitGate,
            similarPermissionIds: prepared.similarPermissionIds,
        });
    }

    function canReviewWithAutomode(prepared: PreparedCall): boolean {
        return (
            prepared.normalized.bashFacts !== undefined &&
            prepared.policy.mode === "auto" &&
            prepared.subagentPolicy === undefined &&
            !prepared.commitGate
        );
    }

    function startAutomodeReview(
        prepared: PreparedCall,
        event: ToolCallEvent,
        ctx: ExtensionContext,
    ): Promise<AutoModeReviewOutcome> {
        const autoMode = getAutoModeController(pi);
        if (!autoMode) {
            return Promise.resolve({ ok: false, error: "Automode reviewer unavailable" });
        }
        const reviewContext: AutoModeReviewContext = {
            modelRegistry: ctx.modelRegistry,
            model: ctx.model,
            signal: AbortSignal.any([
                authorizationOwner.signal,
                ...(ctx.signal ? [ctx.signal] : []),
            ]),
            sessionManager: ctx.sessionManager,
            ui: ctx.ui,
        };
        return autoMode
            .review(
                {
                    execution: {
                        cwd: ctx.cwd,
                        ...(typeof (event.input as Record<string, unknown>).timeout === "number"
                            ? {
                                  requestedTimeoutSeconds: (event.input as Record<string, unknown>)
                                      .timeout as number,
                              }
                            : {}),
                    },
                    command: prepared.operation.command ?? "",
                    toolName: "bash",
                    toolCallId: event.toolCallId,
                },
                reviewContext,
            )
            .then(
                (decision) => ({ ok: true as const, decision }),
                (error) => ({
                    ok: false as const,
                    error: error instanceof Error ? error.message : String(error),
                }),
            );
    }

    function latestAssistantBashCalls(ctx: ExtensionContext): ToolCallEvent[] {
        const branch = ctx.sessionManager.getBranch();
        for (let index = branch.length - 1; index >= 0; index--) {
            const entry = branch[index];
            if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
            const content = entry.message.content;
            if (!Array.isArray(content)) return [];
            const calls: ToolCallEvent[] = [];
            for (const part of content) {
                if (part.type !== "toolCall" || part.name !== "bash") continue;
                if (
                    !part.arguments ||
                    typeof part.arguments !== "object" ||
                    Array.isArray(part.arguments)
                ) {
                    continue;
                }
                calls.push({
                    type: "tool_call",
                    toolCallId: part.id,
                    toolName: "bash",
                    input: part.arguments,
                } as ToolCallEvent);
            }
            return calls;
        }
        return [];
    }

    function operationKey(operation: PermissionOperation): string {
        return JSON.stringify({
            tool: operation.tool,
            effects: [...operation.effects].sort(),
            command: operation.command ?? null,
            resource: operation.resource ?? null,
            unknown: operation.unknown === true,
        });
    }

    function assistantTurnCalls(ctx: ExtensionContext, toolCallId: string): ToolCallEvent[] {
        const branch = ctx.sessionManager.getBranch();
        for (let index = branch.length - 1; index >= 0; index--) {
            const entry = branch[index];
            if (entry?.type !== "message" || entry.message.role !== "assistant") continue;
            const content = entry.message.content;
            if (!Array.isArray(content)) return [];
            const calls: ToolCallEvent[] = [];
            let containsCurrent = false;
            for (const part of content) {
                if (part.type !== "toolCall") continue;
                if (part.id === toolCallId) containsCurrent = true;
                if (
                    !part.arguments ||
                    typeof part.arguments !== "object" ||
                    Array.isArray(part.arguments)
                ) {
                    continue;
                }
                calls.push({
                    type: "tool_call",
                    toolCallId: part.id,
                    toolName: part.name,
                    input: part.arguments,
                } as ToolCallEvent);
            }
            return containsCurrent ? calls : [];
        }
        return [];
    }

    function assistantSiblingCalls(ctx: ExtensionContext, toolCallId: string): ToolCallEvent[] {
        return assistantTurnCalls(ctx, toolCallId).filter((call) => call.toolCallId !== toolCallId);
    }

    async function permissionPromptPosition(
        event: ToolCallEvent,
        ctx: ExtensionContext,
        prepared: PreparedCall,
    ): Promise<(() => { current: number; total: number }) | undefined> {
        if (prepared.normalized.bashFacts !== undefined) return undefined;
        const calls = assistantTurnCalls(ctx, event.toolCallId);
        if (calls.length <= 1) return undefined;
        const currentIndex = calls.findIndex((call) => call.toolCallId === event.toolCallId);
        if (currentIndex === -1) return undefined;
        const currentKey = operationKey(prepared.operation);
        let current = 0;
        let total = 0;
        for (let index = 0; index < calls.length; index++) {
            const call = calls[index];
            if (call === undefined) continue;
            if (index === currentIndex) {
                current = total + 1;
                total++;
                continue;
            }
            if (index < currentIndex) {
                if (promptedPermissionCalls.has(call.toolCallId)) total++;
                continue;
            }
            if (call.toolName === "bash" || siblingDecisions.has(call.toolCallId)) continue;
            const sibling = await prepareCall(call, ctx);
            if ("result" in sibling || sibling.normalized.bashFacts !== undefined) continue;
            if (finalDecisionFor(sibling) === "allow") continue;
            if (operationKey(sibling.operation) === currentKey) continue;
            total++;
        }
        if (total <= 1) return undefined;
        return () => ({ current, total });
    }

    async function recordSiblingDecision(
        event: ToolCallEvent,
        ctx: ExtensionContext,
        operation: PermissionOperation,
        decision: "allow" | "deny",
    ): Promise<void> {
        if (event.toolName === "bash") return;
        const key = operationKey(operation);
        for (const call of assistantSiblingCalls(ctx, event.toolCallId)) {
            const prepared = await prepareCall(call, ctx);
            if ("result" in prepared) continue;
            if (operationKey(prepared.operation) !== key) continue;
            siblingDecisions.set(call.toolCallId, decision);
        }
    }

    function prewarmSiblingReviews(event: ToolCallEvent, ctx: ExtensionContext): void {
        if (event.toolName !== "bash" || !getAutoModeController(pi)) return;
        if (
            seenToolCalls.has(event.toolCallId) ||
            usedToolCallIds.has(event.toolCallId) ||
            pendingReviews.has(event.toolCallId)
        ) {
            return;
        }
        seenToolCalls.add(event.toolCallId);
        const configuredPolicy = resolvePermissionPolicy(configRef.current.permissions);
        const policy =
            modeOverride === undefined
                ? configuredPolicy
                : { ...configuredPolicy, mode: modeOverride };
        if (policy.mode !== "auto") return;
        for (const call of latestAssistantBashCalls(ctx)) {
            if (seenToolCalls.has(call.toolCallId) || pendingReviews.has(call.toolCallId)) {
                continue;
            }
            seenToolCalls.add(call.toolCallId);
            const promise = (async (): Promise<AutoModeReviewOutcome | undefined> => {
                try {
                    const prepared = await prepareCall(call, ctx);
                    if ("result" in prepared) return undefined;
                    if (!canReviewWithAutomode(prepared)) return undefined;
                    if (finalDecisionFor(prepared) === "allow") return undefined;
                    return await startAutomodeReview(prepared, call, ctx);
                } catch {
                    return undefined;
                }
            })();
            pendingReviews.set(call.toolCallId, promise);
        }
    }

    pi.on("tool_call", async (event, ctx) => {
        prewarmSiblingReviews(event, ctx);
        const prepared = await prepareCall(event, ctx);
        if ("result" in prepared) return prepared.result;

        const {
            normalized,
            operation,
            similarPermissionIds,
            similarFamilies,
            bashSource,
            bashWait,
            entries,
            grantScope,
            subagentPolicy,
            commitGate,
        } = prepared;
        const siblingDecision = siblingDecisions.get(event.toolCallId);
        if (siblingDecision !== undefined) {
            siblingDecisions.delete(event.toolCallId);
            return siblingDecision === "allow"
                ? undefined
                : { block: true, reason: "Permissions: operation was denied by the user." };
        }
        if (normalized.bashFacts) {
            if (!event.toolCallId || usedToolCallIds.has(event.toolCallId)) {
                return {
                    block: true,
                    reason: "Permissions: Bash command requires a unique toolCallId.",
                };
            }
            usedToolCallIds.add(event.toolCallId);
        }
        const shellAuthorization =
            normalized.bashFacts && operation.command !== undefined
                ? authorizations.begin({
                      version: 1,
                      toolCallId: event.toolCallId,
                      toolName: "bash",
                      command: operation.command,
                  })
                : undefined;
        const allowShell = (authorization: Exclude<ShellAuthorizationStatus, "blocked">) =>
            shellAuthorization?.complete({ outcome: "allow", authorization });
        const blockShell = (reason: string) =>
            shellAuthorization?.complete({ outcome: "block", reason }) ?? {
                block: true,
                reason,
            };
        if (finalDecisionFor(prepared) === "allow") {
            const humanAuthorized =
                prepared.policy.mode !== "bypass" &&
                (authorize(operation, prepared.policy) !== "allow" ||
                    prepared.bashDecision !== "allow" ||
                    commitGate);
            return allowShell(humanAuthorized ? "human-approved" : "not-reviewed");
        }

        let reviewedAudit: Omit<AutomodeReviewEntry, "outcome"> | undefined;
        const recordAutomodeDenial = (
            resolution: NonNullable<AutomodeReviewEntry["resolution"]>,
        ): void => {
            if (!reviewedAudit) return;
            pi.appendEntry(AUTOMODE_REVIEW_ENTRY, {
                ...reviewedAudit,
                outcome: "deny",
                resolution,
            } satisfies AutomodeReviewEntry);
        };
        const autoMode = getAutoModeController(pi);
        const auditBase = { toolCallId: event.toolCallId, command: operation.command ?? "" };
        if (autoMode && canReviewWithAutomode(prepared)) {
            const pending = pendingReviews.get(event.toolCallId);
            pendingReviews.delete(event.toolCallId);
            const prefetched = pending ? await pending : undefined;
            const review = prefetched ?? (await startAutomodeReview(prepared, event, ctx));
            if (!review.ok) {
                pi.appendEntry(AUTOMODE_REVIEW_ENTRY, {
                    ...auditBase,
                    outcome: "failed-closed",
                    error: review.error,
                } satisfies AutomodeReviewEntry);
                return blockShell(`Permissions: Automode review failed closed: ${review.error}`);
            }
            const reviewed = {
                ...auditBase,
                reviewer: review.decision.reviewer,
                risk_level: review.decision.risk_level,
                user_authorization: review.decision.user_authorization,
                rationale: review.decision.rationale,
            };
            if (review.decision.outcome === "allow") {
                pi.appendEntry(AUTOMODE_REVIEW_ENTRY, {
                    ...reviewed,
                    outcome: "allow",
                } satisfies AutomodeReviewEntry);
                return allowShell("reviewer-approved");
            }
            reviewedAudit = reviewed;
        }

        if (normalized.bashFacts) {
            if (subagentPolicy === "deny") {
                recordAutomodeDenial("blocked-subagent-policy");
                return blockShell(
                    "Permissions: approval-required Bash is not allowed for this subagent.",
                );
            }
            if (subagentPolicy === "prompt") {
                const metadata = subagentMetadata(entries);
                if (!metadata?.agentId) {
                    return blockShell(
                        "Permissions: subagent identity is unavailable for approval.",
                    );
                }
                if (bashWait) pi.events.emit("pidev:bash_gate", bashWait);
                try {
                    const approval = await requestSubagentApproval(pi, {
                        agentId: metadata.agentId,
                        title: metadata.title,
                        command: operation.command ?? "",
                        source: bashSource,
                        permissionIds: similarPermissionIds,
                        reasons: [
                            `Effects: ${[...operation.effects].sort().join(", ") || "unknown"}.`,
                            ...(similarFamilies.length === 0
                                ? []
                                : [
                                      `Similar commands:\n${similarFamilies
                                          .map((family) => `- ${family}`)
                                          .join("\n")}`,
                                  ]),
                        ],
                    });
                    if (approval === "allow-session" && grantScope !== undefined) {
                        if (similarPermissionIds.length > 0) {
                            permissionSession.recordSimilarGrants(grantScope, similarPermissionIds);
                        } else {
                            permissionSession.recordGrant(grantScope, sessionGrantFor(operation));
                        }
                    }
                    recordAutomodeDenial(`parent-${approval}`);
                    if (approval === "allow" || approval === "allow-session") {
                        return allowShell("human-approved");
                    }
                    return blockShell("Permissions: Bash was denied by parent approval.");
                } finally {
                    if (bashWait) pi.events.emit("pidev:bash_gate_resolved", bashWait);
                }
            }
        }
        if (!ctx.hasUI) {
            recordAutomodeDenial("blocked-no-ui");
            return blockShell(
                reviewedAudit
                    ? `Permissions: Automode denied Bash: ${reviewedAudit.rationale}`
                    : "Permissions: approval is required, but the current run mode cannot prompt.",
            );
        }

        if (bashWait) pi.events.emit("pidev:bash_gate", bashWait);
        try {
            const grant = sessionGrantFor(operation);
            const grantTarget = grant.matcher.directory ?? grant.matcher.resource;
            const sessionLabel =
                similarPermissionIds.length > 0
                    ? "Allow similar commands this session"
                    : grantTarget === undefined
                      ? "Allow for this session"
                      : `Allow ${grantTarget} for this session`;
            const choices = commitGate ? ["Allow", "Deny"] : ["Allow", sessionLabel, "Deny"];
            const parts = permissionRequestParts(operation, similarFamilies);
            if (!commitGate && similarPermissionIds.length === 0) {
                if (grant.matcher.directory !== undefined) {
                    parts.details.push(
                        `Session approval covers files under ${grant.matcher.directory}.`,
                    );
                } else if (grant.matcher.resource !== undefined) {
                    parts.details.push(`Session approval covers only ${grant.matcher.resource}.`);
                }
            }
            const title =
                operation.command === undefined
                    ? "Allow this action?"
                    : "Allow this shell command?";
            const queuePosition = await permissionPromptPosition(event, ctx, prepared);
            const choice = await askPermission(
                ctx,
                {
                    title,
                    ...parts,
                    ...(reviewedAudit ? { rationale: reviewedAudit.rationale } : {}),
                    choices,
                    ...(queuePosition === undefined ? {} : { queuePosition }),
                    fallbackTitle: formatPermissionRequest({
                        title,
                        ...parts,
                        ...(reviewedAudit ? { rationale: reviewedAudit.rationale } : {}),
                    }),
                },
                {
                    signal: AbortSignal.any([
                        authorizationOwner.signal,
                        ...(ctx.signal ? [ctx.signal] : []),
                    ]),
                },
            );
            promptedPermissionCalls.add(event.toolCallId);
            if (choice === "Allow") {
                recordAutomodeDenial("allow-once");
                await recordSiblingDecision(event, ctx, operation, "allow");
                return allowShell("human-approved");
            }
            if (choice === sessionLabel) {
                recordAutomodeDenial("allow-session");
                if (grantScope !== undefined) {
                    if (similarPermissionIds.length > 0) {
                        permissionSession.recordSimilarGrants(grantScope, similarPermissionIds);
                    } else {
                        permissionSession.recordGrant(grantScope, grant);
                    }
                }
                return allowShell("human-approved");
            }
            recordAutomodeDenial("deny");
            await recordSiblingDecision(event, ctx, operation, "deny");
            return blockShell("Permissions: operation was denied by the user.");
        } finally {
            if (bashWait) pi.events.emit("pidev:bash_gate_resolved", bashWait);
        }
    });
}
