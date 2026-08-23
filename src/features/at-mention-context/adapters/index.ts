import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { createLsTool, createReadTool, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    appendContextToMessageContent,
    registerInlineContextView,
} from "../../../shared/adapters/inline-context/view.ts";
import { truncateHead } from "../../../shared/domain/text.ts";

const MAX_MENTIONS = 8;
const MAX_CONTEXT_CHARS = 64_000;
const CONTEXT_HEADER =
    "The following files or directories were mentioned by @path in the user's prompt and have been pre-read as context.";
const CONTENT_TRUNCATION_MARKER = "\n[...truncated; use read with offset/limit for more context.]";

type LineRange = {
    start: number;
    end?: number;
};

type Mention = {
    raw: string;
    path: string;
    lineRange?: LineRange;
};

export type Expansion = {
    mention: Mention;
    absolutePath: string;
    text: string;
};

type ParsedLineSuffix = { path: string; lineRange?: LineRange };

function isMentionBoundary(char: string | undefined): boolean {
    return char === undefined || /\s/.test(char);
}

export function parseAtMentions(text: string): Mention[] {
    const mentions: Mention[] = [];

    for (let i = 0; i < text.length; i++) {
        if (text[i] !== "@" || !isMentionBoundary(text[i - 1])) continue;

        if (text[i + 1] === '"') {
            let end = i + 2;
            let value = "";
            while (end < text.length) {
                const char = text[end];
                if (char === '"') break;
                value += char;
                end++;
            }
            if (text[end] !== '"' || value.length === 0) continue;
            mentions.push({ raw: text.slice(i, end + 1), path: value });
            i = end;
            continue;
        }

        let end = i + 1;
        while (end < text.length) {
            const char = text[end];
            if (char === undefined || /\s/.test(char)) break;
            end++;
        }

        const raw = text.slice(i, end);
        const path = raw.slice(1).replace(/[),.;:!?]+$/, "");
        if (path.length === 0) continue;

        mentions.push({ raw: raw.slice(0, path.length + 1), path });
        i = end - 1;
    }

    const seen = new Set<string>();
    return mentions.filter((mention) => {
        const key = `${mention.path}:${mention.lineRange?.start ?? ""}-${mention.lineRange?.end ?? ""}`;
        if (seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

function parseLineSuffix(path: string): ParsedLineSuffix | null {
    const suffixMatch = path.match(/^(.*):(-?\d+)(?:-(-?\d+))?$/);
    if (!suffixMatch) return null;

    const [, suffixPath, startText, endText] = suffixMatch;
    if (suffixPath === undefined || startText === undefined) return null;
    const start = Number(startText);
    const end = endText ? Number(endText) : undefined;

    if (start < 1 || (end !== undefined && end < start)) return { path: suffixPath };

    return {
        path: suffixPath,
        lineRange: { start, ...(end === undefined ? {} : { end }) },
    };
}

function textContentOnly(
    content: Awaited<ReturnType<ReturnType<typeof createReadTool>["execute"]>>["content"],
): string {
    return content
        .map((part) =>
            part.type === "text"
                ? part.text
                : "[Non-text content omitted from @ mention expansion.]",
        )
        .join("\n");
}

export async function expandMention(
    cwd: string,
    mention: Mention,
    signal?: AbortSignal,
): Promise<Expansion | null> {
    let effectiveMention = mention;
    let absolutePath = resolve(cwd, mention.path);

    let stats: Awaited<ReturnType<typeof stat>>;
    try {
        stats = await stat(absolutePath);
    } catch {
        const suffix = parseLineSuffix(mention.path);
        if (suffix === null) return null;

        effectiveMention = {
            raw: mention.raw,
            path: suffix.path,
            ...(suffix.lineRange === undefined ? {} : { lineRange: suffix.lineRange }),
        };
        absolutePath = resolve(cwd, effectiveMention.path);
        try {
            stats = await stat(absolutePath);
        } catch {
            return null;
        }
    }

    try {
        if (stats.isDirectory()) {
            const lsTool = createLsTool(cwd);
            const result = await lsTool.execute(
                `at-mention-ls:${effectiveMention.path}`,
                { path: effectiveMention.path },
                signal,
            );
            return {
                mention: effectiveMention,
                absolutePath,
                text: textContentOnly(result.content),
            };
        }

        if (stats.isFile()) {
            const readTool = createReadTool(cwd);
            const result = await readTool.execute(
                `at-mention-read:${effectiveMention.path}`,
                {
                    path: effectiveMention.path,
                    ...(effectiveMention.lineRange === undefined
                        ? {}
                        : { offset: effectiveMention.lineRange.start }),
                    ...(effectiveMention.lineRange?.end === undefined
                        ? {}
                        : {
                              limit:
                                  effectiveMention.lineRange.end -
                                  effectiveMention.lineRange.start +
                                  1,
                          }),
                },
                signal,
            );
            return {
                mention: effectiveMention,
                absolutePath,
                text: textContentOnly(result.content),
            };
        }
    } catch {
        return null;
    }

    return null;
}

function expansionFrame(expansion: Expansion): { prefix: string; suffix: string } {
    return {
        prefix: `<file name="${expansion.absolutePath}" mention="${expansion.mention.raw}">\n`,
        suffix: "\n</file>",
    };
}

/** Share one bounded context budget across all mentioned paths. */
export function formatAtMentionContext(
    expansions: readonly Expansion[],
    maxChars = MAX_CONTEXT_CHARS,
): string {
    const frames = expansions.map(expansionFrame);
    const separatorChars = expansions.length * 2;
    const fixedChars =
        CONTEXT_HEADER.length +
        separatorChars +
        frames.reduce((total, frame) => total + frame.prefix.length + frame.suffix.length, 0);
    let remaining = Math.max(0, maxChars - fixedChars);

    const formatted = expansions.map((expansion, index) => {
        const pathsLeft = expansions.length - index;
        const share = Math.floor(remaining / pathsLeft);
        const text = truncateHead(expansion.text, share, CONTENT_TRUNCATION_MARKER);
        remaining -= text.length;
        const frame = frames[index];
        return `${frame?.prefix ?? ""}${text}${frame?.suffix ?? ""}`;
    });

    return truncateHead(
        [CONTEXT_HEADER, ...formatted].join("\n\n"),
        maxChars,
        CONTENT_TRUNCATION_MARKER,
    );
}

function expansionKey(expansion: Expansion): string {
    return JSON.stringify([
        expansion.absolutePath,
        expansion.mention.lineRange?.start,
        expansion.mention.lineRange?.end,
    ]);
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

export default function registerAtMentionContext(pi: ExtensionAPI) {
    registerInlineContextView(pi);
    const lastInjected = new Map<string, string>();
    const clear = () => lastInjected.clear();
    pi.on("session_start", clear);
    pi.on("session_compact", clear);
    pi.on("session_tree", clear);

    pi.on("message_end", async ({ message }, ctx) => {
        if (message.role !== "user") return;
        const mentions = parseAtMentions(messageText(message.content)).slice(0, MAX_MENTIONS);
        if (mentions.length === 0) return;

        const expansions = (
            await Promise.all(
                mentions.map((mention) => expandMention(ctx.cwd, mention, ctx.signal)),
            )
        ).filter((expansion): expansion is Expansion => expansion !== null);
        const changed = expansions.filter(
            (expansion) => lastInjected.get(expansionKey(expansion)) !== expansion.text,
        );
        if (changed.length === 0) return;

        const content = formatAtMentionContext(changed);
        for (const expansion of changed) {
            lastInjected.set(expansionKey(expansion), expansion.text);
        }
        return {
            message: {
                ...message,
                content: appendContextToMessageContent(message.content, content),
            },
        };
    });
}
