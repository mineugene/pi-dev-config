import type { WaitAgentStatus } from "../../state/types.ts";

export function lifecycleStatusLabel(status: WaitAgentStatus, pendingInitLabel: string): string {
    if (typeof status === "string") return status === "pending_init" ? pendingInitLabel : status;
    if ("completed" in status) return "completed";
    return "errored";
}
