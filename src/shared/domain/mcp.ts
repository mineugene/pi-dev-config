import type { PermissionEffect, PermissionOperation } from "./permissions.ts";
import { isPlainRecord } from "./record.ts";

export type McpToolClass = "read" | "write";
export type McpClassification = Readonly<Record<string, Readonly<Record<string, McpToolClass>>>>;

export const MCP_RESOURCE_TOOLS: ReadonlySet<string> = new Set([
    "list_mcp_resources",
    "list_mcp_resource_templates",
    "read_mcp_resource",
]);

export interface McpToolAnnotations {
    readonly readOnlyHint?: boolean;
    readonly destructiveHint?: boolean;
    readonly idempotentHint?: boolean;
    readonly openWorldHint?: boolean;
}

export type McpDecision =
    | { readonly kind: "operation"; readonly operation: PermissionOperation }
    | { readonly kind: "deny"; readonly reason: string };

/** Pi treats `-` and `_` in MCP server names as the same namespace character. */
export function canonicalMcpServerName(server: string): string {
    return server.trim().toLowerCase().replaceAll("-", "_");
}

/** Splits `mcp__<server>__<tool>` into canonical server and tool name. */
export function parseMcpToolName(name: string): { server: string; tool: string } | undefined {
    const match = /^mcp__(.+?)__(.+)$/u.exec(name);
    if (!match) return undefined;
    const server = canonicalMcpServerName(match[1] ?? "");
    const tool = match[2] ?? "";
    return server.length > 0 && tool.length > 0 ? { server, tool } : undefined;
}

const FORBIDDEN_WORDS = [
    "merge",
    "approve",
    "delete",
    "remove",
    "destroy",
    "admin",
    "sudo",
    "ssh",
    "sql",
    "trigger",
    "rerun",
    "cancel",
];

function inflections(word: string): string[] {
    const forms = [word, `${word}s`, `${word}es`, `${word}d`, `${word}ed`, `${word}ing`];
    if (word.endsWith("e")) {
        const stem = word.slice(0, -1);
        forms.push(`${stem}ed`, `${stem}ing`);
    }
    if (word.length <= 3) {
        forms.push(`${word}${word.at(-1)}ed`, `${word}${word.at(-1)}ing`);
    }
    return forms;
}

const FORBIDDEN_PATTERN = new RegExp(
    `^(?:${FORBIDDEN_WORDS.flatMap(inflections).join("|")}|administer|administrator|administrators|administrate|administrated|administrating|administrative)$`,
    "u",
);

/** Words from names and arguments that name a privileged or destructive operation. */
function words(value: string): string[] {
    return value
        .replace(/([a-z0-9])([A-Z])/gu, "$1 $2")
        .split(/[^A-Za-z0-9]+/u)
        .map((word) => word.toLowerCase())
        .filter((word) => word.length > 0);
}

function forbiddenWord(value: string): string | undefined {
    return words(value).find((word) => FORBIDDEN_PATTERN.test(word));
}

function forbiddenOperation(toolName: string, input: Record<string, unknown>): string | undefined {
    const toolWord = forbiddenWord(toolName);
    if (toolWord !== undefined) return toolWord;
    for (const key of ["method", "action", "event"]) {
        const value = input[key];
        if (typeof value === "string") {
            const word = forbiddenWord(value);
            if (word !== undefined) return word;
        }
    }
    return undefined;
}

function classificationFor(
    classification: McpClassification | undefined,
    server: string,
    tool: string,
): McpToolClass | undefined {
    const serverEntries = classification?.[server];
    if (serverEntries === undefined) return undefined;
    if (Object.hasOwn(serverEntries, tool)) return serverEntries[tool];
    return undefined;
}

function denied(server: string, reason: string): McpDecision & { kind: "deny" } {
    return { kind: "deny", reason: `Permissions: MCP ${server} call denied: ${reason}` };
}

function operationFor(
    toolName: string,
    server: string,
    tool: string,
    toolClass: McpToolClass,
): McpDecision {
    const effects = new Set<PermissionEffect>(
        toolClass === "read" ? ["read", "network"] : ["write", "network"],
    );
    return {
        kind: "operation",
        operation: { tool: toolName, effects, resource: `${server}/${tool}` },
    };
}

function tighten(
    toolClass: McpToolClass,
    annotations: McpToolAnnotations | undefined,
): McpToolClass {
    if (annotations?.readOnlyHint === false && toolClass === "read") return "write";
    return toolClass;
}

function destructive(
    toolClass: McpToolClass,
    annotations: McpToolAnnotations | undefined,
): boolean {
    if (annotations?.destructiveHint === true) return true;
    return toolClass === "write" && annotations?.destructiveHint !== false;
}

export interface McpClassificationInput {
    readonly toolName: string;
    readonly input: Record<string, unknown>;
    readonly annotations: McpToolAnnotations | undefined;
    readonly classification: McpClassification | undefined;
    readonly projectServers: ReadonlySet<string>;
}

/**
 * Classify one MCP tool call. Anything unclassified, tightened into a
 * destructive write, named by a project MCP configuration, or naming a
 * forbidden operation is denied unconditionally.
 */
export function evaluateMcpCall(input: McpClassificationInput): McpDecision {
    const parsed = parseMcpToolName(input.toolName);
    const resourceTool = MCP_RESOURCE_TOOLS.has(input.toolName);
    if (!resourceTool && parsed === undefined) {
        return denied("unknown", "tool name is not an MCP tool.");
    }
    const server = resourceTool
        ? typeof input.input.server === "string"
            ? canonicalMcpServerName(input.input.server)
            : ""
        : (parsed?.server ?? "");
    if (server.length === 0) {
        return denied("unknown", "server is missing.");
    }
    const tool = resourceTool ? input.toolName : (parsed?.tool ?? "");
    if (input.projectServers.has(server)) {
        return denied(server, "server is defined in the project MCP configuration.");
    }
    const forbidden = forbiddenOperation(input.toolName, input.input);
    if (forbidden !== undefined) {
        return denied(server, `operation "${forbidden}" is never allowed.`);
    }
    const declared = classificationFor(input.classification, server, tool);
    if (declared === undefined) {
        return denied(server, `tool "${tool}" is not classified.`);
    }
    const toolClass = tighten(declared, input.annotations);
    if (resourceTool && toolClass !== "read") {
        return denied(server, "resource tools are read-only.");
    }
    if (destructive(toolClass, input.annotations)) {
        return denied(server, "operation is destructive.");
    }
    return operationFor(input.toolName, server, tool, toolClass);
}

export function isMcpTool(toolName: string): boolean {
    return toolName.startsWith("mcp__") || MCP_RESOURCE_TOOLS.has(toolName);
}

function normalizeMcpClassification(value: unknown): McpClassification | undefined {
    if (!isPlainRecord(value)) return undefined;
    const result: Record<string, Record<string, McpToolClass>> = {};
    let any = false;
    for (const [server, tools] of Object.entries(value)) {
        if (!isPlainRecord(tools)) continue;
        const canonical = canonicalMcpServerName(server);
        if (canonical.length === 0) continue;
        const entries: Record<string, McpToolClass> = { ...result[canonical] };
        for (const [tool, toolClass] of Object.entries(tools)) {
            if (toolClass !== "read" && toolClass !== "write") continue;
            entries[tool] = toolClass;
            any = true;
        }
        if (Object.keys(entries).length > 0) result[canonical] = entries;
    }
    return any ? result : undefined;
}

export { normalizeMcpClassification };
