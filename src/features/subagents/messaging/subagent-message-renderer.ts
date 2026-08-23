import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { renderSubagentMessage } from "../ui/receipts/subagent-message-render.ts";
import type { SubagentMessageDetails } from "./subagent-messages.ts";

export function registerSubagentMessageRenderer(pi: Pick<ExtensionAPI, "registerMessageRenderer">) {
    pi.registerMessageRenderer<SubagentMessageDetails>(
        "subagent-message",
        (message, { expanded }, theme) => {
            if (!message.details) return undefined;
            return renderSubagentMessage(message.details, expanded, theme);
        },
    );
}
