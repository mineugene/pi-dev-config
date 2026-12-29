import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

import { askPermission } from "./permission-dialog.ts";

type Dialog = {
    render(width: number): string[];
    handleInput(data: string): void;
    handleMouse?(event: unknown): unknown;
};

const theme = { fg: (_colour: string, text: string) => text } as never;
const KEY_IDS: Record<string, string> = {
    up: "tui.select.up",
    down: "tui.select.down",
    enter: "tui.select.confirm",
    escape: "tui.select.cancel",
};
const keys = { matches: (data: string, id: string) => KEY_IDS[data] === id };

const request = {
    title: "Allow this shell command?",
    target: Array.from({ length: 9 }, (_, i) => `line ${i + 1}`).join("\n"),
    details: ["Effects: read."],
    choices: ["Allow once", "Deny"],
    fallbackTitle: "fallback",
};

/** Opens the dialog through askPermission and hands back the component plus its result. */
const openDialogs: Dialog[] = [];

afterEach(() => {
    for (const dialog of openDialogs.splice(0)) dialog.handleInput("escape");
});

async function openDialog(
    input: typeof request & { rationale?: string } = request,
    options: { rows?: number } = {},
) {
    let dialog: Dialog | undefined;
    const custom = vi.fn((factory: (...args: unknown[]) => Dialog, _options: unknown) => {
        const tui = {
            requestRender: vi.fn(),
            ...(options.rows === undefined ? {} : { terminal: { rows: options.rows } }),
        };
        dialog = factory(tui, theme, keys, (choice: unknown) => {
            result = Promise.resolve(choice as string | undefined);
        });
        openDialogs.push(dialog);
        return result;
    });
    let result: Promise<string | undefined> = new Promise(() => {});
    const ctx = { mode: "tui", ui: { custom, select: vi.fn() } } as unknown as ExtensionContext;
    void askPermission(ctx, input);
    return { custom, dialog: () => dialog as Dialog, result: () => result };
}

