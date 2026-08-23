import { readFileSync } from "node:fs";
import { basename, resolve } from "node:path";

import {
    DynamicBorder,
    type ExtensionAPI,
    type ExtensionCommandContext,
    getMarkdownTheme,
} from "@earendil-works/pi-coding-agent";
import {
    Container,
    Key,
    Markdown,
    matchesKey,
    ScrollView,
    Text,
    type TUI,
} from "@earendil-works/pi-tui";

import { isPlainRecord } from "../../../shared/domain/record.ts";

class MarkdownScrollView extends ScrollView {
    constructor(
        content: Container,
        private readonly tui: TUI,
        private readonly done: () => void,
    ) {
        super(content, { primary: true, scrollbar: "auto" });
    }

    handleInput(data: string): void {
        if (matchesKey(data, Key.escape) || matchesKey(data, Key.enter) || data === "q") {
            this.done();
            return;
        }

        const page = Math.max(1, this.viewportHeight - 2);
        if (matchesKey(data, Key.up) || data === "k") this.scrollBy(-1);
        else if (matchesKey(data, Key.down) || data === "j") this.scrollBy(1);
        else if (matchesKey(data, Key.pageUp) || matchesKey(data, Key.shift("up"))) {
            this.scrollBy(-page);
        } else if (matchesKey(data, Key.pageDown) || matchesKey(data, Key.shift("down"))) {
            this.scrollBy(page);
        } else if (matchesKey(data, Key.home) || data === "g") this.scrollToStart();
        else if (matchesKey(data, Key.end) || data === "G") this.scrollToEnd();
        else return;
        this.tui.requestRender();
    }
}

function assistantText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    const parts: string[] = [];
    for (const part of content) {
        if (isPlainRecord(part) && part.type === "text" && typeof part.text === "string") {
            parts.push(part.text);
        }
    }
    return parts.join("\n");
}

function latestAssistantText(entries: readonly unknown[]): string | undefined {
    for (let index = entries.length - 1; index >= 0; index--) {
        const entry = entries[index];
        if (!isPlainRecord(entry) || entry.type !== "message") continue;
        const message = entry.message;
        if (!isPlainRecord(message) || message.role !== "assistant") continue;
        const text = assistantText(message.content).trim();
        if (text) return text;
    }
    return undefined;
}

async function showMarkdown(ctx: ExtensionCommandContext, title: string, markdown: string) {
    await ctx.ui.custom<void>(
        (tui, theme, _keybindings, done) => {
            const content = new Container();
            const border = new DynamicBorder((s: string) => theme.fg("accent", s));
            content.addChild(border);
            content.addChild(new Text(theme.fg("accent", theme.bold(title)), 1, 0));
            content.addChild(new Markdown(markdown, 1, 1, getMarkdownTheme()));
            content.addChild(
                new Text(theme.fg("dim", "↑↓/j/k scroll  pgup/pgdn  home/end  esc/q close"), 1, 0),
            );
            content.addChild(border);
            return new MarkdownScrollView(content, tui, () => done());
        },
        {
            overlay: true,
            overlayOptions: {
                width: "90%",
                maxHeight: "90%",
                anchor: "center",
                margin: 1,
            },
        },
    );
}

export default function registerMarkdownViewer(pi: ExtensionAPI): void {
    pi.registerCommand("markdown", {
        description: "View a Markdown file in a scrollable overlay",
        handler: async (args, ctx) => {
            const target = args.trim();
            if (!target) {
                ctx.ui.notify("Usage: /markdown <file>", "warning");
                return;
            }

            const path = resolve(ctx.cwd, target);
            let markdown: string;
            try {
                markdown = readFileSync(path, "utf8");
            } catch {
                ctx.ui.notify(`Could not read Markdown file: ${path}`, "error");
                return;
            }

            if (ctx.mode !== "tui") {
                ctx.ui.notify(markdown, "info");
                return;
            }

            await showMarkdown(ctx, basename(path), markdown);
        },
    });

    pi.registerCommand("preview", {
        description: "Preview the latest assistant response in a scrollable overlay",
        handler: async (_args, ctx) => {
            const markdown = latestAssistantText(ctx.sessionManager.getBranch());
            if (!markdown) {
                ctx.ui.notify("No assistant response to preview.", "warning");
                return;
            }

            if (ctx.mode !== "tui") {
                ctx.ui.notify(markdown, "info");
                return;
            }

            await showMarkdown(ctx, "Latest assistant response", markdown);
        },
    });
}
