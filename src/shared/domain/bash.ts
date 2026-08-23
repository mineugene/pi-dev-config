/** Pure Bash authorization policy. Parsing lives in infra/bash-parser.ts. */

import {
    type BashGateRedirectRule,
    type BashGateRule,
    type BashShellConstruct,
    DEFAULT_BASH_ALLOW_RULES,
    DEFAULT_BASH_PROTECTED_RULES,
    NETWORK_WRITE_PROCESS,
    type OneOrMany,
    PROCESS,
} from "./bash-rules.ts";
import type { PermissionDecision, PermissionEffect } from "./permissions.ts";

export type {
    BashGateConfig,
    BashGateRedirectRule,
    BashGateRule,
    BashShellConstruct,
    OneOrMany,
} from "./bash-rules.ts";
export {
    BASH_GATE_REDIRECT_RULES,
    BASH_SHELL_CONSTRUCTS,
    DEFAULT_BASH_ALLOW_RULES,
    DEFAULT_BASH_GATE_RULES,
    DEFAULT_BASH_PROTECTED_RULES,
    resolveBashAllowRules,
} from "./bash-rules.ts";

export interface BashSimpleCommand {
    name?: string;
    subcommand?: string;
    argv: string[];
    flags: string[];
}

export interface BashRedirect {
    operator: string;
    target?: string;
}

export interface BashFacts {
    /** Original expression, used only to keep dynamic session permissions narrow. */
    text: string;
    commands: BashSimpleCommand[];
    redirects: BashRedirect[];
    pathCandidates: string[];
    constructs: BashShellConstruct[];
    hasPipe: boolean;
    hasParseError: boolean;
}

/** Permission-relevant facts derived from BashFacts without reparsing shell text. */
export interface BashAnalysis {
    readonly effects: ReadonlySet<PermissionEffect>;
    readonly unknown: boolean;
}

export interface BashPolicy {
    protectedRules: readonly BashGateRule[];
    configuredProtectedRules: readonly BashGateRule[];
    allowRules: readonly BashGateRule[];
}

function isSafeCommitSetup(command: BashSimpleCommand): boolean {
    const name = normalizeToken(command.name);
    if (name === "cd") {
        const args = command.argv.slice(1);
        return args.length <= 1 && args.every((arg) => !arg.startsWith("-"));
    }
    if (name === "set") {
        const args = command.argv.slice(1);
        if (args.length === 0) return true;
        if (args[0] === "-o") return args.length === 2 && args[1] === "pipefail";
        return args.length === 1 && /^-[euo]+$/u.test(args[0] ?? "");
    }
    return false;
}

/**
 * True when the whole expression is the commit workflow an explicit `/commit`
 * invocation covers: safe `cd`/`set` setup, the skill's read-only Git inspection,
 * `git add`, `git restore --staged`, `git commit` (without `--amend`), and
 * `git switch -c`. Any other command, pipe, redirect, or shell construct excludes it.
 */
export function isCommitWorkflow(facts: BashFacts): boolean {
    if (
        facts.commands.length === 0 ||
        facts.hasParseError ||
        facts.hasPipe ||
        facts.constructs.length > 0 ||
        facts.redirects.some((redirect) => redirect.target !== "/dev/null")
    ) {
        return false;
    }
    return facts.commands.every((command) => {
        if (isSafeCommitSetup(command)) return true;
        if (command.name !== "git") return false;
        if (command.subcommand === "add") return true;
        if (command.subcommand === "commit") return !command.flags.includes("--amend");
        if (command.subcommand === "switch") {
            return command.flags.includes("-c") || command.flags.includes("--create");
        }
        if (command.subcommand === "restore") {
            return (
                command.flags.some(
                    (flag) => flagMatches(flag, "--staged", false) || flagMatches(flag, "-S", true),
                ) && matchingCommandRules(command, DEFAULT_BASH_PROTECTED_RULES).length === 0
            );
        }
        if (command.subcommand === "status" || command.subcommand === "diff") {
            return matchingCommandRules(command, DEFAULT_BASH_PROTECTED_RULES).length === 0;
        }
        if (command.subcommand === "branch") return readOnlyGitBranch(command);
        if (command.subcommand === "config") return readOnlyGitConfig(command);
        return false;
    });
}

