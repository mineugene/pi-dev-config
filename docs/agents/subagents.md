# Subagent guidance

Read this when changing feature tiers, agent prompts, tool allowlists, routing, grants, session data, or parent and child coordination.

Tier loading does not share state. Parent and child inheritance needs an explicit, tested path through session data, environment or config propagation, IPC, or an equivalent mechanism.

Do not infer that modes, grants, routing, session entries, tools, or UI state carry into a child. Define and test each data path. Preserve subagent isolation and explicit built-in tool allowlists.

The `core` feature tier runs in `PIDEV_SUBAGENT` children. Keep it limited to child-safe tools and gates. Foreground response-style prompts, persistent planning tools, and parent session controllers belong in `session` or `interactive` unless a specialised child design explicitly opts in.

Subagents have purpose-specific prompts. Do not inject the foreground `caveman` block, Ponytail runtime-mode block, or persistent `todo` tool by default. Keep `skills: false` and `inherit_context: false` on default specialised agents. Do not broaden either without a demonstrated need and regression tests.

Keep background lifecycle state separate from LLM tool exposure. Once subagent control tools are activated during a foreground session, activation is additive even after the current agent finishes. UI lifecycle state may still become idle or completed.

Named V2 tasks use canonical `/root/...` paths. Relative targets resolve beneath the caller's path, and `/root/...` addresses the tree root; every lookup still verifies ownership by root session. `fork_turns` accepts `all`, `none`, or a positive integer, and integer history is snapshotted before spawning. Native `scopedModels` constrain spawnable models and are passed into child sessions alongside configured model settings.

## Retained lifecycle

Agent records are durable conversations; loaded Pi sessions are disposable runtimes. A settled agent may unload under the shared execution/residency budget and retain its active conversation branch. Follow-up delivery reopens the retained runtime before queuing work. Generation numbers guard turn callbacks and completion reporting against old promises, and `interrupt_agent` interrupts the current turn without retiring the conversation.

Task delivery is manager-owned. Mail for an unloaded runtime is queued and flushed on load; pending mail blocks compaction and keeps an agent unsettled while task mail remains. Child runtime teardown retires descendants unless it belongs to an explicit runtime disposal or reopen. Closing an agent tears down its subtree and keeps a recoverable tombstone for internal reopening. Shutdown is idempotent and waits for started agents and runtime teardowns.

Worktree isolation, output transcripts, custom agents, model overrides, group completion notifications, and the interactive FleetView remain adapter-owned features layered on this lifecycle. Preserve them when changing manager generation, delivery, or close/reopen transitions.
