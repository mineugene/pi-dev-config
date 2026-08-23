import type { PermissionEffect } from "./permissions.ts";

export const BASH_SHELL_CONSTRUCTS = [
    "command-substitution",
    "process-substitution",
    "heredoc",
    "path-assignment",
    "dynamic-command-name",
] as const;
export type BashShellConstruct = (typeof BASH_SHELL_CONSTRUCTS)[number];

export type OneOrMany<T> = T | T[];

export const BASH_GATE_REDIRECT_RULES = ["any-write", "append", "truncate"] as const;
export type BashGateRedirectRule = (typeof BASH_GATE_REDIRECT_RULES)[number];

/** All present constraints must match. `id` is an internal authorization identifier. */
export interface BashGateRule {
    id?: string;
    cmd?: OneOrMany<string>;
    subcommands?: OneOrMany<string>;
    /** Required argv prefix after the executable, for nested CLI subcommands. */
    args?: string[];
    flagAny?: OneOrMany<string>;
    /** Treat short options as combinable, for CLIs that support flag clusters. */
    clusteredShortFlags?: boolean;
    redirects?: BashGateRedirectRule;
    constructAny?: OneOrMany<BashShellConstruct>;
    /** Add command context when a stable rule ID alone would authorize unrelated effects. */
    sessionScope?: "rule" | "command" | "command-names" | "expression";
    /** Concise user-facing description of the command's effect. */
    reason?: string;
    /** Built-in normalized-effect metadata. */
    effects?: readonly PermissionEffect[];
    /** A matching built-in rule leaves behaviour too ambiguous to auto-approve. */
    ambiguous?: boolean;
}

export interface BashGateConfig {
    /** Extra protected rules. Project configuration can only make policy stricter. */
    rules?: BashGateRule[];
    /** Extra routine commands trusted by global configuration. */
    allowRules?: BashGateRule[];
}

export const PROCESS = ["process"] as const;
const READ_PROCESS = ["read", "process"] as const;
const WRITE_PROCESS = ["write", "process"] as const;
const DELETE_PROCESS = ["delete", "process"] as const;
const NETWORK_PROCESS = ["network", "process"] as const;
export const NETWORK_WRITE_PROCESS = ["network", "write", "process"] as const;
const PRIVILEGED_PROCESS = ["privileged", "process"] as const;
const PRIVILEGED_WRITE_PROCESS = ["privileged", "write", "process"] as const;
const NETWORK_PRIVILEGED_WRITE_PROCESS = ["network", "privileged", "write", "process"] as const;

function commandRules(
    idPrefix: string,
    commands: readonly string[],
    reason: string,
    effects: readonly PermissionEffect[] = PROCESS,
    ambiguous = false,
): BashGateRule[] {
    return commands.map((cmd) => ({
        id: `${idPrefix}.${cmd}`,
        cmd,
        reason,
        effects,
        ...(ambiguous ? { ambiguous: true } : {}),
    }));
}

function subcommandRules(
    idPrefix: string,
    cmd: OneOrMany<string>,
    subcommands: readonly string[],
    reason: string,
    effects: readonly PermissionEffect[] = PROCESS,
    ambiguous = false,
): BashGateRule[] {
    return subcommands.map((subcommand) => ({
        id: `${idPrefix}.${subcommand}`,
        cmd,
        subcommands: subcommand,
        reason,
        effects,
        ...(ambiguous ? { ambiguous: true } : {}),
    }));
}