/** The argv verb after `git`, skipping global flags such as `-C <dir>`. */
function gitVerb(argv: readonly string[]): string | undefined {
    let index = 1;
    while (index < argv.length) {
        const token = argv[index];
        if (token === undefined || !token.startsWith("-")) return token;
        if (token === "-C" || token === "-c") index++;
        index++;
    }
    return undefined;
}

/**
 * True when any parsed command in the expression is `git commit`, including
 * `--amend` and commands chained after other work.
 */
export function hasGitCommitCommand(facts: BashFacts): boolean {
    return facts.commands.some(
        (command) => command.name === "git" && gitVerb(command.argv) === "commit",
    );
}

export interface BashGateMatch {
    label: string;
    source: "builtin" | "configured" | "allowlist";
    rule: BashGateRule;
    reason?: string;
    permissionId: string;
}

export interface BashPermissionScope {
    kind: "protected" | "unknown";
    ids: string[];
}

export type BashAuthorization =
    | { decision: "allow"; source: "allowlist"; matched: BashGateMatch[] }
    | {
          decision: "prompt";
          source: "protected" | "unknown";
          matched: BashGateMatch[];
          reasons: string[];
          scope: BashPermissionScope;
      };

function normalizeToken(value?: string): string | undefined {
    return value?.toLowerCase();
}

