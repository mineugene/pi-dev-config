# pi-dev-config

Personal [pi](https://pi.dev) coding-agent package for a vim-flavoured, fff-powered workflow. Bundles extensions, prompts, keybindings, a Tokyo Night theme, and the Ponytail skill suite. All extensions are optional. Forgejo is the source of truth; GitHub is a read-only mirror.

## Outline

- [Installation](#installation)
  - [Home Manager (Nix)](#home-manager-nix)
  - [Manual](#manual)
- [Configuration](#configuration)
  - [Web research](#web-research)
  - [Permissions and Bash authorization](#permissions-and-bash-authorization)
  - [Model routing](#model-routing)
- [Features](#features)
  - [Editing and navigation](#editing-and-navigation)
  - [Workflow](#workflow)
  - [Visibility](#visibility)
  - [Guardrails and prompt control](#guardrails-and-prompt-control)
  - [Commands](#commands)
- [tmux multi-session tracking](#tmux-multi-session-tracking)
- [Skills](#skills)
  - [Model-invoked](#model-invoked)
  - [User-invoked](#user-invoked)
- [Development](#development)
  - [Environment](#environment)
  - [Dependencies](#dependencies)

## Installation

### Home Manager (Nix)

Add the flake input:

```nix
pi-dev-config = {
    url = "git+https://git.eugenemin.xyz/mineugene/pi-dev-config.git";
    inputs.nixpkgs.follows = "nixpkgs";
};
```

Import the module:

```nix
imports = [ inputs.pi-dev-config.homeModules.default ];
```

The module enables pi, installs the keybindings and `tokyo-night` theme, and installs this package from Forgejo on first startup. After rebuilding, start `pi` and run `/login`. Git, npm, and `rtk` must be on `PATH`. tmux is optional; session tracking activates only inside tmux.

### Manual

Requires Linux, Git, [pi](https://pi.dev), Node.js 22.19+, and npm.

```bash
git clone https://git.eugenemin.xyz/mineugene/pi-dev-config.git ~/pi-dev-config
cd ~/pi-dev-config
nix develop # NixOS only
```

```bash
npm ci
pi install .
mkdir -p ~/.pi/agent
ln -sfn "$PWD/keybindings.json" ~/.pi/agent/keybindings.json
cp -n pidev.json.example ~/.pi/agent/pidev.json
```

Select `tokyo-night` in `/settings`, then start `pi` in a project. To try the checkout without registering it:

```bash
pi --no-extensions -e ./src/index.ts
```

## Configuration

Optional. Reads `~/.pi/agent/pidev.json` (global) and `<project>/.pi/pidev.json` (project). Project scalars override global ones, objects merge by key, and lists are unioned. Permissions compose restrictively.

`schema` for `pidev.schema.json` comes from `src/shared/infra/config-schema.ts`. Run `npm run schema:generate` after config changes; `npm run check` fails when it is stale. Copy the starter instead of symlinking it.

Example:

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
                "fast": [{ "model": "openai/gpt-6-luna", "thinkingLevel": "low" }],
                "base": [{ "model": "openai/gpt-5.6-terra", "thinkingLevel": "medium" }],
                "escalated": [{ "model": "openai/gpt-5.6-sol", "thinkingLevel": "high" }],
                "deep": [{ "model": "openai/gpt-5.6-sol", "thinkingLevel": "max" }]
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
    "autoMode": { "model": "provider/model-id", "thinking": "low" },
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
| `vim.enabled` | Enable experimental modal normal/insert editor. |
| `tmuxFocusCursor.enabled` | Hide cursor while the tmux pane is unfocused. Default: `false`. |
| `promptSlim.enabled` | Omit generic Pi docs guidance on coding turns. Default: `true`. `/pi` restores it. |
| `autocompleteMaxVisible` | Visible completion rows, 3-20. Set `20` to browse skills. |
| `compaction.keepRecentTokens` | Recent tokens kept by Pi compaction. Starter uses 24k. |
| `autoCompact.enabled` | Compact at a settled task boundary. Default: `true`. |
| `autoCompact.minTokens` | Minimum context size before compacting. Default: `40000`. |
| `autoCompact.softPercent`, `softCeilingTokens` | Task-boundary band. Defaults: `0.7`, capped at `180000` tokens. |
| `autoCompact.hardPercent`, `hardCeilingTokens` | Mid-task band. Defaults: `0.85`, capped at `220000` tokens. |
| `autoCompact.minTurnsSinceCompaction` | Turns to wait after compaction. Default: `2`. |
| `statusline.command` | Append one command's stdout as an extra status row. |
| `statusline.palettes.<theme>` | Per-theme `outer` and `inner` pill backgrounds. |
| `sessionTracker.needsInputModel` | Small model for required-input classification. Default: `fast`. |
| `timer.enabled` | Show elapsed time beside Working and Thinking labels. Default: `true`. |
| `web.search` | Brave Search settings. `limit` defaults to 5, caps at 10. |
| `web.read` | Static reader limits: 6,000 tokens, 2 MiB, 10 seconds. |
| `read.grepGateKb` | Redirect large unbounded reads to grep first. `0` disables. |
| `read.grepGateBypass` | Extensions that bypass the read gate. |
| `commitSign` | Set `mode` to `warn`, `confirm`, or `block`; tune `minTimeoutSec`. |
| `permissions.mode` | `guarded`, `auto` (default), or `bypass`. |
| `permissions.effects` | Per-effect `allow`, `ask`, or `deny`. Merges restrictively. |
| `permissions.allowedDomains` | Global `web_read` allowlist. Project values ignored. |
| `autoMode.model` | Reviewer model for approval-gated Bash in `auto` mode. Default: active model. |
| `autoMode.thinking` | Reviewer effort: `minimal`, `low` (default), `medium`, `high`, `xhigh`, `max`. |
| `autoMode.policy` | Replacement for the bundled Bash review policy. |
| `bashGate.rules` | Extra Bash command, flag, or write-redirection restrictions. |
| `bashGate.allowRules` | Trusted routine Bash patterns. Project values ignored. |
| `graphify.enabled` | Enable `/graphify` and query-first guidance. Default: `false`. |
| `notifications.mode` | `off`, `bell`, `desktop`, or `both`. Default: `both`. |
| `checkpoints.enabled` | Disable edit/write snapshots when `false`. |
| `subagents.<type>.model` | Override the model for an agent type such as `explore`. |
| `routing.defaultPreset` | Preset for new sessions. Defaults to `default` when present. |
| `routing.presets.<name>.fast` | Pool for low-risk bounded turns. Falls back to `base`. |
| `routing.presets.<name>.base` | Required baseline model or pool. `draft` is an alias. |
| `routing.presets.<name>.escalated` | Pool for complex tasks and repeated failures. Falls back to `base`. |
| `routing.presets.<name>.deep` | Deepest recovery pool. Falls back to `escalated`. |
| `secretGuard` | Warning, blocking, and output scrubbing settings. Not a security boundary. |

### Web research

Set `WEB_SEARCH_API_KEY` for Brave Search. Search returns metadata only; read one chosen page with `web_read`:

```text
web_search({ query: "Node.js permission model changes" })
web_read({ url: "https://…", query: "breaking changes and migration", maxTokens: 3000 })
```

`web_read` strips page chrome, ranks sections for `query`, and reports truncation. Hosts in `permissions.allowedDomains` skip approval; others ask in `guarded` and `auto`. JavaScript pages, PDFs, private-network URLs, and non-text content are unsupported. Use `gh` for GitHub when available.

### Permissions and Bash authorization

The engine normalizes Bash, PowerShell, file, and web calls into effects: `read`, `write`, `delete`, `process`, `network`, `external-path`, `credential`, and `privileged`.

- `guarded`: allows reads and routine read-only processes; prompts for changes.
- `auto`: also allows ordinary project writes and network reads; `web_read` hosts outside `allowedDomains` still ask.
- `bypass`: resolves every ask, including unknown Bash; hard safety denials remain. The legacy `--yolo` flag starts here. `Ctrl+Shift+Y` cycles modes.

External reads ask except under the Pi agent directory, read-only `/nix/store` access, and the session temp directory. Session grants are agent-scoped, in memory, and cleared on session start. Project permission settings merge restrictively: deny beats ask, ask beats allow. An `ask` with no dialog-capable UI fails closed.

Bash effects come from tree-sitter parsing. `bashGate.rules` adds restrictive overlays; global `bashGate.allowRules` can trust routine patterns. Project positive rules are ignored. Unknown Bash asks unless bypassed or approved; grants may cover an executable-plus-subcommand family, otherwise exact operations.

In `auto` mode, approval-gated Bash goes to the Automode reviewer first. Sibling reviews run concurrently and prompts appear in call order. Tree-sitter clears and existing grants skip review. Reviewer errors, timeouts, invalid output, and changed context fail closed. Hard denials, protective guards, commit approval, `guarded`, `bypass`, and prompt-policy subagent approvals are never overridden.

Explicit `commit` or `quick-commit` runs pre-approve only their non-amend workflow. Explicit `to-pr` runs pre-approve non-destructive branch pushes and provider PR create/read commands for the session. Subagents do not inherit these workflows.

This is a guardrail, not a sandbox. OS permissions, credential isolation, and egress controls remain the security boundary.

### Model routing

Provider `autopilot` exposes `autopilot/standard`, a linear task router:

| Model | Behaviour |
| --- | --- |
| `autopilot/standard` | Uses `fast`, `base`, `escalated`, or recovery `deep` from prompt complexity and failure evidence. |

Selecting a physical model disables routing until `autopilot/standard` is selected again. `/routing-preset [name]` switches presets; `/routing-auto` returns to `autopilot/standard`. Selections persist with the session.

Routing re-evaluates at user prompts, complexity changes, retries, recovery thresholds, and preset changes. Normal tool continuations stay sticky for prompt cache. Mid-work model changes happen for repeated failures, context limits, stagnation, billing errors, and transient provider errors. Unavailable models fall through ordered pools. Each decision appends a `pidev:routing-model` transcript entry.

Thinking changes mid-conversation only when the model declares `compat.supportsMidConvoEffort`. The `explore` fallback and `sessionTracker.needsInputModel` use the active preset's `fast` model when available, otherwise `base`/`draft`.

## Features

### Editing and navigation

- **Files and search** (`fileMention`, `search`): `@` fuzzy file search; fff-backed `grep` and `find`.
- **Tool preference** (`toolPreference`): prompt guidance steering edits to `edit`/`write` and searches to `find`/`grep`.
- **Context references** (`atMentionContext`, `inlineReferences`): attach `$skill:name`, `$prompt:name`, and `@file:10-20` ranges to the user message.
- **Fuzzy edit** (`edit`): exact-first replacement tolerating trailing whitespace, Unicode punctuation, and indentation; preserves stale checks and mutation serialization.
- **Quieter reads** (`read`): collapse output and route large reads through grep first.
- **Web research** (`web`): compact search plus bounded, section-focused page reads.
- **Vim editing** (`vim`): vim keybindings with an optional modal editor.
- **External editor and help** (`help`): `Alt+E` edits the prompt in `$VISUAL`/`$EDITOR`; `/help` shows keybindings.
- **Paste handling** (`paste`): collapse multi-line pastes into editable placeholders.

### Workflow

- **Plans** (`todo`): live task list; `/todos` prints it.
- **Proactive compaction** (`autoCompact`): compacts at settled boundaries. Soft band defers with an unfinished plan; hard band compacts anyway. Uses the lower of window percentage and absolute ceiling. Failed compactions disable it for the session.
- **Lazy tools** (`lazyTools`): hide `Agent`, `todo`, questions, and subagent helpers until `search_tools` enables them.
- **Context audit** (`contextAudit`): `/context-audit` reports footprint without a model call.
- **Model routing** (`routing`): `autopilot/standard` with presets and recovery pools.
- **Subagents** (`subagents`): parallel or isolated agents, `/agents`, custom `.pi/agents/*.md`, named background tools, retained conversations, and `subagents.json` limits.
- **Checkpoints** (`checkpoints`): snapshot edits; restore with `/rollback`.
- **Graphify** (`graphify`): opt-in `/graphify` and query-first guidance when a graph exists. Freshness belongs to Graphify's git hook and pi guard.
- **Commit and PR flows** (`permissions`, `commitSign`, `prGuard`): `/commit` or the `commit` skill for Conventional Commits; `/skill:to-pr` or `$skill:to-pr` for PRs with scoped pre-approvals.
- **Questions** (`question`): structured multiple-choice prompts with free-text fallback.

### Visibility

- **Status line** (`statusline`): preset, mode, model, thinking, context, tokens, cost, project, branch, activity, and session name.
- **tmux session tracker** (`sessionTracker`): live attention state, pane recovery, and session navigation.
- **Elapsed timers** (`timer`): durations beside Working and Thinking blocks.
- **Bash finish time** (`bashClock`): wall-clock finish time on finished Bash rows.
- **Working animation** (`workingIndicator`): custom Braille animation in the editor border.
- **Codex quota** (`tokenCount`): OpenAI Codex usage and reset times.
- **Usage dashboard** (`usageDashboard`): `/usage` for provider, model, token, cost, and quota.
- **Notifications** (`notifications`): bell, `notify-send`, or both.

### Guardrails and prompt control

- **Permissions** (`permissions`): effect-based authorization under `guarded`, `auto`, or `bypass`.
- **Automode review** (`autoMode`): LLM review for approval-gated Bash in `auto` mode, with human escalation on denial.
- **Secret guard** (`secretGuard`): block secret-file reads and scrub learned values from output.
- **Prompt normalization** (`promptNormalization`): strip trailing whitespace from prompts.
- **Pi prompt slimming** (`promptSlim`): omit generic Pi guidance on coding turns; `/pi` restores it.
- **RTK** (`rtk`): rewrite Bash commands through `rtk` to reduce output tokens; preserves heredocs and interpreter bodies.
- **Caveman** (`caveman`): terse routine responses with exact technical detail and clear warnings.
- **Ponytail** (`ponytail`): minimal-code policy with session-scoped `off`, `lite`, `full`, and `ultra` modes. `/ponytail` changes it; subagents do not inherit the foreground prompt block.

### Commands

- `/help`: active keybindings and external editor.
- `/context-audit`: current prompt, tool, conversation, and session footprint.
- `/pi [question]`: ask about Pi with bundled documentation guidance restored.
- `/graphify [path|query ...]`: invoke the opt-in Graphify skill.
- `/commit`: stage and commit using the `commit` skill.
- `/todos`: current plan.
- `/markdown <file>`: preview a Markdown file.
- `/preview`: preview the latest assistant response.
- `/skill-info [name]`: browse skill descriptions and usage.
- `/routing-preset [name]`: select a routing preset.
- `/routing-auto`: return to `autopilot/standard`.
- `/ponytail [off|lite|full|ultra|status]`: show or set Ponytail mode.
- `/agents`: subagent fleet and conversation viewer.
- `/rollback`: restore a checkpoint and optionally fork.
- `/usage`: cost, token, and quota dashboard.
- `/sessions`: attention-sorted pane picker.
- `/next-session`: focus the next tracked pane. Shortcut: `Ctrl+Shift+N`.
- `/sessions-ack`: dismiss `needs-input`.
- `Ctrl+Shift+Y`: cycle permission mode (`guarded`, `auto`, `yolo`).
- `/hotkeys`: pi's built-in shortcut list.

## tmux multi-session tracking

Each parent Pi process inside tmux registers its `TMUX_PANE` with a disposable host-local daemon. tmux remains authoritative for panes, layouts, focus, and process lifetime. Tracker metadata is reconstructible.

Attention states, in order:

1. `needs-permission`: an interactive Bash permission prompt is waiting.
2. `needs-input`: work needs an answer. Deterministic phrases are local; other endings use `sessionTracker.needsInputModel` or the default preset's `fast` model, falling back to `idle`.
3. `working`: main agent, background subagent, or compaction is active.
4. `idle`: no work or required input.

The footer appends a summary such as `sessions: 1 working, 4 idle`. The daemon writes `/tmp/pi-dev-config-<uid>/session-tracker.status` for tmux status bars.

The `session-tracker` helper supports `focus-next`, `focus-pane`, `pick`, `preview`, `snapshot`, and `shutdown`. `pick` opens an attention-sorted fzf picker with a conversation-tree preview; missing or unreadable sessions fall back to `capture-pane`.

Pane-scoped tmux options:

```text
@pidev_agent  @pidev_state  @pidev_runtime  @pidev_session
@pidev_session_file
@pidev_cwd    @pidev_title  @pidev_role     @pidev_group  @pidev_parent
```

Inspect with `tmux show-options -p -t %1`. `/name` sets the pane title; `PIDEV_AGENT_TITLE`, `PIDEV_AGENT_ROLE`, `PIDEV_AGENT_GROUP`, and `PIDEV_PARENT_PANE` add annotations. After a daemon restart, options seed a short-lived snapshot until heartbeats confirm it. Disable with `"disable": ["sessionTracker"]`. Tracker failure does not stop Pi or tmux; the pill hides until recovery.

## Skills

Bundles a Ponytail code-quality suite and selected [Matt Pocock Skills](https://github.com/mattpocock/skills), MIT-licensed ([licence](./skills/mattpocock-skills.LICENSE)). Upstream baseline: [`4ae2317`](https://github.com/mattpocock/skills/tree/4ae2317ddb22b046e26455e4f9c9b3aaaf62212d). Local Pi adaptations apply.

Invoke explicitly with `/skill:<name>`. Model-invoked skills activate only for their documented requests.

### Model-invoked

- [`diagnosing-bugs`](./skills/diagnosing-bugs/SKILL.md): evidence-first debugging loop.
- [`debugging-quickshell`](./skills/debugging-quickshell/SKILL.md): Quickshell/QML runtime reproduction and assertions.
- [`graphify`](./skills/graphify/SKILL.md): build, update, and query knowledge graphs (`graphify` CLI required; `graphify.enabled`).
- [`ponytail`](./skills/ponytail/SKILL.md): implementation guidance; runtime mode belongs to the extension.
- [`grilling`](./skills/grilling/SKILL.md): round-based design-tree interview.
- [`domain-modeling`](./skills/domain-modeling/SKILL.md): maintain domain language and sparse decisions.
- [`grill-with-docs`](./skills/grill-with-docs/SKILL.md): interview, record decisions, then offer implementation phases.
- [`tdd`](./skills/tdd/SKILL.md): test-first red-green loop at public seams.
- [`code-review`](./skills/code-review/SKILL.md): parallel review against standards and specification.
- [`codebase-design`](./skills/codebase-design/SKILL.md): shared vocabulary for deep modules and seams.
- [`wizard`](./skills/wizard/SKILL.md): interactive Bash wizard for manual setup.
- [`writing-for-agents`](./skills/writing-for-agents/SKILL.md): reference for skills and agent docs.

### User-invoked

Available through `/skill:<name>`, hidden from the baseline catalogue.

- [`to-pr`](./skills/to-pr/SKILL.md): create a pull request through the detected forge.
- [`implement`](./skills/implement/SKILL.md): implement a spec or tickets, test-first, then run `code-review`.
- [`implement-spec`](./skills/implement-spec/SKILL.md): implement a spec and tickets on one branch with worktree subagents.
- [`grill-me`](./skills/grill-me/SKILL.md): start the `grilling` interview.
- [`to-spec`](./skills/to-spec/SKILL.md): synthesise the conversation into a feature spec.
- [`to-tickets`](./skills/to-tickets/SKILL.md): split a spec into dependency-linked issues.
- [`handoff`](./skills/handoff/SKILL.md): save a concise, redacted session handoff.
- [`quick-commit`](./skills/quick-commit/SKILL.md): lightweight direct commit workflow.
- [`retro`](./skills/retro/SKILL.md): session-backed improvements ranked by severity. Read-only without approval.
- [`ponytail-audit`](./skills/ponytail-audit/SKILL.md): rank code for deletion or simplification.
- [`ponytail-review`](./skills/ponytail-review/SKILL.md): review a diff for over-engineering.
- [`ponytail-debt`](./skills/ponytail-debt/SKILL.md): collect shortcut comments into a debt ledger.
- [`ponytail-gain`](./skills/ponytail-gain/SKILL.md): show the Ponytail benchmark scoreboard.
- [`ponytail-help`](./skills/ponytail-help/SKILL.md): show modes, commands, and usage.
- [`improve-codebase-architecture`](./skills/improve-codebase-architecture/SKILL.md): scan for deepening opportunities and report them.
- [`wait-what`](./skills/wait-what/SKILL.md): re-pitch the last message in simpler language.
- [`update-dependencies`](./skills/update-dependencies/SKILL.md): update npm or NuGet packages in `security`, `compatible`, or `latest` mode.

`to-spec` and `to-tickets` use a project workflow when present, otherwise Azure Boards (`az`), GitHub Issues (`gh`), or Forgejo/Gitea (`tea`). Remote publication requires confirmation.

## Development

### Environment

The Nix dev shell provides Node.js 22, npm, just, nixfmt, and commit hooks.

```bash
nix develop
just install
just lint
```

Install `direnv` with `nix-direnv` and run `direnv allow` for automatic shell loading and hooks. `just --list` shows all recipes.

- `just ci`: clean install and checks used by CI.
- `just lint`: source, formatting, and type checks.
- `just test`: test suite once.
- `just coverage`: text, HTML, and LCOV coverage reports.
- `just ci-coverage`: LCOV and Cobertura coverage files.
- `just fmt`: apply safe source and formatting fixes.
- `just dev`: run pi with only this package's extensions.

### Dependencies

Runtime:

- [`@ff-labs/fff-node`](https://github.com/dmtrKovalenko/fff): native fuzzy search.
- `tree-sitter-bash` and `web-tree-sitter`: Bash effect and safety parsing.
- [`graphify`](https://graphify.net/): optional CLI for the Graphify skill and `/graphify`; requires the OpenAI backend for semantic extraction.
- pi core packages and `typebox`: peer dependencies from the pi host.

Development:

- `@biomejs/biome`: linting, formatting, and import order.
- `typescript` and `@types/node`: type checking.
- `vitest`: tests.
- `@earendil-works/pi-agent-core`: pi development and test APIs.

`package-lock.json` is committed so local and CI installs resolve the same graph.