export const DEFAULT_BASH_PROTECTED_RULES: BashGateRule[] = [
    {
        id: "filesystem.delete.rm",
        cmd: ["rm", "rmdir"],
        reason: "Deletes files or directories.",
        effects: DELETE_PROCESS,
    },
    {
        id: "filesystem.delete.shred",
        cmd: "shred",
        reason: "Permanently overwrites file contents.",
        effects: DELETE_PROCESS,
    },
    ...commandRules(
        "filesystem.permissions",
        ["chmod", "chown", "chgrp"],
        "Changes file ownership or permissions.",
        WRITE_PROCESS,
        true,
    ),
    ...commandRules(
        "filesystem.modify",
        ["ln", "tee", "truncate", "dd"],
        "Changes files or filesystem links.",
        WRITE_PROCESS,
        true,
    ),
    ...commandRules(
        "host.privilege",
        ["sudo", "su"],
        "Runs with elevated privileges.",
        PRIVILEGED_PROCESS,
    ),
    ...commandRules(
        "host.process.signal",
        ["kill", "pkill", "killall"],
        "Stops or signals running processes.",
        DELETE_PROCESS,
        true,
    ),
    ...commandRules(
        "host.power",
        ["reboot", "shutdown"],
        "Changes the host's power state.",
        PRIVILEGED_PROCESS,
    ),
    ...subcommandRules(
        "git.local",
        "git",
        [
            "pull",
            "merge",
            "rebase",
            "reset",
            "checkout",
            "stash",
            "cherry-pick",
            "revert",
            "tag",
            "init",
            "clone",
        ],
        "Changes Git history or the working tree.",
        WRITE_PROCESS,
        true,
    ).map((rule) => ({
        ...rule,
        ...(["pull", "clone"].includes(String(rule.subcommands))
            ? { effects: NETWORK_WRITE_PROCESS }
            : {}),
        ...(["reset", "checkout", "stash", "tag"].includes(String(rule.subcommands))
            ? { sessionScope: "command" as const }
            : {}),
    })),
    {
        id: "git.restore.worktree",
        cmd: "git",
        subcommands: "restore",
        flagAny: ["--worktree", "-W"],
        clusteredShortFlags: true,
        reason: "Changes files in the Git working tree.",
        effects: WRITE_PROCESS,
        ambiguous: true,
    },
    {
        id: "git.restore.source",
        cmd: "git",
        subcommands: "restore",
        flagAny: ["--source", "-s"],
        clusteredShortFlags: true,
        reason: "Restores Git content from another tree.",
        effects: WRITE_PROCESS,
        ambiguous: true,
    },
    {
        id: "git.commit.amend",
        cmd: "git",
        subcommands: "commit",
        flagAny: "--amend",
        reason: "Rewrites the current Git commit.",
        effects: WRITE_PROCESS,
        ambiguous: true,
    },
    {
        id: "git.output.write",
        cmd: "git",
        flagAny: "--output",
        reason: "Writes Git output to a file.",
        effects: WRITE_PROCESS,
    },
    {
        id: "git.remote.push",
        cmd: "git",
        subcommands: "push",
        reason: "Changes a remote Git repository.",
        effects: NETWORK_WRITE_PROCESS,
    },
    {
        id: "git.branch.delete",
        cmd: "git",
        subcommands: "branch",
        flagAny: ["-d", "-D", "--delete"],
        clusteredShortFlags: true,
        reason: "Deletes a Git branch.",
        effects: DELETE_PROCESS,
    },
    {
        id: "gh.pr.merge",
        cmd: "gh",
        args: ["pr", "merge"],
        reason: "Merges a pull request on GitHub.",
        effects: NETWORK_WRITE_PROCESS,
        ambiguous: true,
    },
    {
        id: "gh.issue.close",
        cmd: "gh",
        args: ["issue", "close"],
        reason: "Closes an issue on GitHub.",
        effects: NETWORK_WRITE_PROCESS,
        ambiguous: true,
    },
    {
        id: "docker.remove",
        cmd: "docker",
        subcommands: ["rm", "rmi"],
        reason: "Removes Docker containers or images.",
        effects: DELETE_PROCESS,
        ambiguous: true,
    },
    {
        id: "docker.remote.push",
        cmd: "docker",
        subcommands: "push",
        reason: "Publishes a Docker image to a remote registry.",
        effects: NETWORK_WRITE_PROCESS,
    },
    ...subcommandRules(
        "kubectl.remote",
        "kubectl",
        ["apply", "delete"],
        "Changes resources in a Kubernetes cluster.",
        NETWORK_WRITE_PROCESS,
        true,
    ),
    {
        id: "source.autofix.ruff",
        cmd: "ruff",
        flagAny: ["--fix", "--fix-only", "--unsafe-fixes"],
        reason: "Automatically changes source files.",
        effects: WRITE_PROCESS,
    },
    {
        id: "source.autofix.rubocop",
        cmd: "rubocop",
        flagAny: ["-a", "-A", "--autocorrect", "--autocorrect-all"],
        reason: "Automatically changes source files.",
        effects: WRITE_PROCESS,
    },
    {
        id: "source.autofix.golangci-lint",
        cmd: "golangci-lint",
        flagAny: "--fix",
        reason: "Automatically changes source files.",
        effects: WRITE_PROCESS,
    },
    ...commandRules(
        "source.autofix.script",
        ["npm", "pnpm", "yarn", "bun"],
        "Automatically changes source files.",
        WRITE_PROCESS,
    ).map((rule) => ({ ...rule, flagAny: ["--fix", "--write"] })),
    ...commandRules(
        "test.snapshots",
        ["jest", "vitest"],
        "Updates test snapshots.",
        WRITE_PROCESS,
    ).map((rule) => ({ ...rule, flagAny: ["-u", "--update", "--updateSnapshot"] })),
    ...commandRules(
        "test.snapshots.script",
        ["npm", "pnpm", "yarn", "bun"],
        "Updates test snapshots.",
        WRITE_PROCESS,
    ).map((rule) => ({ ...rule, flagAny: ["-u", "--update", "--updateSnapshot"] })),
    ...subcommandRules(
        "package.npm",
        "npm",
        ["install", "uninstall", "update", "ci", "link"],
        "Installs or changes project dependencies.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.yarn",
        "yarn",
        ["add", "remove", "install"],
        "Installs or changes project dependencies.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.bun",
        "bun",
        ["add", "remove", "install"],
        "Installs or changes project dependencies.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.pnpm",
        "pnpm",
        ["add", "remove", "install"],
        "Installs or changes project dependencies.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.npm",
        "npm",
        ["publish"],
        "Publishes a package to a remote registry.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.yarn",
        "yarn",
        ["publish"],
        "Publishes a package to a remote registry.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.bun",
        "bun",
        ["publish"],
        "Publishes a package to a remote registry.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.pnpm",
        "pnpm",
        ["publish"],
        "Publishes a package to a remote registry.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.pip",
        ["pip", "pip3"],
        ["install", "uninstall"],
        "Installs or changes Python packages.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.system",
        ["apt", "apt-get"],
        ["install", "remove", "purge", "update", "upgrade"],
        "Changes system packages.",
        NETWORK_PRIVILEGED_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "package.brew",
        "brew",
        ["install", "uninstall", "upgrade"],
        "Changes system packages.",
        NETWORK_WRITE_PROCESS,
    ),
    ...subcommandRules(
        "service.systemctl",
        "systemctl",
        ["start", "stop", "restart", "enable", "disable"],
        "Changes a system service.",
        PRIVILEGED_WRITE_PROCESS,
        true,
    ),
    ...subcommandRules(
        "service.service",
        "service",
        ["start", "stop", "restart"],
        "Changes a system service.",
        PRIVILEGED_WRITE_PROCESS,
        true,
    ),
    ...commandRules(
        "editor.open",
        ["vim", "vi", "nano", "emacs", "code", "subl"],
        "Opens an interactive editor.",
        WRITE_PROCESS,
        true,
    ),
    {
        id: "rg.execute",
        cmd: "rg",
        flagAny: ["--pre", "--hostname-bin"],
        sessionScope: "command",
        reason: "Executes an external command while searching.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "find.delete",
        cmd: "find",
        flagAny: "-delete",
        reason: "Deletes discovered files or directories.",
        effects: DELETE_PROCESS,
    },
    {
        id: "find.execute",
        cmd: "find",
        flagAny: ["-exec", "-execdir", "-ok", "-okdir"],
        sessionScope: "command",
        reason: "Executes a command for discovered paths.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "find.write",
        cmd: "find",
        flagAny: ["-fprint", "-fprint0", "-fprintf", "-fls"],
        reason: "Writes search results to a file.",
        effects: WRITE_PROCESS,
    },
    {
        id: "fd.execute",
        cmd: "fd",
        flagAny: ["-x", "--exec", "-X", "--exec-batch"],
        sessionScope: "command",
        reason: "Executes a command for discovered paths.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "sort.write",
        cmd: "sort",
        flagAny: ["-o", "--output"],
        clusteredShortFlags: true,
        reason: "Writes sorted output to a file.",
        effects: WRITE_PROCESS,
    },
    ...commandRules(
        "shell.dynamic",
        ["sh", "bash", "zsh", "fish"],
        "Executes commands through a shell.",
        PROCESS,
        true,
    ).map((rule) => ({ ...rule, sessionScope: "command" as const })),
    {
        id: "shell.eval",
        cmd: "eval",
        sessionScope: "command",
        reason: "Executes a dynamically supplied command.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.source",
        cmd: ["source", "."],
        sessionScope: "command",
        reason: "Executes commands from another file.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.xargs",
        cmd: "xargs",
        sessionScope: "command",
        reason: "Constructs and executes commands from input.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.command-substitution",
        constructAny: "command-substitution",
        sessionScope: "expression",
        reason: "Executes a command to construct shell input.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.process-substitution",
        constructAny: "process-substitution",
        sessionScope: "expression",
        reason: "Executes a command through process substitution.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.heredoc",
        constructAny: "heredoc",
        sessionScope: "expression",
        reason: "May expand inline shell input before execution.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.dynamic-command-name",
        constructAny: "dynamic-command-name",
        sessionScope: "expression",
        reason: "Resolves the executable command dynamically.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.path-assignment",
        constructAny: "path-assignment",
        sessionScope: "expression",
        reason: "Changes how executable commands are resolved.",
        effects: PROCESS,
        ambiguous: true,
    },
    {
        id: "shell.redirect.write",
        redirects: "any-write",
        sessionScope: "command-names",
        reason: "Writes command output to a file.",
        effects: WRITE_PROCESS,
    },
];