function asArray<T>(value?: OneOrMany<T>): T[] {
    return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

function isDangerousRedirect(operator: string, target?: string): boolean {
    if (!operator.includes(">") || operator.includes("<<<") || operator.includes("<&")) {
        return false;
    }
    const normalizedTarget = target?.trim();
    if (operator.includes(">&")) {
        return Boolean(
            normalizedTarget &&
                normalizedTarget !== "/dev/null" &&
                !/^(?:\d+|-)$/u.test(normalizedTarget),
        );
    }
    return normalizedTarget !== "/dev/null";
}

function matchesRedirectRule(facts: BashFacts, rule: BashGateRedirectRule): boolean {
    return facts.redirects.some((redirect) => {
        if (!isDangerousRedirect(redirect.operator, redirect.target)) return false;
        return (
            rule === "any-write" ||
            (rule === "append"
                ? redirect.operator.includes(">>")
                : !redirect.operator.includes(">>"))
        );
    });
}

function flagMatches(actual: string, expected: string, clusteredShortFlags: boolean): boolean {
    // CLI flags are case-sensitive even though command and subcommand names are normalized.
    if (actual === expected) return true;
    if (expected.startsWith("--")) return actual.startsWith(`${expected}=`);
    if (/^-[a-z]$/i.test(expected) && !actual.startsWith("--")) {
        return (
            actual.startsWith(expected) ||
            (clusteredShortFlags &&
                /^-[a-z]+$/i.test(actual) &&
                actual.slice(1).includes(expected.slice(1)))
        );
    }
    return false;
}

function commandSubcommand(command: BashSimpleCommand): string | undefined {
    const name = normalizeToken(command.name);
    if (name !== "git") return normalizeToken(command.subcommand);

    let index = 1;
    while (command.argv[index] === "-C") index += 2;
    return normalizeToken(command.argv[index]);
}

/** Stable family key for unknown commands; flags and file-like operands are not subcommands. */
function unknownSubcommand(command: BashSimpleCommand): string | undefined {
    const name = normalizeToken(command.name);
    if (name === "git") return commandSubcommand(command);
    const first = command.argv[1];
    return first && /^[a-z][a-z0-9_-]*$/i.test(first) ? normalizeToken(first) : undefined;
}

function matchCommandRule(command: BashSimpleCommand, rule: BashGateRule): string | undefined {
    const name = normalizeToken(command.name);
    const commands = asArray(rule.cmd)
        .map(normalizeToken)
        .filter((token): token is string => token !== undefined);
    const subcommands = asArray(rule.subcommands)
        .map(normalizeToken)
        .filter((token): token is string => token !== undefined);
    const flags = asArray(rule.flagAny);
    if (commands.length > 0 && (!name || !commands.includes(name))) return undefined;
    if (
        rule.args &&
        !rule.args.every(
            (arg, index) => normalizeToken(command.argv[index + 1]) === normalizeToken(arg),
        )
    )
        return undefined;

    const effectiveSubcommand =
        name === "service" ? normalizeToken(command.argv.at(-1)) : commandSubcommand(command);
    if (
        subcommands.length > 0 &&
        (!effectiveSubcommand || !subcommands.includes(effectiveSubcommand))
    )
        return undefined;

    const matchedFlag = flags.find((flag) =>
        command.flags.some((actual) =>
            flagMatches(actual, flag, rule.clusteredShortFlags === true),
        ),
    );
    if (flags.length > 0 && !matchedFlag) return undefined;
    if (name === "git" && effectiveSubcommand === "branch" && matchedFlag) return "git branch -d";
    if (rule.args && name) return [name, ...rule.args].join(" ");
    if (effectiveSubcommand && subcommands.length > 0) return `${name} ${effectiveSubcommand}`;
    if (matchedFlag && name) return `${name} ${matchedFlag}`;
    return name;
}

function hasCommandConstraint(rule: BashGateRule): boolean {
    return (
        rule.cmd !== undefined ||
        rule.subcommands !== undefined ||
        rule.args !== undefined ||
        rule.flagAny !== undefined
    );
}

function matchRuleAgainstFacts(facts: BashFacts, rule: BashGateRule): string[] {
    if (rule.redirects && !matchesRedirectRule(facts, rule.redirects)) return [];
    const constructs = asArray(rule.constructAny);
    const matchedConstruct = constructs.find((construct) => facts.constructs.includes(construct));
    if (constructs.length > 0 && !matchedConstruct) return [];

    if (!hasCommandConstraint(rule)) {
        if (matchedConstruct) return [`construct:${matchedConstruct}`];
        if (!rule.redirects) return [];
        return [
            facts.redirects.some((redirect) => redirect.operator.includes(">>"))
                ? "redirect:>>"
                : "redirect:>",
        ];
    }
    return [
        ...new Set(
            facts.commands
                .map((command) => matchCommandRule(command, rule))
                .filter((label): label is string => label !== undefined),
        ),
    ];
}

function ruleIdentity(rule: BashGateRule): string {
    return JSON.stringify({
        cmd: rule.cmd,
        subcommands: rule.subcommands,
        args: rule.args,
        flagAny: rule.flagAny,
        clusteredShortFlags: rule.clusteredShortFlags,
        redirects: rule.redirects,
        constructAny: rule.constructAny,
        sessionScope: rule.sessionScope,
    });
}

function rulePermissionId(rule: BashGateRule, source: BashGateMatch["source"]): string {
    const identity = ruleIdentity(rule);
    if (source === "configured") return `configured:${rule.id ?? "rule"}:${identity}`;
    return rule.id ?? `${source}:${identity}`;
}

function matchesForRules(
    facts: BashFacts,
    rules: readonly BashGateRule[],
    source: BashGateMatch["source"],
): BashGateMatch[] {
    const matches: BashGateMatch[] = [];
    for (const rule of rules) {
        for (const label of matchRuleAgainstFacts(facts, rule)) {
            const permissionId = rulePermissionId(rule, source);
            if (
                matches.some(
                    (match) => match.label === label && match.permissionId === permissionId,
                )
            )
                continue;
            matches.push({
                label,
                source,
                rule,
                ...(rule.reason === undefined ? {} : { reason: rule.reason }),
                permissionId,
            });
        }
    }
    return matches;
}

/** Matches protected rules, preserving configured-rule precedence for legacy callers. */
export function matchRules(
    facts: BashFacts,
    configuredRules: BashGateRule[],
    builtinRules: BashGateRule[],
): BashGateMatch[] {
    return [
        ...matchesForRules(facts, configuredRules, "configured"),
        ...matchesForRules(facts, builtinRules, "builtin"),
    ];
}

function commandMatchesAnyRule(
    command: BashSimpleCommand,
    rules: readonly BashGateRule[],
): boolean {
    return rules.some(
        (rule) => hasCommandConstraint(rule) && matchCommandRule(command, rule) !== undefined,
    );
}

const GIT_BRANCH_MUTATING_FLAGS = [
    "-d",
    "-D",
    "--delete",
    "--no-delete",
    "-m",
    "-M",
    "--move",
    "--no-move",
    "-c",
    "-C",
    "--copy",
    "--no-copy",
    "-f",
    "--force",
    "--edit-description",
    "--no-edit-description",
    "-t",
    "--track",
    "--no-track",
    "-u",
    "--set-upstream-to",
    "--unset-upstream",
    "--create-reflog",
    "--no-create-reflog",
    "--recurse-submodules",
    "--no-recurse-submodules",
] as const;
const GIT_BRANCH_LIST_FLAGS = [
    "-a",
    "--all",
    "-r",
    "--remotes",
    "-l",
    "--list",
    "--no-list",
    "-v",
    "--verbose",
    "--no-verbose",
    "--show-current",
    "--no-show-current",
    "--contains",
    "--no-contains",
    "--merged",
    "--no-merged",
    "--points-at",
    "--no-points-at",
    "--column",
    "--no-column",
    "--sort",
    "--no-sort",
    "--format",
    "--no-format",
] as const;
const GIT_BRANCH_NEUTRAL_FLAGS = [
    "--color",
    "--no-color",
    "-i",
    "--ignore-case",
    "--no-ignore-case",
    "--abbrev",
    "--no-abbrev",
    "--omit-empty",
    "--no-omit-empty",
    "-q",
    "--quiet",
    "--no-quiet",
    "-h",
    "--help",
] as const;

const GIT_CONFIG_MUTATING_FLAGS = [
    "--add",
    "--replace-all",
    "--unset",
    "--unset-all",
    "--rename-section",
    "--remove-section",
    "-e",
    "--edit",
] as const;
const GIT_CONFIG_READ_FLAGS = [
    "-l",
    "--list",
    "--get",
    "--get-all",
    "--get-regexp",
    "--get-urlmatch",
    "--get-color",
    "--get-colorbool",
] as const;
const GIT_CONFIG_NEUTRAL_FLAGS = [
    "--global",
    "--no-global",
    "--system",
    "--no-system",
    "--local",
    "--no-local",
    "--worktree",
    "--no-worktree",
    "-f",
    "--file",
    "--no-file",
    "--blob",
    "--no-blob",
    "-t",
    "--type",
    "--no-type",
    "--bool",
    "--int",
    "--bool-or-int",
    "--bool-or-str",
    "--path",
    "--expiry-date",
    "-z",
    "--null",
    "--no-null",
    "--name-only",
    "--no-name-only",
    "--show-origin",
    "--no-show-origin",
    "--show-scope",
    "--no-show-scope",
    "--show-names",
    "--no-show-names",
    "--fixed-value",
    "--no-fixed-value",
    "--default",
    "--no-default",
    "--all",
    "--no-all",
    "--regexp",
    "--no-regexp",
    "--value",
    "--no-value",
    "--url",
    "--no-url",
    "--includes",
    "--no-includes",
    "-h",
    "--help",
] as const;
const GIT_CONFIG_VALUE_FLAGS = [
    "-f",
    "--file",
    "--blob",
    "-t",
    "--type",
    "--default",
    "--value",
    "--url",
] as const;
const GIT_CONFIG_READ_ACTIONS = new Set(["get", "list"]);
const GIT_CONFIG_MUTATING_ACTIONS = new Set([
    "set",
    "unset",
    "rename-section",
    "remove-section",
    "edit",
]);

function matchesAnyFlag(token: string, flags: readonly string[]): boolean {
    return flags.some((flag) => flagMatches(token, flag, true));
}

function gitArgumentsAfterSubcommand(command: BashSimpleCommand): string[] {
    let index = 1;
    while (command.argv[index] === "-C") index += 2;
    return command.argv.slice(index + 1);
}

function readOnlyGitBranch(command: BashSimpleCommand): boolean {
    const args = gitArgumentsAfterSubcommand(command);
    if (args.some((arg) => matchesAnyFlag(arg, GIT_BRANCH_MUTATING_FLAGS))) return false;

    const knownFlags = [...GIT_BRANCH_LIST_FLAGS, ...GIT_BRANCH_NEUTRAL_FLAGS];
    if (args.some((arg) => arg.startsWith("-") && !matchesAnyFlag(arg, knownFlags))) return false;

    const operands = args.filter((arg) => !arg.startsWith("-"));
    return operands.length === 0 || args.some((arg) => matchesAnyFlag(arg, GIT_BRANCH_LIST_FLAGS));
}

function readOnlyGitConfig(command: BashSimpleCommand): boolean {
    const args = gitArgumentsAfterSubcommand(command);
    if (args.some((arg) => matchesAnyFlag(arg, GIT_CONFIG_MUTATING_FLAGS))) return false;

    const knownFlags = [...GIT_CONFIG_READ_FLAGS, ...GIT_CONFIG_NEUTRAL_FLAGS];
    if (args.some((arg) => arg.startsWith("-") && !matchesAnyFlag(arg, knownFlags))) return false;

    const operands: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === undefined) continue;
        if (GIT_CONFIG_VALUE_FLAGS.includes(arg as (typeof GIT_CONFIG_VALUE_FLAGS)[number])) {
            index += 1;
        } else if (!arg.startsWith("-")) {
            operands.push(arg);
        }
    }

    const action = operands[0]?.toLowerCase();
    if (action && GIT_CONFIG_MUTATING_ACTIONS.has(action)) return false;
    if (action && GIT_CONFIG_READ_ACTIONS.has(action)) return true;
    if (args.some((arg) => matchesAnyFlag(arg, GIT_CONFIG_READ_FLAGS))) return true;
    return operands.length <= 1;
}

