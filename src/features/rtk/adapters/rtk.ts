import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createLocalBashOperations } from "@earendil-works/pi-coding-agent";

const RTK_COMMAND = process.env.RTK_PATH || "rtk";
const REWRITE_TIMEOUT_MS = 2_000;
const RTK_NO_HOOK_WARNING =
    "[rtk] /!\\ No hook installed — run `rtk init -g` for automatic token savings";
const RTK_FIND_REWRITE = /\brtk\s+find(?:\s|$)/;
const BIOME_INVOCATION =
    /(?:^|[;&|]\s*)(?:(?:(?:npx|pnpm)(?:\s+exec)?\s+)?biome|npm\s+run\s+biome)(?:\s|$)/;
const BROKEN_BIOME_REWRITE = /\brtk\s+lint\s+(?!biome(?:\s|$))/;
const NATIVE_FIND_ONLY_SYNTAX =
    /(?:^|\s)(?:!|\\?[(),]|-(?:not|a|and|o|or|delete|exec(?:dir)?|fls|fprint0?|fprintf|ls|ok(?:dir)?|print0?|printf|prune|quit))(?=\s|$)/;
const HEREDOC_MARKER = /(?<!<)<<(?!<)-?\s*(['"]?)[A-Za-z_][\w-]*\1/;
const SHEBANG_LINE = /^\s*#!/;
const STDIN_SCRIPT =
    /(?:^|[;&|]\s*)(?:python3?|node|deno|bun|perl|ruby|(?:ba|z|k|da)?sh)\s+-(?:\s|$)/;
const SCRIPT_BODY_LINES = 8;
const SCRIPT_BODY_CHARS = 1_500;
const REWRITE_CACHE_LIMIT = 200;

interface RewriteOutcome {
    /** Rewritten command, or null when RTK offers no rewrite. */
    rewritten: string | null;
    /** RTK overran its timeout, so the rewrite is unusable and further spawns risk stalling. */
    timedOut: boolean;
}

export function shouldSkipRtkRewrite(command: string, rewritten: string): boolean {
    return RTK_FIND_REWRITE.test(rewritten) && NATIVE_FIND_ONLY_SYNTAX.test(command);
}

/**
 * A body that RTK rewrites is script text the agent wrote, not a command to
 * filter. RTK declines heredocs and stdin interpreters already; skipping them
 * here also keeps large bodies from spawning a rewrite that cannot apply.
 */
export function isScriptBodyCommand(command: string): boolean {
    if (HEREDOC_MARKER.test(command)) return true;
    if (SHEBANG_LINE.test(command)) return true;
    if (STDIN_SCRIPT.test(command)) return true;
    if (command.length > SCRIPT_BODY_CHARS) return true;
    return command.split("\n").length > SCRIPT_BODY_LINES;
}

/** RTK 0.49 drops Biome's executable name, making its otherwise native filter unrunnable. */
export function correctRtkRewrite(command: string, rewritten: string): string {
    if (!BIOME_INVOCATION.test(command)) return rewritten;
    return rewritten.replace(BROKEN_BIOME_REWRITE, "rtk lint biome ");
}

export function stripRtkNoHookWarning(raw: string): string {
    return raw
        .split(/(?<=\n)/)
        .filter((line) => line.replace(/\r?\n$/, "") !== RTK_NO_HOOK_WARNING)
        .join("");
}

export function createRtkNoHookWarningDataFilter(
    onData: (data: Buffer) => void,
): (data: Buffer) => void {
    let pending = "";

    return (data) => {
        pending += data.toString();
        const lines = pending.split(/(?<=\n)/);
        pending = pending.endsWith("\n") ? "" : (lines.pop() ?? "");

        for (const line of lines) {
            if (line.replace(/\r?\n$/, "") !== RTK_NO_HOOK_WARNING) onData(Buffer.from(line));
        }

        if (pending.length > RTK_NO_HOOK_WARNING.length + 2) {
            onData(Buffer.from(pending));
            pending = "";
        }
    };
}

const NOTICE_PREFIX = "RTK rewrite: ";
const NOTICE_SEPARATOR = " -> ";
const NOTICE_ARROW = "-> ";
/**
 * pi renders status notices through ThemedText (1 column of padding each side),
 * and its fullscreen transcript scrollbar reserves another column when always on.
 * Budget for both so a wrapped line fills the render width exactly instead of
 * overflowing into pi's own word wrap, which breaks at whatever space it can.
 */
const NOTICE_RESERVED_COLUMNS = 3;
const NOTICE_HANGING_INDENT = "    ";
/** Bash removes a backslash-newline pair, so a trailing ` \` rejoins the command. */
const NOTICE_CONTINUATION = " \\";

function terminalColumns(): number {
    return process.stdout.columns || Number(process.env.COLUMNS) || 80;
}

function cleanMessage(raw: string): string {
    return raw.replace(/\s+/g, " ").trim();
}

/**
 * Splits on whitespace outside quotes, so a break never lands inside a quoted
 * argument, where the shell would keep the backslash and change the command.
 */
function splitCommandAtoms(text: string): string[] {
    const atoms: string[] = [];
    let current = "";
    let quote: "'" | '"' | null = null;
    let escaped = false;

    for (const char of text) {
        if (quote === "'") {
            current += char;
            if (char === "'") quote = null;
            continue;
        }
        if (escaped) {
            current += char;
            escaped = false;
            continue;
        }
        if (char === "\\") {
            current += char;
            escaped = true;
            continue;
        }
        if (quote === '"') {
            current += char;
            if (char === '"') quote = null;
            continue;
        }
        if (char === "'" || char === '"') {
            quote = char;
            current += char;
            continue;
        }
        if (char === " " || char === "\t") {
            if (current !== "") atoms.push(current);
            current = "";
            continue;
        }
        current += char;
    }

    if (current !== "") atoms.push(current);
    return atoms;
}

/**
 * Fills a line up to `width`, marking every continued line with a trailing
 * backslash and indenting continuation lines by the hanging indent.
 */
function wrapNoticeLine(prefix: string, text: string, width: number): string[] {
    const atoms = splitCommandAtoms(cleanMessage(text));
    const lines: string[] = [];
    let linePrefix = prefix;
    let index = 0;

    while (index < atoms.length) {
        const remaining = atoms.slice(index).join(" ");
        if (linePrefix.length + remaining.length <= width) {
            lines.push(linePrefix + remaining);
            break;
        }

        const limit = width - NOTICE_CONTINUATION.length;
        let chunk = "";
        let used = 0;
        while (index + used < atoms.length) {
            const atom = atoms[index + used] ?? "";
            const candidate = chunk === "" ? atom : `${chunk} ${atom}`;
            if (linePrefix.length + candidate.length > limit) break;
            chunk = candidate;
            used++;
        }

        if (used === 0) {
            const atom = atoms[index] ?? "";
            const room = Math.max(1, limit - linePrefix.length);
            const head = atom.slice(0, room);
            lines.push(linePrefix + head + NOTICE_CONTINUATION);
            atoms[index] = atom.slice(head.length);
            if (atoms[index] === "") index++;
        } else {
            lines.push(linePrefix + chunk + NOTICE_CONTINUATION);
            index += used;
        }
        linePrefix = NOTICE_HANGING_INDENT;
    }

    return lines;
}

/** Keeps a multi-line command from flattening into one backslash-wrapped blob. */
function condenseCommand(command: string): string {
    const lines = command.split("\n").filter((line) => line.trim() !== "");
    const hidden = lines.length - 1;
    return hidden > 0 ? `${(lines[0] ?? "").trim()} (+${hidden} lines)` : command;
}

export function formatRewriteNotice(
    originalCommand: string,
    rewrittenCommand: string,
    columns = terminalColumns(),
): string {
    const content = columns - NOTICE_RESERVED_COLUMNS;
    const original = cleanMessage(condenseCommand(originalCommand));
    const rewritten = cleanMessage(condenseCommand(rewrittenCommand));
    const inline = `${NOTICE_PREFIX}${original}${NOTICE_SEPARATOR}${rewritten}`;

    if (content < NOTICE_PREFIX.length + NOTICE_ARROW.length || inline.length <= content) {
        return inline;
    }

    return [
        ...wrapNoticeLine(NOTICE_PREFIX, original, content),
        ...wrapNoticeLine(NOTICE_ARROW, rewritten, content),
    ].join("\n");
}

async function rewriteCommand(
    pi: ExtensionAPI,
    command: string,
    signal?: AbortSignal,
): Promise<RewriteOutcome> {
    if (isScriptBodyCommand(command)) return { rewritten: null, timedOut: false };

    const result = await pi.exec(RTK_COMMAND, ["rewrite", command], {
        timeout: REWRITE_TIMEOUT_MS,
        ...(signal === undefined ? {} : { signal }),
    });

    if (result.killed) return { rewritten: null, timedOut: signal?.aborted !== true };
    if (result.code !== 0 && result.code !== 3) return { rewritten: null, timedOut: false };
    const rewritten = result.stdout.trim();
    if (!rewritten || shouldSkipRtkRewrite(command, rewritten)) {
        return { rewritten: null, timedOut: false };
    }
    return { rewritten: correctRtkRewrite(command, rewritten), timedOut: false };
}

let availabilityProbe: Promise<boolean> | null = null;

/** A missing binary can appear mid-process (fresh install), so only success is cached. */
async function probeRtkAvailability(pi: ExtensionAPI): Promise<boolean> {
    availabilityProbe ??= pi
        .exec(RTK_COMMAND, ["--version"], { timeout: REWRITE_TIMEOUT_MS })
        .then((result) => result.code === 0)
        .then((available) => {
            if (!available) availabilityProbe = null;
            return available;
        });
    return availabilityProbe;
}

export default function registerRtk(pi: ExtensionAPI): void {
    const localBash = createLocalBashOperations();
    let rtkAvailable = true;
    let missingWarningShown = false;
    let rewriteTimedOut = false;
    const rewriteCache = new Map<string, string | null>();

    function warn(ctx: ExtensionContext, message: string): void {
        if (ctx.hasUI) ctx.ui.notify(message, "warning");
        else console.warn(message);
    }

    function cacheRewrite(command: string, rewritten: string | null): void {
        if (rewriteCache.size >= REWRITE_CACHE_LIMIT) {
            const oldest = rewriteCache.keys().next();
            if (!oldest.done) rewriteCache.delete(oldest.value);
        }
        rewriteCache.set(command, rewritten);
    }

    async function rewriteCached(
        ctx: ExtensionContext,
        command: string,
        signal?: AbortSignal,
    ): Promise<string | null> {
        if (rewriteCache.has(command)) return rewriteCache.get(command) ?? null;

        const { rewritten, timedOut } = await rewriteCommand(pi, command, signal);
        if (timedOut) {
            if (rtkAvailable) {
                rtkAvailable = false;
                rewriteTimedOut = true;
                missingWarningShown = true;
                warn(ctx, `[rtk] ${RTK_COMMAND} rewrite timed out — command rewrite disabled`);
            }
            return null;
        }

        cacheRewrite(command, rewritten);
        return rewritten;
    }

    pi.on("session_start", async (_event, ctx) => {
        if (rewriteTimedOut) return;

        try {
            rtkAvailable = await probeRtkAvailability(pi);
            if (!rtkAvailable && !missingWarningShown) {
                missingWarningShown = true;
                warn(ctx, `[rtk] ${RTK_COMMAND} binary not found — command rewrite disabled`);
            }
        } catch (err) {
            rtkAvailable = false;
            if (!missingWarningShown) {
                missingWarningShown = true;
                warn(ctx, `[rtk] failed to check ${RTK_COMMAND} — command rewrite disabled`);
                console.warn(err);
            }
        }
    });

    pi.on("user_bash", async (event, ctx) => {
        if (event.excludeFromContext) return undefined;
        if (process.env.RTK_DISABLED === "1") return undefined;
        if (!rtkAvailable) return undefined;

        return {
            operations: {
                exec: async (command, cwd, options) => {
                    let commandToRun = command;

                    if (
                        typeof command === "string" &&
                        command.trim() !== "" &&
                        !command.startsWith("rtk ")
                    ) {
                        const rewritten = await rewriteCached(ctx, command, options.signal);
                        if (rewritten && rewritten !== command) {
                            commandToRun = rewritten;
                            if (ctx.hasUI)
                                ctx.ui.notify(formatRewriteNotice(command, rewritten), "info");
                        }
                    }

                    const mayEmitNoHookWarning =
                        commandToRun !== command || command.startsWith("rtk ");

                    return localBash.exec(commandToRun, cwd, {
                        ...options,
                        ...(mayEmitNoHookWarning
                            ? { onData: createRtkNoHookWarningDataFilter(options.onData) }
                            : {}),
                    });
                },
            },
        };
    });

    pi.on("tool_result", async (event) => {
        if (event.toolName !== "bash") return undefined;
        if (
            !event.content.some(
                (item) => item.type === "text" && item.text.includes(RTK_NO_HOOK_WARNING),
            )
        ) {
            return undefined;
        }

        const content = event.content.map((item) =>
            item.type === "text" ? { ...item, text: stripRtkNoHookWarning(item.text) } : item,
        );
        return { content };
    });

    pi.on("tool_call", async (event, ctx) => {
        try {
            if (event.toolName !== "bash") return undefined;

            const command = event.input.command;
            if (typeof command !== "string" || command.trim() === "") return undefined;
            if (command.startsWith("rtk ")) return undefined;
            if (process.env.RTK_DISABLED === "1") return undefined;
            if (!rtkAvailable) return undefined;

            const rewritten = await rewriteCached(ctx, command, ctx.signal);
            if (!rewritten || rewritten === command) return undefined;

            event.input.command = rewritten;
            if (ctx.hasUI) ctx.ui.notify(formatRewriteNotice(command, rewritten), "info");
            return undefined;
        } catch (err) {
            console.warn(
                "[rtk] unexpected error in tool_call handler; passing through command",
                err,
            );
            return undefined;
        }
    });
}
