import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import {
    CONFIG_DIR_NAME,
    type ExtensionAPI,
    getAgentDir,
    type PromptTemplate,
    stripFrontmatter,
} from "@earendil-works/pi-coding-agent";
import {
    type AutocompleteItem,
    type AutocompleteProvider,
    fuzzyFilter,
} from "@earendil-works/pi-tui";

import {
    appendContextToMessageContent,
    registerInlineContextView,
} from "../../../shared/adapters/inline-context/view.ts";

type InlineReferenceKind = "skill" | "prompt";

type InlineReference = {
    kind: InlineReferenceKind;
    name: string;
    raw: string;
};

type LoadedPromptTemplate = Pick<PromptTemplate, "name" | "description" | "content" | "filePath">;

type SlashCommandLike = {
    name?: string;
    value?: string;
    label?: string;
    description?: string;
    getArgumentCompletions?: unknown;
};

const BUILTIN_COMMAND_NAMES = new Set([
    "settings",
    "model",
    "scoped-models",
    "export",
    "import",
    "share",
    "copy",
    "name",
    "session",
    "changelog",
    "hotkeys",
    "fork",
    "clone",
    "tree",
    "trust",
    "login",
    "logout",
    "new",
    "compact",
    "resume",
    "reload",
    "quit",
]);

function isReferenceBoundary(char: string | undefined): boolean {
    return char === undefined || /\s/.test(char);
}