function isReadOnlyGitBranchOrConfig(command: BashSimpleCommand): boolean {
    if (normalizeToken(command.name) !== "git") return false;
    const subcommand = commandSubcommand(command);
    if (subcommand === "branch") return readOnlyGitBranch(command);
    if (subcommand === "config") return readOnlyGitConfig(command);
    return false;
}

function commandAllowed(command: BashSimpleCommand, allowRules: readonly BashGateRule[]): boolean {
    const executable = command.argv[0];
    return Boolean(
        executable &&
            !executable.includes("/") &&
            (commandMatchesAnyRule(command, allowRules) || isReadOnlyGitBranchOrConfig(command)),
    );
}

function everyCommandAllowed(facts: BashFacts, allowRules: readonly BashGateRule[]): boolean {
    return (
        !facts.hasParseError &&
        facts.commands.length > 0 &&
        facts.commands.every((command) => commandAllowed(command, allowRules))
    );
}

interface CommandEffects {
    effects: PermissionEffect[];
    known: boolean;
}

function matchingCommandRules(
    command: BashSimpleCommand,
    rules: readonly BashGateRule[],
): BashGateRule[] {
    return rules.filter(
        (rule) => hasCommandConstraint(rule) && matchCommandRule(command, rule) !== undefined,
    );
}

