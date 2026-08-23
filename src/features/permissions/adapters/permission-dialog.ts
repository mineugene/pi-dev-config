/**
 * Permission prompt as a bottom overlay. All content wraps to the panel width
 * so long commands and chains stay fully reviewable.
 */

import type { ExtensionContext, KeybindingsManager, Theme } from "@earendil-works/pi-coding-agent";
import { wrapTextWithAnsi } from "@earendil-works/pi-tui";

const INSET = "  ";
/** Rows of the status footer (two status lines plus one gap) that the popup must sit above. */
const FOOTER_ROWS = 3;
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

class PermissionDialog {
    private selected = 0;

    constructor(
        private readonly request: PermissionDialogRequest,
        private readonly theme: Theme,
        private readonly keybindings: KeybindingsManager,
        private readonly tuiRequestRender: () => void,
        private readonly done: (choice: string | undefined) => void,
    ) {}

    render(width: number): string[] {
        const { theme, request } = this;
        const inner = Math.max(1, width - INSET.length * 2);
        const position = request.queuePosition?.();
        const title = position
            ? `${request.title} (${position.current}/${position.total})`
            : request.title;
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
        } else {
            return;
        }
        this.tuiRequestRender();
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
        queuePosition: () => ({
            current: queuedDialogs.indexOf(activeEntry.queueEntry) + 1,
            total: queuedDialogs.length,
        }),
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
                );
            },
            {
                overlay: true,
                overlayOptions: {
                    anchor: "bottom-center",
                    width: "80%",
                    maxHeight: "70%",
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
