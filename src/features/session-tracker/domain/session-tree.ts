import { isPlainRecord } from "../../../shared/domain/record.ts";

export type SessionTreeEntry = {
    id: string;
    parentId: string | null;
    type: string;
} & Record<string, unknown>;

interface TreeNode {
    entry: SessionTreeEntry;
    children: TreeNode[];
    label?: string;
    index: number;
}

const HIDDEN_TYPES = new Set([
    "custom",
    "context_edit",
    "label",
    "model_change",
    "session_info",
    "thinking_level_change",
    "usage",
]);

export function parseSessionTreeJsonl(content: string): SessionTreeEntry[] {
    const entries: SessionTreeEntry[] = [];
    for (const line of content.split(/\r?\n/u)) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try {
            parsed = JSON.parse(line);
        } catch {
            continue;
        }
        if (!isPlainRecord(parsed) || parsed.type === "session") continue;
        if (typeof parsed.type !== "string" || typeof parsed.id !== "string") continue;
        entries.push({
            ...parsed,
            id: parsed.id,
            parentId: typeof parsed.parentId === "string" ? parsed.parentId : null,
            type: parsed.type,
        });
    }
    return entries;
}

function singleLine(value: string): string {
    // Session content is display data, never terminal controls or extra rows.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal controls from display data
    return value.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
}

