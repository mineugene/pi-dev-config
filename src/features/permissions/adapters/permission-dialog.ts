/**
 * Permission prompt as a bottom overlay. Controls stay pinned while long content
 * compacts or scrolls within the remaining rows.
 */

import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import {
    Key,
    matchesKey,
    type TuiMouseEvent,
    type TuiMouseEventResult,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";

const INSET = "  ";
/** Rows of the status footer (two status lines plus one gap) that the popup must sit above. */
const FOOTER_ROWS = 3;
const OVERLAY_MAX_HEIGHT = "100%" as const;
const queuedDialogs: object[] = [];

interface PermissionWaiter {
    readonly resolve: (choice: string | undefined) => void;
    readonly signal: AbortSignal | undefined;
    onAbort?: () => void;
}

interface PendingPermission {
    readonly key: string;
    readonly queueEntry: object;
    readonly waiters: Set<PermissionWaiter>;
    finish?: (choice: string | undefined) => void;
    closed: boolean;
}

const pendingPermissions = new Map<string, PendingPermission>();

export interface PermissionDialogRequest {
    title: string;
    /** Command or resource being requested. */
    target: string;
    /** Why the automode reviewer handed the call to the user. */
    rationale?: string;
    /** Dim detail lines such as effects, reasons, or similar command families. */
    details: readonly string[];
    choices: readonly string[];
    /** Plain-text prompt for hosts without a TUI. */
    fallbackTitle: string;
    queuePosition?: () => { current: number; total: number };
}

function maxDialogRows(terminalRows: number | undefined): number {
    if (terminalRows === undefined || !Number.isFinite(terminalRows)) {
        return Number.POSITIVE_INFINITY;
    }
    return Math.max(1, terminalRows - FOOTER_ROWS);
}

function tightHint(
    width: number,
    options: { scrollable: boolean; expandable: boolean; expanded: boolean },
): string {
    const expand = options.expanded ? "e collapse" : "e expand";
    const candidates = [
        [
            "up/down move",
            ...(options.scrollable ? ["pgup/pgdn scroll"] : []),
            ...(options.expandable ? [expand] : []),
            "enter select",
            "esc deny",
        ],
        [
            "up/down select",
            ...(options.scrollable ? ["pgup/pgdn scroll"] : []),
            ...(options.expandable ? [expand] : []),
            "enter",
            "esc",
        ],
        [
            "up/down",
            ...(options.scrollable ? ["pgup/pgdn"] : []),
            ...(options.expandable ? [expand] : []),
            "enter",
            "esc",
        ],
        [
            "up/down",
            ...(options.scrollable ? ["pgup/pgdn"] : []),
            ...(options.expandable ? ["e"] : []),
            "enter",
            "esc",
        ],
    ];
    for (const parts of candidates) {
        const hint = parts.join(" · ");
        if (visibleWidth(hint) <= width) return hint;
    }
    return truncateToWidth(`up/down · enter · esc`, width);
}

function clampedCommand(
    commandLines: readonly string[],
    budget: number,
    width: number,
    theme: Theme,
): string[] {
    if (budget <= 0) return [];
    if (budget === 1) return [commandLines[0] ?? ""];
    const previewCount = Math.min(2, budget - 1, commandLines.length);
    const hiddenCount = commandLines.length - previewCount;
    if (hiddenCount <= 0) return commandLines.slice(0, budget);
    const notice = theme.fg(
        "muted",
        `${hiddenCount} more line${hiddenCount === 1 ? "" : "s"}, press e to expand`,
    );
    return [...commandLines.slice(0, previewCount), truncateToWidth(notice, width)];
}

function packChoiceRows(lines: readonly string[], rowCount: number, width: number): string[] {
    if (rowCount <= 0) return [];
    if (lines.length <= rowCount) return [...lines];
    const rows: string[][] = Array.from({ length: rowCount }, () => []);
    const perRow = Math.ceil(lines.length / rowCount);
    lines.forEach((line, index) => {
        rows[Math.min(rowCount - 1, Math.floor(index / perRow))]?.push(line);
    });
    return rows.map((row) => truncateToWidth(row.join("  "), width));
}

class PermissionDialog {
    private selected = 0;
    private expanded = false;
    private scrollTop = 0;
    private bodyViewport = 0;
    private bodyLineCount = 0;
    private compactAvailable = false;

    constructor(
        private readonly request: PermissionDialogRequest,
        private readonly theme: Theme,
        private readonly keybindings: KeybindingsManager,
        private readonly tuiRequestRender: () => void,
        private readonly done: (choice: string | undefined) => void,
        private readonly maxRows: () => number,
    ) {}

    render(width: number): string[] {
        const inner = Math.max(1, width - INSET.length * 2);
        const position = this.request.queuePosition?.();
        const title = position
            ? `${this.request.title} (${position.current}/${position.total})`
            : this.request.title;
        const normal = this.renderFull(inner, title);
        const limit = this.maxRows();
        if (normal.length <= limit) {
            this.compactAvailable = false;
            this.expanded = false;
            this.scrollTop = 0;
            this.bodyViewport = 0;
            this.bodyLineCount = 0;
            return normal;
        }
        return this.renderTight(inner, title, Math.max(1, Math.floor(limit)));
    }

    private renderFull(inner: number, title: string): string[] {
        const { theme, request } = this;
        const raw: string[] = [theme.fg("accent", title), ""];
        request.target.split("\n").forEach((line, index) => {
            raw.push(`${index === 0 ? "$ " : "  "}${line}`);
        });
        raw.push("");
        if (request.rationale) raw.push(request.rationale, "");
        for (const detail of request.details) raw.push(theme.fg("muted", detail));
        if (request.details.length > 0) raw.push("");
        request.choices.forEach((choice, index) => {
            const row = `${index === this.selected ? "> " : "  "}${choice}`;
            raw.push(index === this.selected ? theme.fg("accent", row) : row);
        });
        raw.push("", theme.fg("dim", "up/down move · enter select · esc deny"));
        const wrapped = raw.flatMap((line) => wrapTextWithAnsi(line, inner));
        return ["", ...wrapped.map((line) => INSET + line), "", ""];
    }

    private renderTight(inner: number, title: string, limit: number): string[] {
        const { theme, request } = this;
        const commandLines = request.target
            .split("\n")
            .flatMap((line, index) =>
                wrapTextWithAnsi(`${index === 0 ? "$ " : "  "}${line}`, inner),
            );
        const rationaleLines = request.rationale ? wrapTextWithAnsi(request.rationale, inner) : [];
        const detailLines = request.details.flatMap((detail) =>
            wrapTextWithAnsi(theme.fg("muted", detail), inner),
        );
        const choiceLines = request.choices.map((choice, index) => {
            const row = `${index === this.selected ? "> " : "  "}${choice}`;
            return truncateToWidth(index === this.selected ? theme.fg("accent", row) : row, inner);
        });
        const withHint = limit >= choiceLines.length + 1;
        const withTitle = withHint && limit >= choiceLines.length + 3;
        const contentRows = (withTitle ? 1 : 0) + 1 + choiceLines.length + (withHint ? 1 : 0);
        if (limit < contentRows) {
            const packedChoices = packChoiceRows(
                choiceLines,
                withHint ? Math.max(1, limit - 1) : limit,
                inner,
            );
            const lines = packedChoices.map((line) => INSET + line);
            if (withHint) {
                const hint = tightHint(inner, {
                    scrollable: false,
                    expandable: false,
                    expanded: false,
                });
                lines.push(INSET + theme.fg("dim", hint));
            }
            this.compactAvailable = false;
            this.bodyViewport = 0;
            this.bodyLineCount = 0;
            return lines.slice(0, limit);
        }

        const extraRows = limit - contentRows;
        const padding = {
            top: extraRows >= 1,
            titleBody: withTitle && extraRows >= 2,
            choicesHint: withHint && extraRows >= (withTitle ? 3 : 2),
            bodyChoices: extraRows >= (withTitle ? 4 : 3),
        };
        const paddingRows =
            (padding.top ? 1 : 0) +
            (padding.titleBody ? 1 : 0) +
            (padding.bodyChoices ? 1 : 0) +
            (padding.choicesHint ? 1 : 0);
        const bodyBudget = 1 + extraRows - paddingRows;
        const fullBody = [
            ...commandLines,
            ...(rationaleLines.length > 0 ? ["", ...rationaleLines] : []),
            ...(detailLines.length > 0 ? ["", ...detailLines] : []),
        ];
        const commandAndRationale = [
            ...commandLines,
            ...(rationaleLines.length > 0 ? ["", ...rationaleLines] : []),
        ];
        let collapsedBody: string[];
        let hidden = false;
        if (fullBody.length <= bodyBudget) {
            collapsedBody = fullBody;
        } else if (detailLines.length > 0 && commandAndRationale.length <= bodyBudget) {
            collapsedBody = commandAndRationale;
            hidden = true;
        } else if (rationaleLines.length > 0 && commandLines.length <= bodyBudget) {
            collapsedBody = commandLines;
            hidden = true;
        } else {
            collapsedBody = clampedCommand(commandLines, bodyBudget, inner, theme);
            hidden = true;
        }
        const expandable = hidden && bodyBudget > 0;
        this.compactAvailable = expandable;
        const bodySource = expandable && this.expanded ? fullBody : collapsedBody;
        const bodyViewport = bodyBudget;
        const maxScroll = Math.max(0, bodySource.length - bodyViewport);
        this.scrollTop = Math.max(0, Math.min(this.scrollTop, maxScroll));
        const visibleBody =
            bodyViewport > 0 ? bodySource.slice(this.scrollTop, this.scrollTop + bodyViewport) : [];
        this.bodyViewport = Math.max(bodyViewport, 0);
        this.bodyLineCount = bodyViewport > 0 ? bodySource.length : 0;
        const scrollable = bodyViewport > 0 && bodySource.length > bodyViewport;
        const hint = tightHint(inner, {
            scrollable,
            expandable,
            expanded: this.expanded,
        });
        const lines: string[] = [];
        if (padding.top) lines.push("");
        if (withTitle) lines.push(INSET + truncateToWidth(theme.fg("accent", title), inner));
        if (padding.titleBody) lines.push("");
        for (const line of visibleBody) lines.push(INSET + line);
        if (padding.bodyChoices) lines.push("");
        lines.push(...choiceLines.map((line) => INSET + line));
        if (padding.choicesHint) lines.push("");
        if (withHint) lines.push(INSET + theme.fg("dim", hint));
        return lines;
    }

    private scrollBody(delta: number): boolean {
        const maxScroll = Math.max(0, this.bodyLineCount - this.bodyViewport);
        const next = Math.max(0, Math.min(maxScroll, this.scrollTop + delta));
        if (next === this.scrollTop) return false;
        this.scrollTop = next;
        return true;
    }

    handleInput(data: string): void {
        const { keybindings, request } = this;
        if (keybindings.matches(data, "tui.select.up")) {
            this.selected = (this.selected - 1 + request.choices.length) % request.choices.length;
        } else if (keybindings.matches(data, "tui.select.down")) {
            this.selected = (this.selected + 1) % request.choices.length;
        } else if (keybindings.matches(data, "tui.select.confirm")) {
            this.done(request.choices[this.selected]);
            return;
        } else if (keybindings.matches(data, "tui.select.cancel")) {
            this.done(undefined);
            return;
        } else if (matchesKey(data, Key.pageUp)) {
            if (!this.scrollBody(-Math.max(1, this.bodyViewport - 1))) return;
        } else if (matchesKey(data, Key.pageDown)) {
            if (!this.scrollBody(Math.max(1, this.bodyViewport - 1))) return;
        } else if (matchesKey(data, Key.home)) {
            if (!this.scrollBody(-this.scrollTop)) return;
        } else if (matchesKey(data, Key.end)) {
            if (!this.scrollBody(this.bodyLineCount)) return;
        } else if ((data === "e" || data === "E") && this.compactAvailable) {
            this.expanded = !this.expanded;
            this.scrollTop = 0;
        } else {
            return;
        }
        this.tuiRequestRender();
    }

    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
        if (event.type !== "wheel" || event.wheelDelta === undefined) return undefined;
        if (!this.scrollBody(event.wheelDelta)) return undefined;
        return { handled: true };
    }

    invalidate(): void {}
}

