/**
 * Feature registry: the single source of truth for what ships and where it runs.
 *
 * `index.ts` iterates this to register everything; `EXTENSION_NAMES` (the valid
 * `disable` values) is derived from it. Order matters within a tier and is
 * preserved on registration: secretGuard first so its gate runs ahead of other
 * tool_call handlers, permissions before rtk so approval sees the command the model
 * wrote, paste before vim (they share the editor slot). Each entry adapts a
 * feature's own register signature, so adding a feature is one line here plus its
 * files — no change to index.ts or the config loader.
 */

import registerAtMentionContext from "./at-mention-context/adapters/index.ts";
import registerAutoCompact from "./auto-compact/adapters/auto-compact.ts";
import registerAutoMode from "./automode/adapters/index.ts";
import registerBashClock from "./bash-clock/adapters/bash-clock.ts";
import registerCaveman from "./caveman/adapters/caveman.ts";
import registerCheckpoints from "./checkpoints/adapters/checkpoints.ts";
import registerCommitSign from "./commit-sign/adapters/commit-sign.ts";
import registerContextAudit from "./context-audit/adapters/context-audit.ts";
import registerEdit from "./edit/adapters/edit.ts";
import type { Feature } from "./feature.ts";
import registerFileMention from "./file-mention/adapters/file-mention.ts";
import registerGraphify from "./graphify/adapters/graphify.ts";
import registerHelp from "./help/adapters/help.ts";
import registerInlineReferences from "./inline-references/adapters/index.ts";
import registerLazyTools from "./lazy-tools/adapters/lazy-tools.ts";
import registerMarkdownViewer from "./markdown-viewer/adapters/markdown-viewer.ts";
import registerNotifications from "./notifications/adapters/notifications.ts";
import registerPaste from "./paste/adapters/paste.ts";
import registerPermissions from "./permissions/adapters/permissions.ts";
import registerPonytail from "./ponytail/adapters/ponytail.ts";
import registerPrGuard from "./pr-guard/adapters/pr-guard.ts";
import registerPromptNormalization from "./prompt-normalization/adapters/prompt-normalization.ts";
import registerPromptSlim from "./prompt-slim/adapters/prompt-slim.ts";
import { registerAskUserQuestionTool } from "./question/adapters/ask-user-question.ts";
import registerRead from "./read/adapters/read.ts";
import registerRouting from "./routing/adapters/routing.ts";
import registerRtk from "./rtk/adapters/rtk.ts";
import registerSearch from "./search/adapters/search.ts";
import registerSecretGuard from "./secret-guard/adapters/secret-guard.ts";
import registerSessionTracker from "./session-tracker/adapters/session-tracker.ts";
import registerShellPreference from "./shell-preference/adapters/shell-preference.ts";
import registerStatusline from "./statusline/adapters/statusline.ts";
import registerSubagents from "./subagents/index.ts";
import registerTimer from "./timer/adapters/timer.ts";
import registerTmuxFocusCursor from "./tmux-focus-cursor/adapters/tmux-focus-cursor.ts";
import registerTodo from "./todo/adapters/todo.ts";
import registerTokenCount from "./token-count/adapters/index.ts";
import registerToolPreference from "./tool-preference/adapters/tool-preference.ts";
import registerTurnUsage from "./turn-usage/adapters/turn-usage.ts";
import registerUsageDashboard from "./usage-dashboard/adapters/usage-dashboard.ts";
import registerVim from "./vim/adapters/vim.ts";
import registerWeb from "./web/adapters/index.ts";
import registerWorkingIndicator from "./working-indicator/adapters/working-indicator.ts";

