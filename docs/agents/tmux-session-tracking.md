# tmux session-tracking guidance

Read this when changing the tracker daemon, pane annotations, heartbeat recovery, topology, or attention state.

tmux owns session, window, and pane topology. The Pi session tracker contains only derived, reconstructible runtime state. Do not add durable task, workspace, or pane-orchestration state without a demonstrated feature need.

tmux pane IDs are canonical terminal endpoint identities. The Pi adapter owns a live process's reported state. The daemon is a disposable cache and aggregator. `@pidev_*` pane options are annotations and restart hints, not an authoritative database.

Compaction is derived working state: overlapping compactions keep the pane `working`, and abort or settlement restores the settled state. A heartbeat keeps an acknowledged `needs-input` state cleared until new work or a new classification sets it again.

The fzf picker preview is derived view state. It reads the pane's Pi session JSONL tree directly and falls back to a live tmux pane capture when that file is unavailable or unusable. Do not treat the preview output or `@pidev_session_file` as authoritative workspace state.

Tracker failure must not stop Pi or the tmux pane. Recovery state must remain reconstructible from live reports and tmux hints.

Each tracker registration owns a fresh runtime ID and monotonically increasing report sequence. A release only clears a record whose runtime ID matches, so a reloaded or concurrent extension instance cannot release another registration's pane.
