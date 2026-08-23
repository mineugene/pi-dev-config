import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { PiDevConfig } from "../../../shared/infra/config.ts";
import { isPiHelpPrompt, stripPiDocumentation } from "../domain/prompt-slim.ts";

/** Hide generic Pi help on coding turns while keeping an explicit help path. */
export default function registerPromptSlim(
    pi: ExtensionAPI,
    configRef: { current: PiDevConfig },
): void {
    pi.on("before_agent_start", (event) => {
        if (
            configRef.current.promptSlim?.enabled === false ||
            !("prompt" in event) ||
            isPiHelpPrompt(event.prompt)
        )
            return;
        const systemPrompt = stripPiDocumentation(event.systemPrompt);
        return systemPrompt === event.systemPrompt ? undefined : { systemPrompt };
    });

    pi.registerCommand("pi", {
        description: "Ask about Pi using its bundled documentation.",
        handler: async (args, ctx) => {
            await ctx.waitForIdle();
            const question =
                args.trim() || "Show the relevant Pi documentation and help me use Pi.";
            pi.sendUserMessage(`Pi help request: ${question}`);
        },
    });
}