function hasFlag(command: BashSimpleCommand, flags: readonly string[]): boolean {
    return command.argv.slice(1).some((arg) => {
        const normalized = arg.toLowerCase();
        return flags.some(
            (flag) =>
                normalized === flag ||
                normalized.startsWith(`${flag}=`) ||
                (flag.startsWith("-") && !flag.startsWith("--") && normalized.startsWith(flag)),
        );
    });
}

const MUTATING_HTTP_METHODS = new Set(["post", "put", "patch", "delete"]);

function curlWrites(command: BashSimpleCommand): boolean {
    if (
        hasFlag(command, [
            "-d",
            "--data",
            "--form",
            "--upload-file",
            "-o",
            "--output",
            "--remote-name",
        ]) ||
        command.argv.slice(1).some((arg) => arg.startsWith("-F") || arg.startsWith("-T"))
    )
        return true;

    return command.argv.slice(1).some((arg, index, args) => {
        const normalized = arg.toLowerCase();
        if (normalized === "-x" || normalized === "--request") {
            return MUTATING_HTTP_METHODS.has(args[index + 1]?.toLowerCase() ?? "");
        }
        const method = normalized.match(/^(?:-x|--request=)(.+)$/u)?.[1];
        return method !== undefined && MUTATING_HTTP_METHODS.has(method);
    });
}

