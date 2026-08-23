import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { type AgentPaneRecord, sortByAttention } from "../domain/session-tracker.ts";
import { parseSessionTreeJsonl, renderSessionTree } from "../domain/session-tree.ts";

export interface PaneTarget {
    target: string;
    label: string;
}

export interface PreviewDependencies {
    readSession?: (paneId: string) => string | undefined;
    capturePane?: (paneId: string) => string;
}

function oneLine(output: string): string {
    return output.replace(/\r?\n$/u, "");
}

function singleLine(text: string): string {
    // Pane names, titles, and paths are display data, never terminal controls or extra rows.
    // biome-ignore lint/suspicious/noControlCharactersInRegex: strip terminal controls from display data
    return text.replace(/[\x00-\x1f\x7f-\x9f]/gu, " ");
}

export function parseTmuxPanes(output: string): Map<string, PaneTarget> {
    const panes = new Map<string, PaneTarget>();
    for (const line of output.trimEnd().split("\n")) {
        const [id, target, ...label] = line.split("\t");
        if (!id) continue;
        panes.set(id, {
            target: target ?? "",
            label: singleLine(label.join(" ")),
        });
    }
    return panes;
}

export function buildPickerRows(
    records: readonly AgentPaneRecord[],
    panes: ReadonlyMap<string, PaneTarget>,
): string[] {
    return sortByAttention(records).flatMap((record) => {
        const pane = panes.get(record.paneId);
        if (!pane) return [];
        const title = record.title ? `${singleLine(record.title)} · ` : "";
        return [
            `${record.paneId}\t${pane.target}\t${record.state.padEnd(16)}  ${pane.label}  ${title}${singleLine(record.cwd)}`,
        ];
    });
}

function listPanes(): Map<string, PaneTarget> {
    return parseTmuxPanes(
        execFileSync(
            "tmux",
            [
                "list-panes",
                "-a",
                "-F",
                "#{pane_id}\t#{session_id}:#{window_id}.#{pane_id}\t#{session_name}:#{window_index}:#{window_name}.#{pane_index}",
            ],
            { encoding: "utf8" },
        ),
    );
}

function sessionFileForPane(paneId: string): string | undefined {
    try {
        const value = oneLine(
            execFileSync("tmux", ["show-options", "-pqv", "-t", paneId, "@pidev_session_file"], {
                encoding: "utf8",
            }),
        );
        return value || undefined;
    } catch {
        return undefined;
    }
}

function captureTmuxPane(paneId: string): string {
    return oneLine(
        execFileSync("tmux", ["capture-pane", "-e", "-p", "-t", paneId], {
            encoding: "utf8",
            maxBuffer: 4 * 1024 * 1024,
        }),
    );
}

export function previewPane(paneId: string, dependencies: PreviewDependencies = {}): string {
    const readSession =
        dependencies.readSession ??
        ((id: string) => {
            const file = sessionFileForPane(id);
            return file === undefined ? undefined : readFileSync(file, "utf8");
        });
    try {
        const content = readSession(paneId);
        if (content !== undefined) return renderSessionTree(parseSessionTreeJsonl(content));
    } catch {
        // Missing, corrupt, or too-new session files fall back to the live pane.
    }
    try {
        return (dependencies.capturePane ?? captureTmuxPane)(paneId) || "(empty pane)";
    } catch {
        return "Pane preview unavailable.";
    }
}

function shellQuote(value: string): string {
    return `'${value.replace(/'/gu, "'\\''")}'`;
}

export function previewCommand(
    cliPath = process.argv[1] ?? fileURLToPath(new URL("./cli.ts", import.meta.url)),
): string {
    return `${shellQuote(process.execPath)} ${shellQuote(resolve(cliPath))} preview {1}`;
}

export function pickPane(records: readonly AgentPaneRecord[], targetClient?: string): void {
    const rows = buildPickerRows(records, listPanes());
    if (rows.length === 0) throw new Error("no tracked Pi panes in this tmux server");
    const result = spawnSync(
        "fzf",
        [
            "--no-multi",
            "--no-sort",
            "--layout=reverse",
            "--delimiter=\t",
            "--with-nth=3..",
            "--prompt=Pi sessions> ",
            "--header=Enter: focus · Ctrl-U/D: scroll preview · Ctrl-R: refresh · Esc: cancel",
            `--preview=${previewCommand()}`,
            "--preview-window=right,60%,nowrap",
            "--bind=ctrl-d:preview-half-page-down,ctrl-u:preview-half-page-up,ctrl-r:refresh-preview",
        ],
        {
            input: `${rows.join("\n")}\n`,
            encoding: "utf8",
            stdio: ["pipe", "pipe", "inherit"],
            // This widget owns fzf's input/output protocol and key bindings.
            env: { ...process.env, FZF_DEFAULT_OPTS: "", FZF_DEFAULT_OPTS_FILE: "" },
        },
    );
    if (result.error) throw result.error;
    if (result.status === 1 || result.status === 130) return;
    if (result.status !== 0) throw new Error(`fzf failed (${result.signal ?? result.status})`);
    const selected = result.stdout.trimEnd();
    if (!rows.includes(selected)) throw new Error("invalid fzf selection");
    const [, target] = selected.split("\t");
    if (!target) throw new Error("invalid fzf selection");
    // Keep the displayed window even when linked, and focus through the popup's tmux server.
    execFileSync(
        "tmux",
        ["switch-client", ...(targetClient ? ["-c", targetClient] : []), "-t", target],
        { stdio: "inherit" },
    );
}