export const FEATURES: readonly Feature[] = [
    // core: child-safe functionality for every mode, including `-p` and subagents.
    {
        name: "secretGuard",
        tier: "core",
        register: (pi, ctx) => registerSecretGuard(pi, ctx.config),
    },
    { name: "read", tier: "core", register: (pi, ctx) => registerRead(pi, ctx.config) },
    { name: "edit", tier: "core", register: (pi) => registerEdit(pi) },
    { name: "search", tier: "core", register: (pi) => registerSearch(pi) },
    { name: "web", tier: "core", register: (pi, ctx) => registerWeb(pi, ctx.config) },
    { name: "prGuard", tier: "core", register: (pi) => registerPrGuard(pi) },
    // Before permissions so its returned prompt observes the rewritten Bash snippet.
    {
        name: "shellPreference",
        tier: "core",
        register: (pi) => registerShellPreference(pi),
    },
    { name: "toolPreference", tier: "core", register: (pi) => registerToolPreference(pi) },
    {
        name: "autoMode",
        tier: "core",
        register: (pi, ctx) => {
            registerAutoMode(pi, ctx.config);
        },
    },
    {
        name: "permissions",
        tier: "core",
        register: (pi, ctx) => registerPermissions(pi, ctx.config),
    },
    { name: "rtk", tier: "core", register: (pi) => registerRtk(pi) },
    {
        name: "graphify",
        tier: "core",
        register: (pi, ctx) => registerGraphify(pi, ctx.config),
    },
    {
        name: "promptSlim",
        tier: "core",
        register: (pi, ctx) => registerPromptSlim(pi, ctx.config),
    },

    // session: full sessions only (not subagent children); still headless-safe.
    // todo and routing run before autoCompact: its policy reads the to-do list and
    // settled routing reviews run before compaction can drop the draft.
    { name: "todo", tier: "session", register: (pi) => registerTodo(pi) },
    {
        name: "routing",
        tier: "session",
        register: (pi, ctx) => registerRouting(pi, ctx.config),
    },
    {
        name: "autoCompact",
        tier: "session",
        register: (pi, ctx) => registerAutoCompact(pi, ctx.config),
    },
    { name: "caveman", tier: "session", register: (pi) => registerCaveman(pi) },
    { name: "ponytail", tier: "session", register: (pi) => registerPonytail(pi) },
    { name: "help", tier: "session", register: (pi) => registerHelp(pi) },
    {
        name: "commitSign",
        tier: "session",
        register: (pi, ctx) => registerCommitSign(pi, ctx.config),
    },
    {
        name: "checkpoints",
        tier: "session",
        register: (pi, ctx) => registerCheckpoints(pi, ctx.config),
    },
    {
        name: "promptNormalization",
        tier: "session",
        register: (pi) => registerPromptNormalization(pi),
    },
    { name: "atMentionContext", tier: "session", register: (pi) => registerAtMentionContext(pi) },
    { name: "inlineReferences", tier: "session", register: (pi) => registerInlineReferences(pi) },
    {
        name: "sessionTracker",
        tier: "session",
        register: (pi, ctx) => registerSessionTracker(pi, { configRef: ctx.config }),
    },

    // interactive: UI features; skipped under `-p` / `--print`.
    {
        name: "subagents",
        tier: "interactive",
        register: (pi, ctx) => registerSubagents(pi, ctx.config),
    },
    { name: "question", tier: "interactive", register: (pi) => registerAskUserQuestionTool(pi) },
    {
        name: "timer",
        tier: "interactive",
        register: (pi, ctx) => registerTimer(pi, ctx.config),
    },
    {
        name: "workingIndicator",
        tier: "interactive",
        register: (pi) => registerWorkingIndicator(pi),
    },
    {
        name: "notifications",
        tier: "interactive",
        register: (pi, ctx) => registerNotifications(pi, ctx.config),
    },
    { name: "tokenCount", tier: "interactive", register: (pi) => registerTokenCount(pi) },
    { name: "bashClock", tier: "interactive", register: (pi) => registerBashClock(pi) },
    { name: "turnUsage", tier: "interactive", register: (pi) => registerTurnUsage(pi) },
    { name: "usageDashboard", tier: "interactive", register: (pi) => registerUsageDashboard(pi) },
    { name: "fileMention", tier: "interactive", register: (pi) => registerFileMention(pi) },
    {
        name: "markdownViewer",
        tier: "interactive",
        register: (pi) => registerMarkdownViewer(pi),
    },
    {
        name: "statusline",
        tier: "interactive",
        register: (pi, ctx) => registerStatusline(pi, ctx.config),
    },
    {
        name: "paste",
        tier: "interactive",
        register: (pi, ctx) =>
            registerPaste(
                pi,
                () => ctx.isFeatureEnabled("vim") && ctx.config.current.vim?.enabled === true,
            ),
    },
    { name: "vim", tier: "interactive", register: (pi, ctx) => registerVim(pi, ctx.config) },
    // After paste/vim so it wraps the final editor in the shared slot.
    {
        name: "tmuxFocusCursor",
        tier: "interactive",
        register: (pi, ctx) => registerTmuxFocusCursor(pi, ctx.config),
    },
    // Must run after optional foreground tools so it can deactivate their schemas once.
    { name: "lazyTools", tier: "session", register: (pi) => registerLazyTools(pi) },
    // Observes the fully chained foreground prompt for /context-audit.
    { name: "contextAudit", tier: "session", register: (pi) => registerContextAudit(pi) },
];

/** Valid `disable` values, derived from the registry so the two never drift. */
export const EXTENSION_NAMES: readonly string[] = FEATURES.map((feature) => feature.name);