function classifyBashCommand(
    command: BashSimpleCommand,
    allowRules: readonly BashGateRule[],
): CommandEffects {
    const name = normalizeToken(command.name);
    const executable = command.argv[0];
    if (!name || !executable) return { effects: [...PROCESS], known: false };

    const executableIsTrusted = !executable.includes("/") && !executable.includes("$");
    if (name === "curl") {
        return {
            effects: curlWrites(command) ? [...NETWORK_WRITE_PROCESS] : ["network", "process"],
            known: executableIsTrusted,
        };
    }
    if (name === "wget") {
        return { effects: [...NETWORK_WRITE_PROCESS], known: executableIsTrusted };
    }

    const allowMatches = matchingCommandRules(command, allowRules);
    const protectedMatches = matchingCommandRules(command, DEFAULT_BASH_PROTECTED_RULES);
    const readOnlyGit = isReadOnlyGitBranchOrConfig(command);
    const effects = new Set<PermissionEffect>(PROCESS);
    if (readOnlyGit) effects.add("read");
    for (const rule of allowMatches) {
        for (const effect of rule.effects ?? PROCESS) effects.add(effect);
    }
    return {
        effects: [...effects],
        known:
            executableIsTrusted &&
            (readOnlyGit || allowMatches.length > 0 || protectedMatches.length > 0),
    };
}

function applyProtectedRuleEffects(facts: BashFacts, effects: Set<PermissionEffect>): boolean {
    let ambiguous = false;
    for (const match of matchesForRules(facts, DEFAULT_BASH_PROTECTED_RULES, "builtin")) {
        for (const effect of match.rule.effects ?? PROCESS) effects.add(effect);
        ambiguous ||= match.rule.ambiguous === true;
    }
    return ambiguous;
}

/** Derive stable effects from parsed Bash facts. Unknown syntax remains approval-gated. */
export function analyzeBashFacts(
    facts: BashFacts,
    allowRules: readonly BashGateRule[] = DEFAULT_BASH_ALLOW_RULES,
): BashAnalysis {
    const effects = new Set<PermissionEffect>();
    let unknown = facts.hasParseError || facts.constructs.length > 0 || facts.commands.length === 0;

    for (const command of facts.commands) {
        const classification = classifyBashCommand(command, allowRules);
        for (const effect of classification.effects) effects.add(effect);
        unknown ||= !classification.known;
    }
    unknown ||= applyProtectedRuleEffects(facts, effects);

    return { effects, unknown };
}

const CATASTROPHIC_COMMANDS = new Set(["mkfs"]);

function isCatastrophicCommand(command: BashSimpleCommand): boolean {
    const name = normalizeToken(command.name);
    if (!name) return false;
    if (CATASTROPHIC_COMMANDS.has(name) || name.startsWith("mkfs.")) return true;
    if (
        (name === "rm" || name === "rmdir") &&
        command.argv.slice(1).some((arg) => arg === "/" || arg === "/*")
    ) {
        return true;
    }
    return (
        name === "dd" &&
        command.argv.some((arg) => arg.startsWith("of=/dev/") && arg !== "of=/dev/null")
    );
}

