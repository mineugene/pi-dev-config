import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { ApprovalRequest, BashGateDecision } from "../approval/events.ts";
import { formatPermissionPrompt } from "../approval/events.ts";
import type { AgentManager } from "../lifecycle/agent-manager.ts";
import type { AgentActivity } from "../ui/agent-format.ts";
import { ConversationViewer } from "../ui/conversation-viewer.ts";
import type { FleetList } from "../ui/fleet-list.ts";

export interface ApprovalBrokerDeps {
    getContext: () => ExtensionContext | undefined;
    manager: AgentManager;
    fleet: FleetList;
    agentActivity: Map<string, AgentActivity>;
}

/** Broker parent-side interactive approval for gated subagent Bash calls. */
export function createSubagentApprovalHandler(
    deps: ApprovalBrokerDeps,
): (request: ApprovalRequest) => Promise<BashGateDecision> {
    const { getContext, manager, fleet, agentActivity } = deps;
    return async (request) => {
        const ctx = getContext();
        if (ctx?.hasUI === false || !ctx?.ui) return "deny";
        const ui = ctx.ui;
        if (request.agentId)
            fleet.setWaitingForBashApproval(request.agentId, request.requestId, request.command);
        try {
            const prompt = formatPermissionPrompt(request.command, request.reasons, request.title);
            const allowSession = "Allow similar commands this session";
            for (;;) {
                const record = request.agentId ? manager.getRecord(request.agentId) : undefined;
                const viewConversation = record?.session ? "View conversation" : undefined;
                const choice = await ui.select(prompt, [
                    "Allow once",
                    allowSession,
                    ...(viewConversation ? [viewConversation] : []),
                    "Deny",
                ]);
                if (choice === viewConversation && record?.session) {
                    const session = record.session;
                    await ui.custom<undefined>(
                        (tui, theme, keybindings, done) =>
                            new ConversationViewer(
                                tui,
                                session,
                                record,
                                agentActivity.get(record.id),
                                theme,
                                done,
                                undefined,
                                keybindings,
                            ),
                    );
                    continue;
                }
                return choice === allowSession
                    ? "allow-session"
                    : choice === "Allow once"
                      ? "allow"
                      : "deny";
            }
        } catch {
            return "deny";
        } finally {
            if (request.agentId)
                fleet.setWaitingForBashApproval(request.agentId, request.requestId);
        }
    };
}