export function parseInlineReferences(text: string): InlineReference[] {
    const refs: InlineReference[] = [];

    for (let i = 0; i < text.length; i++) {
        if (text[i] !== "$" || !isReferenceBoundary(text[i - 1])) continue;

        const match = text.slice(i).match(/^\$(skill|prompt):([^\s]+)/);
        if (!match) continue;

        const kind: InlineReferenceKind = match[1] === "skill" ? "skill" : "prompt";
        const matchedName = match[2];
        if (matchedName === undefined) continue;
        const name = matchedName.replace(/[),.;!?]+$/, "");
        if (name.length === 0) continue;

        const raw = `$${kind}:${name}`;
        refs.push({ kind, name, raw });
        i += raw.length - 1;
    }

    const seen = new Set<string>();
    return refs.filter((ref) => {
        const key = `${ref.kind}:${ref.name}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function findDollarPrefix(textBeforeCursor: string): string | null {
    return textBeforeCursor.match(/(?:^|[ \t])(\$[^\s]*)$/)?.[1] ?? null;
}

function loadDefaultPromptTemplates(cwd: string): LoadedPromptTemplate[] {
    const dirs = [join(getAgentDir(), "prompts"), join(cwd, CONFIG_DIR_NAME, "prompts")];
    const templates: LoadedPromptTemplate[] = [];

    for (const dir of dirs) {
        if (!existsSync(dir)) continue;
        for (const entry of readdirSync(dir, { withFileTypes: true })) {
            if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
            const filePath = join(dir, entry.name);
            const content = readFileSync(filePath, "utf-8");
            const body = stripFrontmatter(content).trim();
            const description =
                body
                    .split("\n")
                    .find((line) => line.trim().length > 0)
                    ?.trim() ?? "";
            templates.push({
                name: basename(entry.name, ".md"),
                description,
                content: body,
                filePath,
            });
        }
    }

    return templates;
}

function patchLoadedReferencePrompt(systemPrompt: string): string {
    const readInstruction =
        "Use the read tool to load a skill's file when the task matches its description.";
    const loadedInstruction =
        "Use the read tool to load a skill's file when the task matches its description, unless hidden inline-reference-context has already provided that skill. Treat provided inline-reference-context as already loaded; only read referenced files when needed.";

    if (systemPrompt.includes(loadedInstruction)) return systemPrompt;
    if (systemPrompt.includes(readInstruction)) {
        return systemPrompt.replace(readInstruction, loadedInstruction);
    }

    return `${systemPrompt}\n\nInline reference note: when hidden skill-context or prompt-context is provided, treat it as already loaded. Read the referenced source file again only to inspect the files it references.`;
}

function messageText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .filter(
            (part): part is { type: "text"; text: string } =>
                typeof part === "object" &&
                part !== null &&
                (part as { type?: unknown }).type === "text" &&
                typeof (part as { text?: unknown }).text === "string",
        )
        .map((part) => part.text)
        .join("\n");
}

function registerInlineReferenceContext(pi: ExtensionAPI) {
    registerInlineContextView(pi);
    const lastInjected = new Map<string, string>();
    const clear = () => lastInjected.clear();
    pi.on("session_start", clear);
    pi.on("session_compact", clear);
    pi.on("session_tree", clear);

    pi.on("before_agent_start", async (event) => {
        if (!("prompt" in event)) return;
        if (parseInlineReferences(event.prompt).length === 0) return;
        return { systemPrompt: patchLoadedReferencePrompt(event.systemPrompt) };
    });

    pi.on("message_end", async ({ message }) => {
        if (message.role !== "user") return;
        const refs = parseInlineReferences(messageText(message.content));
        if (refs.length === 0) return;

        const commands = pi.getCommands();
        const candidates: Array<{ key: string; content: string }> = [];
        for (const ref of refs) {
            const command = commands.find(
                (candidate) =>
                    candidate.source === ref.kind &&
                    candidate.name === (ref.kind === "skill" ? `skill:${ref.name}` : ref.name),
            );
            if (!command) continue;
            try {
                const path = command.sourceInfo.path;
                const body = stripFrontmatter(readFileSync(path, "utf-8")).trim();
                candidates.push({
                    key: `${ref.kind}:${ref.name}`,
                    content:
                        ref.kind === "skill"
                            ? `<skill name="${ref.name}" location="${path}">\nReferences are relative to ${command.sourceInfo.baseDir ?? dirname(path)}.\n\n${body}\n</skill>`
                            : `<prompt name="${ref.name}" location="${path}">\n${body}\n</prompt>`,
                });
            } catch {
                // Missing or unreadable references must not prevent submitting the user's message.
            }
        }
        const changed = candidates.filter(({ key, content }) => lastInjected.get(key) !== content);
        if (changed.length === 0) return;
        for (const { key, content } of changed) lastInjected.set(key, content);
        return {
            message: {
                ...message,
                content: appendContextToMessageContent(
                    message.content,
                    changed.map(({ content }) => content).join("\n\n"),
                ),
            },
        };
    });
}

function slashCommandName(command: SlashCommandLike): string {
    return command.name ?? command.value ?? "";
}

function isPromptTemplateCommand(command: SlashCommandLike): boolean {
    const name = slashCommandName(command);
    if (!name || name.includes(":") || BUILTIN_COMMAND_NAMES.has(name)) return false;

    // Pi's base provider orders and shapes commands as:
    // built-ins, prompt templates, extension commands, skills.
    // Extension commands always carry this property, even when the value is undefined.
    return !("getArgumentCompletions" in command);
}

function autocompleteItem(value: string, description: string | undefined): AutocompleteItem {
    return {
        value,
        label: value,
        ...(description === undefined ? {} : { description }),
    };
}

function referenceItemFromCommand(command: SlashCommandLike): AutocompleteItem | null {
    const name = slashCommandName(command);
    if (name.startsWith("skill:")) {
        return autocompleteItem(`$${name}`, command.description);
    }
    if (isPromptTemplateCommand(command)) {
        return autocompleteItem(`$prompt:${name}`, command.description);
    }
    return null;
}

function isSlashCommandLike(value: unknown): value is SlashCommandLike {
    if (typeof value !== "object" || value === null) return false;
    return (
        (!("name" in value) || value.name === undefined || typeof value.name === "string") &&
        (!("value" in value) || value.value === undefined || typeof value.value === "string") &&
        (!("label" in value) || value.label === undefined || typeof value.label === "string") &&
        (!("description" in value) ||
            value.description === undefined ||
            typeof value.description === "string")
    );
}

function referenceItems(current: AutocompleteProvider): AutocompleteItem[] {
    const commands =
        "commands" in current && Array.isArray(current.commands)
            ? current.commands.filter(isSlashCommandLike)
            : [];
    return commands
        .map(referenceItemFromCommand)
        .filter((item): item is AutocompleteItem => item !== null);
}

function isPathLikeSuggestion(item: AutocompleteItem): boolean {
    return item.value.includes("/") || item.value.startsWith(".");
}

function referenceItemFromSlashSuggestion(
    item: AutocompleteItem,
    promptNames: Set<string>,
): AutocompleteItem | null {
    if (isPathLikeSuggestion(item)) return null;
    if (item.value.startsWith("skill:")) {
        return autocompleteItem(`$${item.value}`, item.description);
    }
    if (promptNames.has(item.value)) {
        return autocompleteItem(`$prompt:${item.value}`, item.description);
    }
    return null;
}

async function referenceItemsFromSlashProvider(
    current: AutocompleteProvider,
    signal: AbortSignal,
    promptNames: Set<string>,
): Promise<AutocompleteItem[]> {
    const suggestions = await current.getSuggestions(["/"], 0, 1, { signal, force: false });
    return (suggestions?.items ?? [])
        .map((item) => referenceItemFromSlashSuggestion(item, promptNames))
        .filter((item): item is AutocompleteItem => item !== null);
}

async function dollarSuggestions(
    current: AutocompleteProvider,
    dollarPrefix: string,
    signal: AbortSignal,
    promptNames: Set<string>,
) {
    let items = referenceItems(current);
    if (items.length === 0) {
        items = await referenceItemsFromSlashProvider(current, signal, promptNames);
    }
    if (dollarPrefix.startsWith("$skill:")) {
        items = items.filter((item) => item.value.startsWith("$skill:"));
    } else if (dollarPrefix.startsWith("$prompt:")) {
        items = items.filter((item) => item.value.startsWith("$prompt:"));
    }

    const filtered = fuzzyFilter(items, dollarPrefix, (item) => item.value);
    return filtered.length === 0 ? null : { items: filtered, prefix: dollarPrefix };
}

function registerSkillInfo(pi: ExtensionAPI) {
    pi.registerCommand("skill-info", {
        description: "Browse full skill descriptions and argument usage",
        getArgumentCompletions: (prefix) => {
            const items = pi
                .getCommands()
                .filter((command) => command.source === "skill")
                .map((command) =>
                    autocompleteItem(command.name.replace(/^skill:/, ""), command.description),
                )
                .filter((item) => item.value.startsWith(prefix));
            return items.length > 0 ? items : null;
        },
        handler: async (args, ctx) => {
            const skills = ctx.getSystemPromptOptions().skills ?? [];
            let name = args.trim().replace(/^skill:/, "");
            if (!name) {
                name =
                    (await ctx.ui.select(
                        "View skill instructions",
                        skills.map((skill) => skill.name),
                    )) ?? "";
            }
            if (!name) return;

            const skill = skills.find((candidate) => candidate.name === name);
            if (!skill) {
                ctx.ui.notify(`Unknown skill: ${name}`, "warning");
                return;
            }

            try {
                const body = stripFrontmatter(readFileSync(skill.filePath, "utf-8")).trim();
                const document = `${skill.description}\n\n${body}`;
                if (ctx.mode === "tui") {
                    // The stock multiline editor already wraps and scrolls. Its
                    // result is discarded, making this a read-only help view.
                    await ctx.ui.editor(`Skill: ${name} (view only; Esc closes)`, document);
                } else {
                    ctx.ui.notify(`Skill instructions: ${skill.filePath}`, "info");
                }
            } catch {
                ctx.ui.notify(`Could not read skill: ${skill.filePath}`, "error");
            }
        },
    });
}

function registerDollarAutocomplete(pi: ExtensionAPI) {
    pi.on("session_start", async (_event, ctx) => {
        const promptNames = new Set(
            loadDefaultPromptTemplates(ctx.cwd).map((prompt) => prompt.name),
        );
        ctx.ui.addAutocompleteProvider((current) => {
            const triggerCharacters =
                "triggerCharacters" in current && Array.isArray(current.triggerCharacters)
                    ? current.triggerCharacters.filter((value) => typeof value === "string")
                    : [];
            return {
                ...current,
                triggerCharacters: [...triggerCharacters, "$"],
                async getSuggestions(lines, cursorLine, cursorCol, options) {
                    const currentLine = lines[cursorLine] ?? "";
                    const beforeCursor = currentLine.slice(0, cursorCol);
                    const dollarPrefix = findDollarPrefix(beforeCursor);
                    if (dollarPrefix)
                        return dollarSuggestions(
                            current,
                            dollarPrefix,
                            options.signal,
                            promptNames,
                        );
                    return current.getSuggestions(lines, cursorLine, cursorCol, options);
                },
                applyCompletion(lines, cursorLine, cursorCol, item, prefix) {
                    if (prefix.startsWith("$")) {
                        const currentLine = lines[cursorLine] ?? "";
                        const beforePrefix = currentLine.slice(0, cursorCol - prefix.length);
                        const afterCursor = currentLine.slice(cursorCol);
                        const newLines = [...lines];
                        newLines[cursorLine] = `${beforePrefix}${item.value} ${afterCursor}`;
                        return {
                            lines: newLines,
                            cursorLine,
                            cursorCol: beforePrefix.length + item.value.length + 1,
                        };
                    }
                    return current.applyCompletion(lines, cursorLine, cursorCol, item, prefix);
                },
            };
        });
    });
}

export default function registerInlineReferences(pi: ExtensionAPI) {
    registerSkillInfo(pi);
    registerDollarAutocomplete(pi);
    registerInlineReferenceContext(pi);
}