/** Routine developer commands. Installed tools and normal project code are trusted. */
/** Legacy name retained for config/matcher callers. */
export const DEFAULT_BASH_GATE_RULES = DEFAULT_BASH_PROTECTED_RULES;

export const DEFAULT_BASH_ALLOW_RULES: BashGateRule[] = (
    [
        {
            cmd: [
                "pwd",
                "ls",
                "tree",
                "cat",
                "head",
                "tail",
                "wc",
                "stat",
                "file",
                "basename",
                "dirname",
                "readlink",
                "realpath",
                "which",
                "whoami",
                "uname",
                "du",
                "df",
                "ps",
            ],
            effects: READ_PROCESS,
        },
        { cmd: ["echo", "printf", "true", "false"], effects: PROCESS },
        { cmd: "cd" },
        // Plain find is read-only; its exec/delete/write actions are protected rules
        // that win over this allowlist (checked first).
        { cmd: ["grep", "rg", "fd", "find", "cut", "sort", "uniq", "tr", "diff", "cmp", "jq"] },
        // Local inspection, code-only updates, and unlabelled clustering do not call
        // an LLM. Full extraction, labelling, network, installation, and export
        // commands prompt.
        {
            cmd: "graphify",
            subcommands: [
                "--help",
                "--version",
                "query",
                "explain",
                "path",
                "affected",
                "god-nodes",
                "god_nodes",
                "diagnose",
                "benchmark",
                "check-update",
            ],
        },
        { cmd: "graphify", subcommands: "update", effects: WRITE_PROCESS },
        { cmd: "graphify", args: ["hook", "status"] },
        { cmd: "graphify", args: ["global", "list"] },
        { cmd: "graphify", args: ["global", "path"] },
        {
            cmd: "graphify",
            subcommands: "cluster-only",
            flagAny: "--no-label",
            effects: WRITE_PROCESS,
        },
        // `npx vitest run`, `npx tsc --noEmit`, and `npx biome` resolve the project's
        // normal dev tools. Other npx invocations remain unknown because they may
        // fetch or execute another package.
        { cmd: "npx", args: ["vitest", "run"] },
        { cmd: "npx", args: ["tsc", "--noEmit"] },
        { cmd: "npx", args: ["biome", "check"], effects: WRITE_PROCESS },
        { cmd: "npx", args: ["biome", "format"], effects: WRITE_PROCESS },
        {
            cmd: [
                "pytest",
                "vitest",
                "jest",
                "phpunit",
                "rspec",
                "rubocop",
                "mypy",
                "golangci-lint",
            ],
        },
        { cmd: "ruff", subcommands: "check" },
        { cmd: "tsc", effects: WRITE_PROCESS },
        { cmd: "cargo", subcommands: ["check", "test", "build"], effects: WRITE_PROCESS },
        { cmd: "go", subcommands: ["test", "vet"] },
        { cmd: "go", subcommands: "build", effects: WRITE_PROCESS },
        { cmd: "dotnet", subcommands: ["test", "build"], effects: WRITE_PROCESS },
        { cmd: "dotnet", args: ["tool", "list", "--local"] },
        { cmd: "dotnet", args: ["ef", "--version"] },
        { cmd: ["npm", "pnpm", "yarn", "bun"], subcommands: "test" },
        ...["npm", "pnpm", "yarn", "bun"].flatMap((cmd) => [
            ...["test", "check", "lint", "typecheck"].map((script) => ({
                cmd,
                args: ["run", script],
            })),
            { cmd, args: ["run", "build"], effects: WRITE_PROCESS },
        ]),
        {
            cmd: "git",
            subcommands: ["status", "diff", "log", "show", "blame", "rev-parse", "ls-files"],
            effects: READ_PROCESS,
        },
        { cmd: "git", args: ["remote", "-v"], effects: READ_PROCESS },
        { cmd: "git", subcommands: ["add", "commit"], effects: WRITE_PROCESS },
        {
            cmd: "git",
            subcommands: "restore",
            flagAny: ["--staged", "-S"],
            effects: WRITE_PROCESS,
        },
        // sd edits files in place and has no execution primitive, so it classifies
        // as a plain write like `git add`; guarded mode and deny-policy subagents
        // still gate the write effect. stdin-to-stdout edits over-classify as
        // writes, which is safe.
        { cmd: "sd", effects: WRITE_PROCESS },
        { cmd: "nixfmt", effects: WRITE_PROCESS },
        { cmd: "nix-instantiate", args: ["--parse"] },
        { cmd: "gh", args: ["pr", "view"], effects: NETWORK_PROCESS },
        { cmd: "gh", args: ["pr", "diff"], effects: NETWORK_PROCESS },
        { cmd: "gh", args: ["pr", "checks"], effects: NETWORK_PROCESS },
        { cmd: "gh", args: ["issue", "view"], effects: NETWORK_PROCESS },
        { cmd: "gh", args: ["run", "view"], effects: NETWORK_PROCESS },
        { cmd: "docker", subcommands: ["ps", "images", "logs", "inspect"] },
        {
            cmd: "kubectl",
            subcommands: ["get", "describe", "logs", "explain", "diff"],
            effects: NETWORK_PROCESS,
        },
        { cmd: "kubectl", args: ["auth", "can-i"], effects: NETWORK_PROCESS },
    ] satisfies BashGateRule[]
).map((rule) => ({ ...rule, effects: rule.effects ?? READ_PROCESS }));

/** Add trusted configured commands, treating unspecified effects as read-only processes. */
export function resolveBashAllowRules(
    configuredRules: readonly BashGateRule[] = [],
): BashGateRule[] {
    return [
        ...DEFAULT_BASH_ALLOW_RULES,
        ...configuredRules.map((rule) => ({
            ...rule,
            effects: rule.effects ?? READ_PROCESS,
        })),
    ];
}