describe("askPermission", () => {
    it("shows its position among queued permission prompts", async () => {
        const first = await openDialog();
        const second = await openDialog({ ...request, target: "line 9" });
        expect(first.dialog().render(80).join("\n")).toContain("Allow this shell command? (1/2)");
        expect(second.dialog().render(80).join("\n")).toContain("Allow this shell command? (2/2)");
        first.dialog().handleInput("enter");
        expect(second.dialog().render(80).join("\n")).toContain("Allow this shell command? (1/1)");
    });

    it("coalesces identical queued prompts and shares their choice", async () => {
        const dialogs: Dialog[] = [];
        const custom = vi.fn((factory: (...args: unknown[]) => Dialog, _options: unknown) => {
            const dialog = factory({ requestRender: vi.fn() }, theme, keys, (choice: unknown) => {
                results.push(choice as string | undefined);
            });
            dialogs.push(dialog);
            openDialogs.push(dialog);
            return new Promise<string | undefined>(() => {});
        });
        const results: Array<string | undefined> = [];
        const ctx = {
            mode: "tui",
            ui: { custom, select: vi.fn() },
        } as unknown as ExtensionContext;

        const first = askPermission(ctx, request);
        const second = askPermission(ctx, request);
        expect(custom).toHaveBeenCalledTimes(1);
        expect(dialogs[0]?.render(80).join("\n")).toContain("Allow this shell command? (1/1)");

        dialogs[0]?.handleInput("enter");
        await expect(Promise.all([first, second])).resolves.toEqual(["Allow once", "Allow once"]);
    });

    it("opens a blocking bottom overlay", async () => {
        const { custom } = await openDialog();
        expect(custom).toHaveBeenCalledWith(
            expect.any(Function),
            expect.objectContaining({
                overlay: true,
                overlayOptions: expect.objectContaining({
                    anchor: "bottom-center",
                    margin: expect.objectContaining({ bottom: 3 }),
                }),
                blocked: { kind: "permission", message: "Allow this shell command?" },
            }),
        );
    });

    it("shows the full multi-line command, and selects with enter", async () => {
        const { dialog, result } = await openDialog();
        const text = dialog().render(80).join("\n");
        expect(text).toContain("line 9");
        expect(text).not.toContain("more lines");
        dialog().handleInput("down");
        dialog().handleInput("enter");
        await expect(result()).resolves.toBe("Deny");
    });

    it("puts the title, command, then the reviewer rationale in that order", async () => {
        const { dialog } = await openDialog({ ...request, rationale: "Broad deletion." });
        const lines = dialog().render(80);
        expect(lines.slice(0, 3)).toEqual([
            "",
            expect.stringContaining("Allow this shell command?"),
            "  ",
        ]);
        expect(lines.indexOf("  Broad deletion.")).toBeGreaterThan(lines.indexOf("    line 4"));
        expect(lines.indexOf("  Broad deletion.")).toBeLessThan(lines.indexOf("  > Allow once"));
        expect(lines.slice(-2)).toEqual(["", ""]);
        const hint = lines.findIndex((line) => line.includes("up/down move"));
        expect(hint).toBeGreaterThan(0);
        expect(lines[hint - 1]?.trim()).toBe("");
    });

    it("wraps the whole permission prompt to the panel width", async () => {
        const rationale =
            "This command recursively deletes files outside the named workspace and cannot be approved automatically.";
        const longLine = `echo ${"x".repeat(100)} | cat && rm -rf build`;
        const { dialog } = await openDialog({ ...request, target: longLine, rationale });
        const lines = dialog().render(40);
        const text = lines.map((line) => line.trim()).join(" ");
        expect(text).toContain(rationale);
        expect(text.replaceAll(" ", "")).toContain(longLine.replaceAll(" ", ""));
        expect(text).not.toContain("...");
        expect(lines.every((line) => line.length <= 40)).toBe(true);
    });

    it("keeps controls visible, pads components, and compacts a long command", async () => {
        const { dialog } = await openDialog(undefined, { rows: 16 });
        const lines = dialog().render(80);
        const text = lines.join("\n");
        expect(lines.length).toBeLessThanOrEqual(13);
        expect(lines[0]).toBe("");
        expect(lines[1]).toContain("Allow this shell command?");
        expect(lines[2]).toBe("");
        expect(text).toContain("Allow once");
        expect(text).toContain("Deny");
        expect(text).toContain("up/down");
        expect(text).toContain("line 1");
        expect(text).toContain("line 2");
        expect(text).toContain("7 more lines, press e to expand");
        expect(text).not.toContain("line 9");
        expect(text).not.toContain("Effects: read.");
        const choicesIndex = lines.findIndex((line) => line.includes("> Allow once"));
        expect(lines[choicesIndex - 1]).toBe("");
        const hintIndex = lines.findIndex((line) => line.includes("up/down"));
        expect(lines[hintIndex - 1]).toBe("");
    });

    it("drops details before rationale when compacting", async () => {
        const details = ["effect one", "effect two", "effect three", "effect four"];
        const { dialog } = await openDialog(
            { ...request, target: "line 1\nline 2", rationale: "Review reason.", details },
            { rows: 15 },
        );
        const lines = dialog().render(80);
        const text = lines.join("\n");
        expect(lines[0]).toBe("");
        expect(text).toContain("line 1");
        expect(text).toContain("Review reason.");
        expect(text).not.toContain("effect one");
        expect(text).toContain("e expand");
        expect(text).toContain("Allow once");
        expect(text).toContain("Deny");
        expect(lines.join("\n")).not.toContain("\n\n\n");
    });

    it("expands and scrolls the body while controls stay pinned", async () => {
        const { dialog } = await openDialog(undefined, { rows: 16 });
        dialog().render(80);
        dialog().handleInput("e");
        const expanded = dialog().render(80);
        const expandedText = expanded.join("\n");
        expect(expandedText).toContain("e collapse");
        expect(expandedText).toContain("pgup/pgdn");
        expect(expandedText).toContain("Allow once");
        expect(expandedText).toContain("Deny");
        expect(expandedText).not.toContain("line 9");

        dialog().handleInput("\x1b[6~");
        const scrolled = dialog().render(80).join("\n");
        expect(scrolled).toContain("line 5");
        expect(scrolled).toContain("Allow once");

        dialog().handleInput("\x1b[F");
        const bottom = dialog().render(80).join("\n");
        expect(bottom).toContain("Effects: read.");
        expect(bottom).toContain("Allow once");
        expect(bottom).toContain("Deny");
    });

    it("scrolls the expanded body with the mouse wheel", async () => {
        const { dialog } = await openDialog(undefined, { rows: 16 });
        dialog().render(80);
        dialog().handleInput("e");
        dialog().render(80);
        dialog().handleMouse?.({ type: "wheel", wheelDelta: 3 });
        const text = dialog().render(80).join("\n");
        expect(text).toContain("line 4");
        expect(text).toContain("Allow once");
    });

    it("packs choices into the available rows on very small terminals", async () => {
        const { dialog } = await openDialog(
            {
                ...request,
                target: "one line",
                choices: ["Allow once", "Allow for this session", "Deny"],
            },
            { rows: 3 },
        );
        const lines = dialog().render(80);
        expect(lines).toHaveLength(1);
        const text = lines.join("\n");
        expect(text).toContain("Allow once");
        expect(text).toContain("Deny");
    });

    it("cancels on escape", async () => {
        const { dialog, result } = await openDialog();
        dialog().handleInput("escape");
        await expect(result()).resolves.toBeUndefined();
    });

    it("falls back to a select dialog without a TUI", async () => {
        const select = vi.fn().mockResolvedValue("Deny");
        const ctx = { mode: "rpc", ui: { select } } as unknown as ExtensionContext;
        await expect(askPermission(ctx, request)).resolves.toBe("Deny");
        expect(select).toHaveBeenCalledWith("fallback", ["Allow once", "Deny"], {
            blockedKind: "permission",
        });
    });
});