/** Bash-only hard and configured protections layered over generic policy. */
export function bashGuardDecision(
    facts: BashFacts,
    configuredRules: readonly BashGateRule[],
    allowRules: readonly BashGateRule[] = DEFAULT_BASH_ALLOW_RULES,
): PermissionDecision {
    if (facts.commands.some(isCatastrophicCommand)) return "deny";
    if (analyzeBashFacts(facts, allowRules).unknown) return "ask";
    return matchRules(facts, [...configuredRules], []).length > 0 ? "ask" : "allow";
}

function contextualPermissionId(match: BashGateMatch, facts: BashFacts): string {
    switch (match.rule.sessionScope) {
        case "command": {
            const commands = facts.commands
                .filter((command) => matchCommandRule(command, match.rule) === match.label)
                .map((command) => command.argv);
            return JSON.stringify({ id: match.permissionId, commands });
        }
        case "command-names":
            return JSON.stringify({
                id: match.permissionId,
                redirects: [
                    ...new Set(
                        facts.redirects
                            .filter((redirect) =>
                                isDangerousRedirect(redirect.operator, redirect.target),
                            )
                            .map((redirect) =>
                                redirect.operator.includes(">>") ? "append" : "truncate",
                            ),
                    ),
                ],
                commands: facts.commands.map((command) => normalizeToken(command.name)),
            });
        case "expression":
            return JSON.stringify({ id: match.permissionId, expression: facts.text.trim() });
        default:
            return match.permissionId;
    }
}

function unknownPermissionIds(
    facts: BashFacts,
    protectedMatches: readonly BashGateMatch[],
    allowRules: readonly BashGateRule[],
): string[] {
    const ids = facts.commands
        .filter(
            (command) =>
                !protectedMatches.some(
                    (match) =>
                        hasCommandConstraint(match.rule) &&
                        matchCommandRule(command, match.rule) === match.label,
                ) && !commandAllowed(command, allowRules),
        )
        .map((command) => {
            const executable = normalizeToken(command.argv[0]) ?? "unparsed";
            const subcommand = unknownSubcommand(command);
            return subcommand
                ? `command.unknown:${executable}:${subcommand}`
                : `command.unknown:${executable}`;
        });
    if (facts.hasParseError) {
        ids.push("command.unknown:parse-error", `command.unknown-expression:${facts.text.trim()}`);
    } else if (facts.commands.length === 0) {
        ids.push(`command.unknown-expression:${facts.text.trim()}`);
    }
    return [...new Set(ids)].sort();
}

/** Protected rules win. A compound expression runs only when every command is allowlisted. */
export function authorizeBashFacts(facts: BashFacts, policy: BashPolicy): BashAuthorization {
    const protectedMatches = [
        ...matchesForRules(facts, policy.configuredProtectedRules, "configured"),
        ...matchesForRules(facts, policy.protectedRules, "builtin"),
    ];
    const unknownIds = unknownPermissionIds(facts, protectedMatches, policy.allowRules);
    if (protectedMatches.length > 0) {
        const scopeIds = [
            ...new Set([
                ...protectedMatches.map((match) => contextualPermissionId(match, facts)),
                ...unknownIds,
            ]),
        ].sort();
        const reasons = protectedMatches.map(
            (match) => match.reason ?? "This command may change project or system state.",
        );
        if (unknownIds.length > 0) {
            reasons.push("Part of this command is not in the routine command allowlist.");
        }
        return {
            decision: "prompt",
            source: "protected",
            matched: protectedMatches,
            reasons: [...new Set(reasons)],
            scope: { kind: "protected", ids: scopeIds },
        };
    }
    if (everyCommandAllowed(facts, policy.allowRules)) {
        return {
            decision: "allow",
            source: "allowlist",
            matched: matchesForRules(facts, policy.allowRules, "allowlist"),
        };
    }
    return {
        decision: "prompt",
        source: "unknown",
        matched: [],
        reasons: ["This command is not in the routine command allowlist."],
        scope: { kind: "unknown", ids: unknownIds },
    };
}