function permissionRequestKey(request: PermissionDialogRequest): string {
    return JSON.stringify({
        title: request.title,
        target: request.target,
        rationale: request.rationale ?? null,
        details: request.details,
        choices: request.choices,
    });
}

function finishPendingPermission(entry: PendingPermission, choice: string | undefined): void {
    if (entry.closed) return;
    entry.closed = true;
    const index = queuedDialogs.indexOf(entry.queueEntry);
    if (index !== -1) queuedDialogs.splice(index, 1);
    if (pendingPermissions.get(entry.key) === entry) pendingPermissions.delete(entry.key);
    for (const waiter of [...entry.waiters]) {
        if (waiter.signal && waiter.onAbort) {
            waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        entry.waiters.delete(waiter);
        waiter.resolve(choice);
    }
}

function waitForPermission(
    entry: PendingPermission,
    signal: AbortSignal | undefined,
): Promise<string | undefined> {
    return new Promise((resolve) => {
        if (signal?.aborted) {
            resolve(undefined);
            return;
        }
        const waiter: PermissionWaiter = { resolve, signal };
        const onAbort = () => {
            if (!entry.waiters.delete(waiter)) return;
            signal?.removeEventListener("abort", onAbort);
            resolve(undefined);
            if (entry.closed || entry.waiters.size > 0) return;
            if (entry.finish) entry.finish(undefined);
            else finishPendingPermission(entry, undefined);
        };
        waiter.onAbort = onAbort;
        entry.waiters.add(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** Ask for a permission choice. Returns the chosen label, or undefined when cancelled. */
export async function askPermission(
    ctx: ExtensionContext,
    request: PermissionDialogRequest,
    options: { signal?: AbortSignal } = {},
): Promise<string | undefined> {
    const signal = options.signal;
    if (ctx.mode !== "tui") {
        return ctx.ui.select(request.fallbackTitle, [...request.choices], {
            blockedKind: "permission",
            ...(signal === undefined ? {} : { signal }),
        });
    }
    if (signal?.aborted) return undefined;

    const key = permissionRequestKey(request);
    let entry = pendingPermissions.get(key);
    const isNew = entry === undefined;
    if (entry === undefined) {
        entry = {
            key,
            queueEntry: {},
            waiters: new Set(),
            closed: false,
        };
        pendingPermissions.set(key, entry);
        queuedDialogs.push(entry.queueEntry);
    }
    const activeEntry = entry;
    const result = waitForPermission(activeEntry, signal);
    if (!isNew) return result;

    const dialogRequest: PermissionDialogRequest = {
        ...request,
        queuePosition:
            request.queuePosition ??
            (() => ({
                current: queuedDialogs.indexOf(activeEntry.queueEntry) + 1,
                total: queuedDialogs.length,
            })),
    };
    let hostResult: Promise<string | undefined>;
    try {
        hostResult = ctx.ui.custom<string | undefined>(
            (tui, theme, keybindings, done) => {
                const finish = (choice: string | undefined) => {
                    if (activeEntry.closed) return;
                    finishPendingPermission(activeEntry, choice);
                    done(choice);
                };
                activeEntry.finish = finish;
                return new PermissionDialog(
                    dialogRequest,
                    theme,
                    keybindings,
                    () => tui.requestRender(),
                    finish,
                    () => maxDialogRows(tui.terminal?.rows),
                );
            },
            {
                overlay: true,
                overlayOptions: {
                    anchor: "bottom-center",
                    width: "80%",
                    maxHeight: OVERLAY_MAX_HEIGHT,
                    margin: { bottom: FOOTER_ROWS, left: 2, right: 2 },
                },
                blocked: { kind: "permission", message: request.title },
            },
        );
    } catch (error) {
        finishPendingPermission(activeEntry, undefined);
        throw error;
    }
    void hostResult.catch(() => finishPendingPermission(activeEntry, undefined));
    return result;
}