function truncate(value: string, max = 160): string {
    const text = singleLine(value).trim().replace(/\s+/gu, " ");
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function textContent(value: unknown): string {
    if (typeof value === "string") return value;
    if (!Array.isArray(value)) return "";
    let result = "";
    for (const block of value) {
        if (isPlainRecord(block) && block.type === "text" && typeof block.text === "string") {
            result += block.text;
        }
    }
    return result;
}

function toolCallLabel(name: string, args: unknown): string {
    const record = isPlainRecord(args) ? args : {};
    const text = (key: string): string =>
        typeof record[key] === "string" ? (record[key] as string) : "";
    switch (name) {
        case "read":
            return `[read: ${text("path") || text("file_path")}]`;
        case "write":
            return `[write: ${text("path") || text("file_path")}]`;
        case "edit":
            return `[edit: ${text("path") || text("file_path")}]`;
        case "bash": {
            const command = text("command")
                .replace(/[\n\t]/gu, " ")
                .trim();
            return `[bash: ${command.slice(0, 60)}${command.length > 60 ? "..." : ""}]`;
        }
        case "grep":
            return `[grep: /${text("pattern")}/ in ${text("path") || "."}]`;
        case "find":
            return `[find: ${text("pattern")} in ${text("path") || "."}]`;
        case "ls":
            return `[ls: ${text("path") || "."}]`;
        default: {
            const serialized = JSON.stringify(args ?? {});
            return `[${name}: ${serialized.slice(0, 50)}${serialized.length > 50 ? "..." : ""}]`;
        }
    }
}

function collectToolCalls(entries: SessionTreeEntry[]): Map<string, string> {
    const calls = new Map<string, string>();
    for (const entry of entries) {
        if (entry.type !== "message" || !isPlainRecord(entry.message)) continue;
        if (entry.message.role !== "assistant" || !Array.isArray(entry.message.content)) continue;
        for (const block of entry.message.content) {
            if (
                isPlainRecord(block) &&
                block.type === "toolCall" &&
                typeof block.id === "string" &&
                typeof block.name === "string"
            ) {
                calls.set(block.id, toolCallLabel(block.name, block.arguments));
            }
        }
    }
    return calls;
}

function entryText(
    entry: SessionTreeEntry,
    toolCalls: Map<string, string>,
    isLeaf: boolean,
): string | undefined {
    switch (entry.type) {
        case "message": {
            if (!isPlainRecord(entry.message)) return undefined;
            const message = entry.message;
            const role = typeof message.role === "string" ? message.role : "message";
            if (role === "user") {
                return truncate(`user: ${textContent(message.content)}`);
            }
            if (role === "assistant") {
                const text = textContent(message.content).trim();
                if (text) return truncate(`assistant: ${text}`);
                if (typeof message.errorMessage === "string" && message.errorMessage.trim()) {
                    return truncate(`assistant: ${message.errorMessage}`);
                }
                if (message.stopReason === "aborted") return "assistant: (aborted)";
                if (isLeaf) return "assistant: (tool use)";
                return undefined;
            }
            if (role === "toolResult") {
                const label =
                    typeof message.toolCallId === "string"
                        ? toolCalls.get(message.toolCallId)
                        : undefined;
                const name = typeof message.toolName === "string" ? message.toolName : "tool";
                return `  ${label ?? `[${name}]`}`;
            }
            if (role === "bashExecution") {
                const command = typeof message.command === "string" ? message.command : "";
                return truncate(`bash: ${command}`);
            }
            if (role === "custom") {
                return truncate(`custom: ${textContent(message.content)}`);
            }
            return truncate(`${role}: ${textContent(message.content)}`);
        }
        case "custom_message":
            return truncate(`custom: ${textContent(entry.content)}`);
        case "compaction": {
            const tokens = typeof entry.tokensBefore === "number" ? entry.tokensBefore : 0;
            const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
            return truncate(
                `[compaction: ${Math.round(tokens / 1000)}k tokens]${summary ? ` ${summary}` : ""}`,
            );
        }
        case "branch_summary": {
            const summary = typeof entry.summary === "string" ? entry.summary.trim() : "";
            return truncate(`[branch summary]${summary ? ` ${summary}` : ""}`);
        }
        default:
            return undefined;
    }
}

function entryTime(entry: SessionTreeEntry): number {
    if (typeof entry.timestamp !== "string") return Number.POSITIVE_INFINITY;
    const value = Date.parse(entry.timestamp);
    return Number.isNaN(value) ? Number.POSITIVE_INFINITY : value;
}

export function renderSessionTree(entries: readonly SessionTreeEntry[]): string {
    if (entries.length === 0) throw new Error("Session has no tree entries.");
    const toolCalls = collectToolCalls([...entries]);
    const labels = new Map<string, string>();
    for (const entry of entries) {
        if (entry.type !== "label") continue;
        if (typeof entry.targetId !== "string") continue;
        if (typeof entry.label === "string" && entry.label) labels.set(entry.targetId, entry.label);
        else labels.delete(entry.targetId);
    }

    const leafId = entries.at(-1)?.id;
    const activePath = new Set<string>();
    const byId = new Map(entries.map((entry) => [entry.id, entry]));
    for (let current = leafId; current; ) {
        if (activePath.has(current)) break;
        activePath.add(current);
        const parent = byId.get(current)?.parentId;
        current = parent ?? undefined;
    }

    const nodes = new Map<string, TreeNode>();
    for (const [index, entry] of entries.entries()) {
        const label = labels.get(entry.id);
        nodes.set(entry.id, {
            entry,
            children: [],
            ...(label === undefined ? {} : { label }),
            index,
        });
    }

    const visibleIds = new Set<string>();
    const visibleText = new Map<string, string>();
    for (const entry of entries) {
        if (HIDDEN_TYPES.has(entry.type)) continue;
        const text = entryText(entry, toolCalls, entry.id === leafId);
        if (text === undefined) continue;
        visibleIds.add(entry.id);
        visibleText.set(entry.id, text);
    }

    const roots: TreeNode[] = [];
    for (const entry of entries) {
        if (!visibleIds.has(entry.id)) continue;
        const node = nodes.get(entry.id);
        if (!node) continue;
        let parent: TreeNode | undefined;
        const seen = new Set<string>([entry.id]);
        for (let parentId = entry.parentId; parentId; ) {
            if (seen.has(parentId)) break;
            seen.add(parentId);
            if (visibleIds.has(parentId)) {
                parent = nodes.get(parentId);
                break;
            }
            parentId = byId.get(parentId)?.parentId ?? null;
        }
        if (parent) parent.children.push(node);
        else roots.push(node);
    }

    const sortNodes = (list: TreeNode[]) => {
        list.sort(
            (left, right) =>
                entryTime(left.entry) - entryTime(right.entry) || left.index - right.index,
        );
        for (const node of list) sortNodes(node.children);
    };
    sortNodes(roots);
    if (roots.length === 0) throw new Error("Session has no visible tree entries.");

    interface Row {
        node: TreeNode;
        indent: number;
        showConnector: boolean;
        isLast: boolean;
        gutters: Array<{ position: number; show: boolean }>;
        virtualRootChild: boolean;
    }
    interface Task {
        node: TreeNode;
        indent: number;
        justBranched: boolean;
        showConnector: boolean;
        isLast: boolean;
        gutters: Array<{ position: number; show: boolean }>;
        virtualRootChild: boolean;
    }

    const multipleRoots = roots.length > 1;
    const rows: Row[] = [];
    const stack: Task[] = [];
    for (let index = roots.length - 1; index >= 0; index -= 1) {
        const root = roots[index];
        if (!root) continue;
        stack.push({
            node: root,
            indent: multipleRoots ? 1 : 0,
            justBranched: multipleRoots,
            showConnector: multipleRoots,
            isLast: index === roots.length - 1,
            gutters: [],
            virtualRootChild: multipleRoots,
        });
    }
    while (stack.length > 0) {
        const task = stack.pop();
        if (!task) continue;
        rows.push({
            node: task.node,
            indent: task.indent,
            showConnector: task.showConnector,
            isLast: task.isLast,
            gutters: task.gutters,
            virtualRootChild: task.virtualRootChild,
        });
        const children = task.node.children;
        const multipleChildren = children.length > 1;
        let childIndent = task.indent;
        if (multipleChildren) childIndent = task.indent + 1;
        else if (task.justBranched && task.indent > 0) childIndent = task.indent + 1;
        const connectorDisplayed = task.showConnector && !task.virtualRootChild;
        const currentDisplayIndent = multipleRoots ? Math.max(0, task.indent - 1) : task.indent;
        const connectorPosition = Math.max(0, currentDisplayIndent - 1);
        const childGutters = connectorDisplayed
            ? [...task.gutters, { position: connectorPosition, show: !task.isLast }]
            : task.gutters;
        for (let index = children.length - 1; index >= 0; index -= 1) {
            const child = children[index];
            if (!child) continue;
            stack.push({
                node: child,
                indent: childIndent,
                justBranched: multipleChildren,
                showConnector: multipleChildren,
                isLast: index === children.length - 1,
                gutters: childGutters,
                virtualRootChild: false,
            });
        }
    }

    const lines: string[] = [];
    for (const row of rows) {
        const displayIndent = multipleRoots ? Math.max(0, row.indent - 1) : row.indent;
        const showConnector = row.showConnector && !row.virtualRootChild;
        let prefix = "";
        for (let level = 0; level < displayIndent; level += 1) {
            const gutter = row.gutters.find((item) => item.position === level);
            if (gutter) prefix += gutter.show ? "│  " : "   ";
            else if (showConnector && level === displayIndent - 1)
                prefix += row.isLast ? "└─ " : "├─ ";
            else prefix += "   ";
        }
        if (showConnector && displayIndent === 0) prefix += row.isLast ? "└─ " : "├─ ";
        const marker = activePath.has(row.node.entry.id) ? "• " : "";
        const label = row.node.label ? `[${row.node.label}] ` : "";
        const text = visibleText.get(row.node.entry.id) ?? "";
        lines.push(`${prefix}${marker}${label}${text}`);
    }
    return lines.join("\n");
}
