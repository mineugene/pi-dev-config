/** Direct subagent control tools registered by this extension. */
export const SUBAGENT_TOOL_NAMES = {
    SPAWN: "spawn_agent",
    SEND_MESSAGE: "send_message",
    FOLLOWUP_TASK: "followup_task",
    WAIT: "wait_agent",
    INTERRUPT: "interrupt_agent",
    LIST: "list_agents",
} as const;
