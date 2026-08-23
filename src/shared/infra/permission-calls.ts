import { homedir } from "node:os";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { getAgentDir, type ToolCallEvent } from "@earendil-works/pi-coding-agent";

import {
    analyzeBashFacts,
    type BashFacts,
    type BashGateRule,
    resolveBashAllowRules,
} from "../domain/bash.ts";
import {
    isInsideDirectory,
    type PermissionEffect,
    type PermissionOperation,
} from "../domain/permissions.ts";
import {
    classifySecretBashCommand,
    DEFAULT_RUN_SECRETS_DIR,
    DEFAULT_SECRET_PATTERNS,
    isSecretPath,
} from "../domain/secret-policy.ts";
import { webHostFromUrl } from "../domain/web-domain-rules.ts";
import { extractBashFacts } from "./bash-parser.ts";
import { isInsideSessionTempDirectory } from "./session-temp.ts";

function pathFromInput(input: Record<string, unknown>): string | undefined {
    return typeof input.path === "string" ? input.path : undefined;
}

function expandTildePath(path: string): string {
    if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) {
        return homedir() + path.slice(1);
    }
    return path;
}

function isExternalPath(cwd: string, path: string): boolean {
    if (path === "~" || path.startsWith("~/") || path.startsWith("~\\")) return true;
    const fromCwd = relative(resolve(cwd), resolve(cwd, path));
    return fromCwd === ".." || fromCwd.startsWith(`..${sep}`) || isAbsolute(fromCwd);
}

function isTrustedNixStoreRead(
    cwd: string,
    path: string,
    effects: ReadonlySet<PermissionEffect>,
): boolean {
    return (
        [...effects].every((effect) => effect === "read" || effect === "process") &&
        isInsideDirectory(resolve(cwd, path), "/nix/store")
    );
}

function normalizePathOperation(
    tool: string,
    effect: PermissionEffect,
    input: Record<string, unknown>,
    cwd: string,
    defaultPath?: string,
    secretPatterns: readonly string[] = DEFAULT_SECRET_PATTERNS,
    sessionTempDirectory?: string,
    runSecretsDir: string = DEFAULT_RUN_SECRETS_DIR,
): PermissionOperation {
    const path = pathFromInput(input) ?? defaultPath;
    if (path === undefined) return { tool, effects: new Set(), unknown: true };

    const effects = new Set<PermissionEffect>([effect]);
    const resource = resolve(cwd, path);
    const agentConfig =
        effect === "read" &&
        (isInsideDirectory(resource, getAgentDir()) || isInsideDirectory(resource, "/nix/store"));
    const sessionTemp =
        sessionTempDirectory !== undefined &&
        isInsideSessionTempDirectory(resource, sessionTempDirectory);
    if (isExternalPath(cwd, path) && !agentConfig && !sessionTemp) effects.add("external-path");
    if (isSecretPath(path, secretPatterns) || isInsideDirectory(resource, runSecretsDir)) {
        effects.add("credential");
    }
    return { tool, effects, resource };
}

export interface NormalizedToolCall {
    readonly operation: PermissionOperation;
    readonly bashFacts?: BashFacts;
}

function referencesSecretPath(
    facts: BashFacts,
    patterns: readonly string[],
    cwd: string,
    runSecretsDir: string,
): boolean {
    const runSecrets = (path: string) =>
        isInsideDirectory(resolve(cwd, expandTildePath(path)), runSecretsDir);
    return (
        facts.pathCandidates.some((path) => isSecretPath(path, patterns) || runSecrets(path)) ||
        facts.commands.some((command) =>
            command.argv
                .slice(1)
                .some((argument) => isSecretPath(argument, patterns) || runSecrets(argument)),
        )
    );
}

export async function normalizePermissionToolCall(
    event: ToolCallEvent,
    cwd: string,
    extraSecretPatterns: readonly string[] = [],
    configuredAllowRules: readonly BashGateRule[] = [],
    sessionTempDirectory?: string,
    runSecretsDir: string = DEFAULT_RUN_SECRETS_DIR,
): Promise<NormalizedToolCall | undefined> {
    const secretPatterns = [...DEFAULT_SECRET_PATTERNS, ...extraSecretPatterns];
    if (event.toolName === "bash") {
        const command = typeof event.input.command === "string" ? event.input.command : undefined;
        if (command === undefined) {
            return { operation: { tool: "bash", effects: new Set(), unknown: true } };
        }

        const facts = await extractBashFacts(command);
        const analysis = analyzeBashFacts(facts, resolveBashAllowRules(configuredAllowRules));
        const effects = new Set(analysis.effects);
        if (
            facts.pathCandidates.some((rawPath) => {
                const path = expandTildePath(rawPath);
                return (
                    isExternalPath(cwd, path) &&
                    !isTrustedNixStoreRead(cwd, path, effects) &&
                    !(
                        sessionTempDirectory !== undefined &&
                        isInsideSessionTempDirectory(resolve(cwd, path), sessionTempDirectory)
                    )
                );
            })
        ) {
            effects.add("external-path");
        }
        if (
            classifySecretBashCommand(command, secretPatterns) ||
            referencesSecretPath(facts, secretPatterns, cwd, runSecretsDir)
        ) {
            effects.add("credential");
        }
        return {
            operation: {
                tool: "bash",
                effects,
                command,
                ...(analysis.unknown ? { unknown: true } : {}),
            },
            bashFacts: facts,
        };
    }

    if (event.toolName === "powershell") {
        const command = typeof event.input.command === "string" ? event.input.command : undefined;
        return {
            operation: {
                tool: "powershell",
                effects: new Set(["process"]),
                ...(command === undefined ? {} : { command }),
                unknown: true,
            },
        };
    }

    if (event.toolName === "web_search") {
        return { operation: { tool: event.toolName, effects: new Set(["read", "network"]) } };
    }

    if (event.toolName === "web_read") {
        const host =
            typeof event.input.url === "string" ? webHostFromUrl(event.input.url) : undefined;
        return {
            operation: {
                tool: "web_read",
                effects: new Set(["read", "network"]),
                ...(host === undefined ? { unknown: true } : { resource: host }),
            },
        };
    }

    if (
        event.toolName === "read" ||
        event.toolName === "write" ||
        event.toolName === "edit" ||
        event.toolName === "grep" ||
        event.toolName === "find" ||
        event.toolName === "ls"
    ) {
        if (typeof event.input.path === "string") {
            event.input.path = expandTildePath(event.input.path);
        }
        const effect = event.toolName === "write" || event.toolName === "edit" ? "write" : "read";
        const defaultPath =
            event.toolName === "grep" || event.toolName === "find" || event.toolName === "ls"
                ? "."
                : undefined;
        return {
            operation: normalizePathOperation(
                event.toolName,
                effect,
                event.input,
                cwd,
                defaultPath,
                secretPatterns,
                sessionTempDirectory,
                runSecretsDir,
            ),
        };
    }
    return undefined;
}

export async function normalizePermissionOperation(
    event: ToolCallEvent,
    cwd: string,
): Promise<PermissionOperation | undefined> {
    return (await normalizePermissionToolCall(event, cwd))?.operation;
}
