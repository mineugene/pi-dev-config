/**
 * Registers the paste-collapsing editor (see paste-editor.ts) as the input
 * component. Stands down when the modal vim editor is active, because VimEditor
 * extends PasteEditor and would be overwritten by a later setEditorComponent.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
    restoredInlineContextHistory,
    sanitizeInlineEditor,
} from "../../../shared/adapters/inline-context/editor.ts";
import { PasteEditor } from "../../../shared/adapters/paste-editor.ts";

export default function registerPaste(pi: ExtensionAPI, vimActive: () => boolean): void {
    pi.on("session_start", async (event, ctx) => {
        if (ctx.mode !== "tui" || vimActive()) return;
        const history = restoredInlineContextHistory(event, ctx);
        ctx.ui.setEditorComponent((tui, theme, keybindings) =>
            sanitizeInlineEditor(new PasteEditor(tui, theme, keybindings), history),
        );
    });
}
