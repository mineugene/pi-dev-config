# pi-dev-config

## Contents

- **Installation** - Home Manager and manual setup.
- **Configuration** - settings, web research, permissions, and model routing.
- **Features** - editing, workflow, visibility, guardrails, and commands.
- **tmux multi-session tracking** - attention state, navigation, and recovery.
- **Skills** - model-invoked references and user-invoked workflows.
- **Development** - environment, checks, and dependencies.
- **Credits** - upstream projects and licensing.

A personal [pi](https://pi.dev) coding-agent package for a vim-flavoured, fff-powered workflow. It bundles extensions, prompt templates, keybindings, a Tokyo Night theme, and the Ponytail skill suite. Every extension is optional. Forgejo is the source of truth; GitHub is a read-only mirror.

## Installation

### Home Manager

Add the repository to your flake inputs:

```nix
pi-dev-config = {
    url = "git+https://git.eugenemin.xyz/mineugene/pi-dev-config.git";
    inputs.nixpkgs.follows = "nixpkgs";
};
```

Import its Home Manager module:

```nix
imports = [ inputs.pi-dev-config.homeModules.default ];
```

The module enables pi, writes the bundled keybindings, selects the bundled `tokyo-night` theme, and installs this package from Forgejo on first startup. After rebuilding, start `pi` and run `/login`. Git, npm, and `rtk` must be available on `PATH`. tmux is optional; multi-session tracking activates only for Pi processes launched inside tmux.

### Manual

Requires Linux, Git, [pi](https://pi.dev), Node.js 22.19 or newer, and npm:

```bash
git clone https://git.eugenemin.xyz/mineugene/pi-dev-config.git ~/pi-dev-config
cd ~/pi-dev-config
nix develop # NixOS only
```

Install the package and user config:

```bash
npm ci
pi install .
mkdir -p ~/.pi/agent
ln -sfn "$PWD/keybindings.json" ~/.pi/agent/keybindings.json
cp -n pidev.json.example ~/.pi/agent/pidev.json
```

Select `tokyo-night` in `/settings`, then start `pi` in any project. The theme keeps the editor border colour fixed across thinking levels. To try this checkout without registering it:

```bash
pi --no-extensions -e ./src/index.ts
```

## Configuration

Configuration is optional. pi-dev-config reads:

- `~/.pi/agent/pidev.json` for global settings.
- `<project>/.pi/pidev.json` for project settings.

Project settings normally override global scalars. Objects merge by key and lists are unioned. Permissions instead compose restrictively, so project settings cannot weaken global decisions. Copy the starter instead of symlinking it so it stays editable.

`pidev.schema.json` is generated from `src/shared/infra/config-schema.ts`. Point `"$schema"` at it for editor completion and validation, while `//`-prefixed comment keys stay valid. Run `npm run schema:generate` after changing config; `npm run check` fails when the checked-in schema is stale.

The starter disables nothing, so `rtk` and `caveman` load by default. Add feature names to `disable` only when you want to turn them off.

```json
{
    "disable": [],
    "notifications": { "mode": "both" },
    "timer": { "enabled": true },
    "promptSlim": { "enabled": true },
    "web": {
        "search": { "limit": 5 },
        "read": { "maxTokens": 6000, "maxResponseBytes": 2097152, "timeoutMs": 10000 }
    },
    "read": {
        "grepGateKb": 256,
        "grepGateBypass": ["pdf", "*.wasm"]
    },
    "routing": {
        "defaultPreset": "general",
        "presets": {
            "general": {
                "fast": [
                    { "model": "openai/gpt-6-luna", "thinkingLevel": "low" }
                ],
                "base": [
                    { "model": "openai/gpt-5.6-terra", "thinkingLevel": "medium" }
                ],
                "escalated": [
                    { "model": "openai/gpt-5.6-sol", "thinkingLevel": "high" }
                ],
                "deep": [
                    { "model": "openai/gpt-5.6-sol", "thinkingLevel": "max" }
                ]
            }
        }
    },
    "permissions": {
        "mode": "auto",
        "allowedDomains": ["*.github.com", "*.nixos.org"],
        "effects": {
            "credential": "deny",
            "privileged": "deny",
            "external-path": "ask",
            "network": "ask"
        }
    },
    "autoMode": {
        "model": "provider/model-id",
        "thinking": "low"
    },
    "bashGate": {
        "rules": [
            { "cmd": "terraform", "subcommands": ["apply", "destroy"] },
            { "redirects": "any-write" }
        ],
        "allowRules": [
            { "cmd": "nix-store", "args": ["--query"] },
            { "cmd": "nix", "subcommands": ["show-derivation"] }
        ]
    }
}
```

| Setting | Purpose |
| --- | --- |
| `disable` | Feature names to skip. |
| `vim.enabled` | Enable the experimental modal normal/insert editor. Vim-style keybindings work without it. |
| `tmuxFocusCursor.enabled` | Hide the editor cursor while its tmux pane is unfocused. Default: `false`. |
| `promptSlim.enabled` | Omit generic Pi documentation guidance on coding turns. Default: `true`; `/pi` restores it for Pi-help questions. |
| `autocompleteMaxVisible` | Pi setting for visible completion rows (3-20). Set `20` to browse matching skills; use Up/Down to scroll the list. Run `/skill-info` for full descriptions and argument usage. |
| `compaction.keepRecentTokens` | Pi setting in `settings.json`. The starter keeps 24k recent tokens, up from Pi's 20k default, because `autoCompact` triggers with headroom left. Pi's own auto-compaction and the 16,384-token response reserve remain enabled as the backstop. |
| `autoCompact.enabled` | Compact proactively at a settled task boundary. Default: `true`. |
| `autoCompact.minTokens` | Never compact below this context size. Default: `40000`. |
| `autoCompact.softPercent`, `autoCompact.softCeilingTokens` | Task-boundary band; the lower of the two wins. Defaults: `0.7` of the window, capped at `180000` tokens. |
| `autoCompact.hardPercent`, `autoCompact.hardCeilingTokens` | Mid-task band, applied even with an unfinished plan. Defaults: `0.85` of the window, capped at `220000` tokens. |
| `autoCompact.minTurnsSinceCompaction` | Assistant turns to let pass after a compaction. Default: `2`. |
| `statusline.command` | Append one command's stdout as an extra status-line row. |
| `statusline.palettes.<theme>` | Set `outer` and `inner` pill backgrounds per Pi theme, each as `{ rgb: [red, green, blue], ansi256 }`. Invalid or missing palettes use Pi theme tokens. |
| `sessionTracker.needsInputModel` | Small model ID for narrow required-input classification. Defaults to `fast` in the default routing preset. |
| `timer.enabled` | Show elapsed time beside Working and hidden or visible Thinking labels. Default: `true`. |
| `web.search` | Public search uses Brave Search. Set `WEB_SEARCH_API_KEY`; `limit` defaults to 5 and caps at 10. Search returns only result metadata. |
| `web.read` | Static reader limits: output defaults to 6,000 estimated tokens and caps at 12,000; responses default to 2 MiB and 10 seconds. |
| `read.grepGateKb` | Redirect large unbounded reads to grep first. `0` disables the gate. |
| `read.grepGateBypass` | File extensions that bypass the read gate. |
| `commitSign` | Set `mode` to `warn`, `confirm`, or `block`, and tune `minTimeoutSec`. |
| `permissions.mode` | Use `guarded`, `auto` (default), or `bypass`. Bypass resolves every ask but keeps hard safety denials. |
| `permissions.effects` | Override `allow`, `ask`, or `deny` per normalized effect. Global and project values merge restrictively. |
| `permissions.allowedDomains` | Global `web_read` allowlist. Exact hosts or leading wildcards such as `*.example.com` for the apex and subdomains. Project values are ignored. |
| `autoMode.model` | LLM reviewer model for approval-gated Bash in `auto` permission mode. Defaults to the active model. |
| `autoMode.thinking` | Reviewer reasoning effort: `minimal`, `low` (default), `medium`, `high`, `xhigh`, or `max`. |
| `autoMode.policy` | Full replacement for the bundled Automated Bash review policy. |
| `bashGate.rules` | Add Bash-specific command, subcommand, flag, or write-redirection restrictions above the generic permission policy. |
| `bashGate.allowRules` | Globally trust extra routine command, argument-prefix, subcommand, or flag patterns. Built-in and configured protections still win; project values are ignored. |
| `graphify.enabled` | Enable `/graphify` and advisory query-first guidance for existing graphs. Default: `false`; build and query operations require the optional `graphify` CLI. `/graphify status` reads local files without invoking an LLM. Never queues builds or refreshes automatically. |
| `notifications.mode` | Use `off`, `bell`, `desktop`, or `both`. Default: `both`. |
| `checkpoints.enabled` | Disable edit/write snapshots when set to `false`. |
| `subagents.<type>.model` | Explicitly override the model for an agent type such as `explore`. |
| `routing.defaultPreset` | Preset activated for new sessions. Defaults to a preset named `default` when present. A preset selected with `/routing-preset` is restored with that session. |
| `routing.presets.<name>.fast` | Ordered pool for low-risk bounded turns. Falls back to `base`. |
| `routing.presets.<name>.base` | Required baseline model or ordered pool. `draft` is a compatibility alias. |
| `routing.presets.<name>.escalated` | Ordered pool for complex tasks and recovery after repeated failure. Falls back to `base`. |
| `routing.presets.<name>.deep` | Deepest recovery pool. Falls back to `escalated`. |
| `routing.presets.<name>.draft` | Compatibility alias for `base`. |
| `secretGuard` | Configure supplemental warning/blocking and output scrubbing with `mode`, `paths`, `scrubFrom`, `runSecretsDir`, and `minSecretLen`. Recognized credential access remains a hard permission denial. |

### Web research

Set `WEB_SEARCH_API_KEY` for Brave Search, then use progressive retrieval:

```text
web_search({ query: "Node.js permission model changes" })
# inspect the compact results
web_read({ url: "https://…", query: "breaking changes and migration", maxTokens: 3000 })
```

`web_search` never downloads result pages. `web_read` fetches one explicit HTTP(S) page, strips static page chrome, ranks heading sections for `query`, and reports when its bounded result was truncated. `permissions.allowedDomains` allows listed hosts without approval; other hosts still ask in `guarded` and `auto` mode even when network reads are allowed. When the `gh` CLI is on `PATH`, the tool description, permission guidance, and GitHub failure messages point to `gh` to avoid HTTP 429 responses.

### Permissions and Bash authorization

The core permission engine normalizes supported Bash, PowerShell, file, and web calls into `read`, `write`, `delete`, `process`, `network`, `external-path`, `credential`, and `privileged` effects. `guarded` allows reads and routine read-only processes but prompts for changes. `auto` also allows ordinary project writes and network reads, except `web_read` hosts outside `permissions.allowedDomains`, which ask. Reads outside the working directory prompt in `guarded` and `auto`, except under the Pi agent directory, which is trusted harness configuration, read-only Bash access under the immutable `/nix/store`, and the private session temp directory shown in the permission guidance. Pi creates that `pi-<session-id>-*` directory with mode `0700`, permits canonical paths inside it as session-local work, and removes it at session shutdown. Each process, including a subagent, owns a separate directory; deny-policy Bash restrictions still apply. Approving an external file read grants its containing directory for the session; approving a directory-targeted read grants that directory itself. If the target type is unavailable, the grant remains scoped to that exact resource. Network writes, deletes, external writes, unknown and ambiguous Bash remain approval-gated. `bypass` resolves every ask, including unknown Bash, but cannot override explicit denials, credential or privilege protection, or catastrophic Bash rules. The legacy `--yolo` flag starts the session in this bypass profile instead of disabling authorization; Ctrl+Shift+y can cycle away from it. `ctrl+shift+y` cycles the session permission mode through `guarded`, `auto`, and `yolo`.

Bash uses the existing tree-sitter parser to derive effects. Unknown commands ask unless `bypass` resolves the ask; compound commands combine all effects. `bashGate.rules` adds Bash-specific restrictions above this policy. Global `bashGate.allowRules` can classify extra routine commands without an LLM; protected rules and the generic effect policy still apply. Project positive rules are ignored so repositories cannot weaken the user's boundary. Project permission settings merge with global settings by taking the most restrictive decision: deny overrides ask, and ask overrides allow. A repository cannot weaken a global decision. An `ask` result fails closed when no dialog-capable UI exists. Interactive approvals may be granted once or for the current session. Unknown Bash can grant an executable-plus-subcommand family after explicit approval when no higher-risk effect is present. Compound commands grant each unknown family independently, and every later pipe or chain component must be allowed separately. Other grants remain exact-operation. All grants are agent-context scoped, in-memory only, and cleared on session start. Before each turn, the model receives a five-bullet summary of the effective policy, active tools, common approval-free operations, and required denial behaviour. The summary is advisory; the permission engine remains authoritative.

In `auto` permission mode, approval-gated Bash is first reviewed by the Automode LLM reviewer (`autoMode`). Sibling Bash calls from the same assistant message start their reviews concurrently, then interactive approval prompts appear one at a time in call order. While a review runs, the Bash tool row shows `Reviewing... · provider/model`. A denial escalates to the human approval dialog with the reviewer model and a one-sentence reason for manual review, or blocks with the reason when no UI exists. Tree-sitter-cleared commands and existing session grants skip the reviewer. An allow runs the command without creating a session grant. Reviewer errors, timeouts, invalid output, and changed session context fail closed without a human fallback. Hard policy denials, protective guards, commit approval, `guarded` mode, `bypass` mode, and prompt-policy subagent approvals are not overridden by the reviewer. Reviewer usage is recorded as `auto_mode`.

An explicit interactive `commit` or `quick-commit` skill invocation pre-approves only its documented non-amend commit workflow for that run. An explicit `to-pr` invocation pre-approves non-destructive branch pushes and provider PR create/read commands (`gh pr`, `az repos pr`, `tea pull`/`pr`) for the session, while the PR guard still requires the to-pr invocation and other provider CLI usage remains gated. Subagents do not inherit these skill workflows.

This policy is a guardrail, not a sandbox or malware detector. OS permissions, credential isolation, and egress controls remain the security boundary.

Routing exposes one virtual model under provider `autopilot`. `autopilot/standard` is the hybrid task router: it chooses the role and model for the task at hand.

| Model | Behaviour |
| --- | --- |
| `autopilot/standard` | Linear runtime router. Low-risk bounded prompts use `fast`, normal work uses `base`, high-complexity tasks use `escalated`, and repeated failures walk the recovery ladder `base` to `escalated` to `deep`. |

Selecting a physical model disables routing until `autopilot/standard` is selected again. Preset names are arbitrary object keys. Run `/routing-preset [name]` to switch presets; omit the name for a picker. During work it applies after the current work finishes. Selections persist with the session. `/routing-auto` selects `autopilot/standard`.

`autopilot/standard` routing occurs at natural boundaries: a new user prompt, complexity change, retry after failure, recovery threshold, or explicit preset change. Normal tool continuations stay on the previous model and thinking level for prompt-cache stability. The router uses deterministic, explainable task signals from the prompt (length, code blocks, file references, failure output, multi-step wording, images, and similar signals) plus recent failure/stagnation evidence from tool and assistant turns. Unavailable models fall through ordered pools to the next available entry. Model changes mid-work happen only for repeated tool calls, context limits, stagnation, billing errors (insufficient credits, quota, payment required), and transient provider errors (rate limits, overload, timeouts, network failures). Billing and transient errors move sideways to the next untried model in the same role's pool, with a different provider where configured; an exhausted billing pool stops the work with an error. Exhausted billing models stay skipped for the session; transiently failed models stay skipped until the next user prompt. Other assistant errors keep the current model. Each routing decision appends a `pidev:routing-model` transcript entry with the chosen model, role, preset, thinking level, and rationale.

Model ids match available `models.json` entries; use `provider/id` when an id is ambiguous. Pools are ordered: the first available entry wins, and unavailable entries warn.

Cache behaviour: normal continuations stay on the previous model and thinking level. Standard routing re-evaluates at user boundaries and may switch for a new task, high-complexity prompt, retry after failure, or recovery threshold. Changing thinking on the same model happens only when the model declares `compat.supportsMidConvoEffort`; otherwise the previous level stays to preserve the cached prefix.

The `explore` subagent fallback and `sessionTracker.needsInputModel` fallback use the active preset's `fast` model when available, otherwise its `base`/`draft` model. Pi's native prompt-cache warmer is configured separately in Pi settings (`cacheWarming`); routing does not manage it.

`secretGuard` reduces accidental disclosure; it is not a security boundary. Use OS permissions, key isolation, and egress controls for enforcement.

## Features

### Editing and navigation

- **Files and search** (`fileMention`, `search`): `@` fuzzy-searches files and directories; `grep` and `find` provide fff-backed content and path search. Search defaults to at most 20 results and marks output truncated at 20,000 characters.
- **Tool-preference guidance** (`toolPreference`): add system-prompt guidelines directing file changes through `edit`/`write` and path/content searches through `find`/`grep`, keeping Bash and Python for shell work, pipelines, data inspection, and bulk transformations.
- **Context references** (`atMentionContext`, `inlineReferences`): attach `$skill:name`, `$prompt:name`, and expanded `@file:10-20` ranges directly to the finalized user message inside owned inline-context markers. Display, replayed input, restored editor text, and Up-arrow history strip the markers. Unchanged expansions and loaded references are not reinjected until session compaction or tree navigation clears the cache.
- **Fuzzy edit** (`edit`): replace one exact string with a single old/new contract, matching exact text first, then tolerated trailing whitespace and Unicode punctuation, then per-line indentation differences. Ambiguous matches still ask for context or `replace_all`. The built-in edit path still enforces stale-content checks, mutation serialization, diffs, and the final write.
- **Quieter reads** (`read`): collapse read output and route large unbounded files through grep first.
- **Web research** (`web`): `web_search` returns compact Brave Search metadata only. Choose a source, then call `web_read` for one static page as clean bounded Markdown. Give `web_read` a `query` for section-focused extraction and a smaller `maxTokens` when enough. Search results are never fetched automatically. JavaScript-rendered pages, PDFs, private-network URLs, and non-text content are unsupported.
- **Vim editing** (`vim`): install vim-style keybindings, with an optional modal normal/insert editor.
- **External editor and help** (`help`): `Alt+E` opens the prompt in `$VISUAL` or `$EDITOR`; `/help` shows the resolved editor and active keybindings.
- **Paste handling** (`paste`): collapse multi-line pastes into editable placeholders.

### Workflow

- **Plans** (`todo`): maintain a live task list and print it with `/todos`.
- **Proactive compaction** (`autoCompact`): compact when the agent settles rather than when the context overflows. Before each request it rechecks the selected model's catalogued context window. The threshold decides whether the context is large enough; the `todo` list decides when it is safe. In the soft band an unfinished plan defers compaction to the next boundary; in the hard band it compacts anyway. Both bands take the lower of a percentage of the window and an absolute ceiling, so a model advertising a very large window does not run at 600k tokens. Retry and failure counts are deliberately not triggers: their cost already shows up in the token count, and compacting mid-retry discards the exact error text. Mid-turn compaction stays with Pi. A compaction that fails for a real reason (not a user abort) disables proactive compaction for the session and warns once, so the next settle does not repeat it.
- **Lazy tools** (`lazyTools`): keep `Agent`, `todo`, questions, and subagent helpers out of the initial schema set. `search_tools` enables matching tools additively for the session; core coding and safety tools remain active. Its prompt snippet and guideline name planning, so the model enables `todo` before a multi-step task instead of discovering it by accident.
- **Context audit** (`contextAudit`): `/context-audit` reports prompt, skill, tool, conversation, and session counts without making a model request.
- **Model routing** (`routing`): `autopilot/standard` is a linear runtime task router choosing `fast`, `base`, `escalated`, or recovery `deep` from prompt complexity and failure evidence, with cache-aware sticky continuations and transcript rationale. `/routing-preset` swaps presets and `/routing-auto` returns to `autopilot/standard`.
- **Subagents** (`subagents`): run parallel or isolated agents and inspect them with `/agents`; custom agents load from `.pi/agents/*.md`. Direct tools `spawn_agent`, `send_message`, `followup_task`, `wait_agent`, `interrupt_agent`, and `list_agents` manage named background agents, including nested children. Task names are canonical paths such as `/root/alpha`; relative targets resolve beneath the caller, and `/root/...` addresses the tree root. `fork_turns` accepts `all`, `none`, or a positive integer count of recent turns. Native session `scopedModels` restrict spawnable models and flow into child sessions. Completed conversations are retained: idle runtimes unload under the shared execution/residency budget and reopen on follow-up, while `interrupt_agent` interrupts only the current turn and keeps the conversation addressable. `maxDepth` in `subagents.json` caps nesting: `0` forbids children, and unset means uncapped; `maxConcurrent` bounds shared execution and resident runtimes. Tool receipts show live wait status and tool-call summaries.
- **Checkpoints** (`checkpoints`): snapshot pi edits and restore them with `/rollback`.
- **Graphify** (`graphify`): opt-in `/graphify` command and advisory parent/subagent query-first policy when `graphify-out/graph.json` exists. Freshness belongs to Graphify's own git hook (`graphify hook install`) and `graphify pi guard install`; this package does not read marker files, show a badge, or run graph work.
- **Commit and PR flows** (`permissions`, `commitSign`, `prGuard`): create Conventional Commits through `/commit` or the `commit` skill. A model-initiated commit loads the bundled `commit` skill first, then asks the user to approve; the explicit `/commit` or `$skill:commit` invocation pre-approves its own run, and `bypass` skips approval. Pull requests go through `/skill:to-pr` or `$skill:to-pr`, which pre-approve their documented branch push and provider PR create/read commands while keeping unrelated provider CLI usage behind permission and signing gates.
- **Questions** (`question`): ask structured multiple-choice questions with a free-text fallback.

### Visibility

Permission badges show their icon and `auto`, `guarded`, or `yolo`; configured bypass is displayed as `yolo`. Ponytail badges show their icon and uppercase mode without a label prefix. These are display-only changes.

- **Status line** (`statusline`): show the routing preset and mode, model, thinking level, context, tokens, cost, project root, Git branch, modes, and a right-aligned pill chain for session activity and the current `/name`, or `Unnamed session` until one is set. Tokyo Night uses its teal accent for the name pill. Lower-priority details hide on narrow terminals. Per-theme palettes can retain theme-specific status-bar backgrounds.
- **tmux session tracker** (`sessionTracker`): self-register Pi panes, report live attention state, recover from tmux metadata, and navigate with `/sessions`, `/next-session`, or `Ctrl+Shift+N`. Blocking `ctx.ui` prompts flip the pane to `needs-input` immediately; end-of-turn prose still goes through the narrow classifier. Running compactions count as `working`, and `/sessions-ack` dismisses a pane's `needs-input` state until new work or classification changes it.
- **Elapsed timers** (`timer`): show live, human-friendly durations beside Working and both hidden and visible Thinking blocks, and rotate the Working label through curated verbs (`timer.workingVerbs`).
- **Bash finish time** (`bashClock`): append the wall-clock finish time to finished bash rows, beside pi's duration line (`Took 1.2s · Finished at 14:05:09`).
- **Working animation** (`workingIndicator`): replace the Working spinner with a custom Braille animation, rendered in the editor's top border.
- **Codex quota** (`tokenCount`): show OpenAI Codex usage and reset times.
- **Usage dashboard** (`usageDashboard`): inspect provider, model, token, cost, and quota with `/usage`.
- **Notifications** (`notifications`): use the terminal bell, `notify-send`, or both for turn completion and confirmation prompts.

### Guardrails and prompt control

- **Permissions** (`permissions`): evaluate normalized tool effects under `guarded`, `auto`, or `bypass`; project effective guidance into each model turn, prompt interactively, and fail closed in headless runs. Bash-specific `bashGate.rules` remain restrictive overlays.
- **Automode Bash review** (`autoMode`): review approval-gated Bash in `auto` permission mode with an LLM policy reviewer, with bounded read-only file investigation, fail-closed errors, cancellation that settles promptly while late responses still record usage, trusted human-approved shell records, inline-context stripping from user evidence, unique Bash tool-call IDs, and human escalation on denial.
- **Secret guard** (`secretGuard`): block secret-file reads and scrub learned secret values from tool output.
- **Prompt normalization** (`promptNormalization`): strip trailing whitespace from user prompts.
- **Pi prompt slimming** (`promptSlim`): omit generic Pi help guidance on coding turns; `/pi` restores it for Pi-specific questions.
- **RTK** (`rtk`): rewrite bash commands through an installed `rtk` CLI to reduce tool output tokens. Heredoc, shebang, and stdin-interpreter bodies stay unrewritten, and the rewrite notice condenses a multi-line command to its first line plus a line count. Rewrites and declines are cached per session, availability is probed once per process, and a rewrite timeout disables rewriting for the rest of the session.
- **Caveman** (`caveman`): drop filler and articles for routine responses while keeping technical detail exact; explanations, confirmations, and security warnings stay clear. It also applies ISO 24495-1 plain-language principles to answers.
- **Ponytail** (`ponytail`): enforce minimal-code policy with session-scoped `off`, `lite`, `full`, and `ultra` modes. `/ponytail` changes the authoritative mode; the newest mode is restored when its foreground session branch resumes. Child subagents do not receive the foreground Ponytail prompt block.

### Commands

- `/help`: active keybindings and external editor.
- `/context-audit`: current prompt, tool, conversation, and session footprint.
- `/pi [question]`: ask about Pi with its bundled documentation guidance restored.
- `/graphify [path|query ...]`: invoke the opt-in Graphify skill.
- `/commit`: stage and commit, following the `commit` skill.
- `/todos`: current plan.
- `/markdown <file>`: preview a Markdown file in a scrollable overlay.
- `/preview`: preview the latest assistant response in a scrollable overlay.
- `/skill-info [name]`: browse full skill descriptions, instructions, and argument usage.
- `/routing-preset [name]`: select a routing preset after current work finishes.
- `/routing-auto`: clear manual model overrides and return to `autopilot/standard`.
- `/ponytail [off|lite|full|ultra|status]`: show or set the session Ponytail mode. Exact `stop ponytail` and `normal mode` also switch it off.
- `/agents`: subagent fleet and conversation viewer.
- `/rollback`: restore a checkpoint and optionally fork the conversation.
- `/usage`: cost, token, and quota dashboard.
- `/sessions`: attention-sorted picker for tracked Pi panes.
- `/next-session`: focus the next tracked pane; `Ctrl+Shift+N` is the shortcut.
- `/sessions-ack`: dismiss this pane's `needs-input` state.
- `Ctrl+Shift+Y`: toggle the session-scoped bypass profile; hard and explicit denials remain.
- `/hotkeys`: pi's built-in shortcut list.

## tmux multi-session tracking

Each parent Pi process launched inside tmux registers its `TMUX_PANE` with a host-local, disposable daemon. tmux remains authoritative for sessions, windows, panes, focus, layouts, working directories, and process lifetime. The tracker holds only reconstructible metadata and these four states, in attention order:

1. `needs-permission`: an interactive Bash permission prompt is waiting for a person.
2. `needs-input`: useful work is blocked on a required answer or choice. Explicit deterministic phrases are handled locally; `sessionTracker.needsInputModel` or the default routing preset's `fast` model classifies other endings and fails back to `idle`.
3. `working`: the main agent, at least one background subagent, or a running compaction is active.
4. `idle`: no work or required input is outstanding.

The custom footer appends a plain-text summary after the Ponytail mode pill:

```text
sessions: 1 working, 4 idle
```

Only nonzero state categories appear. Permission and input waits stay distinct from idle when present. The daemon writes its compact projection to:

```text
/tmp/pi-dev-config-<uid>/session-tracker.status
```

A tmux status bar can read that file without opening a socket on each redraw. The bundled `session-tracker` helper supports `focus-next`, `focus-pane`, `pick`, `preview`, `snapshot`, and `shutdown`; the public Nix configuration binds tmux prefix + `a` to `focus-next`. `pick` opens an attention-sorted fzf picker whose preview renders the selected pane's conversation tree from its session JSONL file, including branches, labels, and the active path. If the session file is missing, corrupt, or has no visible entries, the preview falls back to `tmux capture-pane` for live pane output.

Pi mirrors recovery hints onto pane-scoped tmux options:

```text
@pidev_agent  @pidev_state  @pidev_runtime  @pidev_session
@pidev_session_file
@pidev_cwd    @pidev_title  @pidev_role     @pidev_group  @pidev_parent
```

Inspect them with `tmux show-options -p -t %1`. `/name` supplies the optional pane title; `PIDEV_AGENT_TITLE`, `PIDEV_AGENT_ROLE`, `PIDEV_AGENT_GROUP`, and `PIDEV_PARENT_PANE` can supply annotations. These options are not a database. After a daemon restart, they seed a short-lived snapshot until live heartbeats confirm it. Missing heartbeats and dead tmux panes are pruned.

The socket, bounded log, and status file live under `/tmp/pi-dev-config-<uid>/`. Clients start the daemon lazily and re-register on heartbeat after a restart. If the daemon fails, Pi and tmux continue normally; the session pill hides until the tracker returns. Disable only this feature with `"disable": ["sessionTracker"]`.

## Skills

The package bundles a small Ponytail code-quality suite and selected skills from [Matt Pocock Skills](https://github.com/mattpocock/skills). Invoke a skill explicitly with `/skill:<name>`. Model-invoked skills activate only for their documented, intent-specific requests; a bare skill name or `skill <word>` is discussion, not an invocation. The imported Matt Pocock material is MIT-licensed; see [`skills/mattpocock-skills.LICENSE`](./skills/mattpocock-skills.LICENSE). Upstream comparison baseline: [`4ae2317`](https://github.com/mattpocock/skills/tree/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d). These skills retain local Pi adaptations; they are not verbatim upstream copies.

### Model-invoked

- [`diagnosing-bugs`](./skills/diagnosing-bugs/SKILL.md): investigate reported bugs, failures, and performance regressions with an evidence-first loop.
- [`graphify`](./skills/graphify/SKILL.md): build, update, and query persistent knowledge graphs. It requires the optional `graphify` CLI and is available through `/graphify` only when `graphify.enabled` is `true`.
- [`ponytail`](./skills/ponytail/SKILL.md): Ponytail implementation guidance. The foreground `ponytail` extension owns and persists its runtime mode; loading this skill adds context but does not change that mode.
- [`grilling`](./skills/grilling/SKILL.md): stress-test a plan, decision, or idea with a round-based design-tree interview.
- [`domain-modeling`](./skills/domain-modeling/SKILL.md): maintain domain language and sparse architectural decisions while designs are resolved.
- [`grill-with-docs`](./skills/grill-with-docs/SKILL.md): interview before implementing an underspecified feature, record durable decisions, then offer implementation, specification, and issue-splitting phases.
- [`tdd`](./skills/tdd/SKILL.md): guide a test-first red-green loop at agreed public seams.
- [`code-review`](./skills/code-review/SKILL.md): review a diff against repository standards and its originating specification in parallel.
- [`codebase-design`](./skills/codebase-design/SKILL.md): shared vocabulary for deep modules, seams, and depth; a reference other skills load.
- [`wizard`](./skills/wizard/SKILL.md): generate an interactive bash wizard for manual setup steps only a human can perform.
- [`writing-for-agents`](./skills/writing-for-agents/SKILL.md): reference for writing skills and agent docs.

### User-invoked

These remain available through `/skill:<name>` but are hidden from the baseline model skill catalogue.

- [`to-pr`](./skills/to-pr/SKILL.md): create a pull request through the detected Git forge.
- [`implement`](./skills/implement/SKILL.md): implement the work described by a specification or set of tickets, test-first, then close out with `code-review`.
- [`implement-spec`](./skills/implement-spec/SKILL.md): implement a specification and its tickets on one integration branch using a task graph and worktree subagents.
- [`grill-me`](./skills/grill-me/SKILL.md): explicitly start the `grilling` design-tree interview.
- [`to-spec`](./skills/to-spec/SKILL.md): synthesise the current conversation into a publishable feature specification.
- [`to-tickets`](./skills/to-tickets/SKILL.md): split an approved specification into dependency-linked, reviewable implementation issues.
- [`handoff`](./skills/handoff/SKILL.md): save a concise, redacted session handoff for a fresh agent.
- [`quick-commit`](./skills/quick-commit/SKILL.md): commit intended changes directly when the user explicitly requests the lightweight workflow.
- [`retro`](./skills/retro/SKILL.md): report session-backed improvements to skills, instructions, tools, and checks, ranked by severity. Defaults to the current session; fixes require approval. Use `/skill:retro` or `/skill:retro focus on skill failures in this session`.
- [`ponytail-audit`](./skills/ponytail-audit/SKILL.md): rank repo-wide code that can be deleted or simplified. Read-only.
- [`ponytail-review`](./skills/ponytail-review/SKILL.md): review a diff only for over-engineering. Read-only.
- [`ponytail-debt`](./skills/ponytail-debt/SKILL.md): collect deliberate shortcut comments into a debt ledger. Read-only.
- [`ponytail-gain`](./skills/ponytail-gain/SKILL.md): show the published Ponytail benchmark scoreboard.
- [`ponytail-help`](./skills/ponytail-help/SKILL.md): show modes, commands, and skill usage.
- [`improve-codebase-architecture`](./skills/improve-codebase-architecture/SKILL.md): scan for deepening opportunities, present them as an HTML report, then grill the chosen one.
- [`wait-what`](./skills/wait-what/SKILL.md): re-pitch the last message in simplified language using the project's domain terms.
- [`update-dependencies`](./skills/update-dependencies/SKILL.md): update npm or NuGet packages in `security`, `compatible`, or `latest` mode, fixing transitive findings by upgrading the parent before pinning.

`to-spec` and `to-tickets` use a documented project workflow when present. Otherwise remote detection selects Azure Boards through `az`, GitHub Issues through `gh`, or Forgejo/Gitea issues through `tea`. Remote publication always requires confirmation.

## Development

### Environment

The Nix dev shell provides Node.js 22, npm, just, nixfmt, and the commit hooks:

```bash
nix develop
just install
just lint
```

For automatic shell loading and hook installation, install `direnv` with `nix-direnv` and run `direnv allow`. Use `just --list` to see all recipes.

Useful commands:

- `just ci`: run the clean install and checks used by CI.
- `just lint`: run source, formatting, and type checks without reinstalling.
- `just test`: run the test suite once.
- `just coverage`: run the test suite with text, HTML, and LCOV coverage reports. Open `coverage/index.html` locally; `coverage/lcov.info` is machine-readable.
- `just ci-coverage`: generate CI coverage files: `coverage/lcov.info` and `coverage/cobertura-coverage.xml`.
- `just fmt`: apply safe source and formatting fixes.
- `just dev`: run pi with only this package's extensions.

### Dependencies

Runtime dependencies:

- [`@ff-labs/fff-node`](https://github.com/dmtrKovalenko/fff): native fuzzy search.
- `tree-sitter-bash` and `web-tree-sitter`: Bash effect and safety-rule parsing.
- [`graphify`](https://graphify.net/): optional external CLI for the opt-in Graphify skill and `/graphify` command. The OpenAI backend is also required for semantic extraction. On Nix, install `pkgs.graphify` with its `openai` optional dependencies; other systems can use `uv tool install "graphifyy[openai]"` or an equivalent isolated environment.
- pi core packages and `typebox`: peer dependencies supplied by the pi host.

Development dependencies:

- `@biomejs/biome`: linting, formatting, and import organisation.
- `typescript` and `@types/node`: static type checking.
- `vitest`: tests.
- `@earendil-works/pi-agent-core`: pi development and test APIs.

`package-lock.json` is committed so local development and CI resolve the same dependency graph.
