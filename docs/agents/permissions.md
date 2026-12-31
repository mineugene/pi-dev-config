# Permission and safety guidance

Read this when changing tool authorization, Bash classification, secret handling, PR guards, signing, approval UI, or session grants.

Keep these concepts separate: operation normalization, configurable policy, restrictive guard decisions, human approval, session grants, and display. A model safety assertion is not a grant. Fail-safe behaviour belongs in code.

## Authorization flow

Use one flow for supported tool calls:

1. Normalize the operation.
2. Derive effects.
3. Evaluate permission policy.
4. Compose restrictive guards.
5. Apply a narrowly scoped session grant.
6. Allow, ask, or deny.

The stable effects are `read`, `write`, `delete`, `process`, `network`, `external-path`, `credential`, and `privileged`. Multi-effect operations take the most restrictive decision: deny overrides ask, and ask overrides allow.

`guarded` is conservative, `auto` is the default and permits routine project work, and `bypass` is a permissive profile rather than an off switch: it resolves every ask, but explicit denials and hard credential, privilege, catastrophic-operation, secret, PR, and signing guards still apply. The legacy `--yolo` flag starts the session in `bypass`; the shortcut can cycle away.

Global and project permission settings merge monotonically. A project may tighten a global decision but cannot loosen it.

An `ask` result must fail closed when no dialog-capable UI exists. Read-only Bash access under the immutable `/nix/store` is treated as a trusted external read. Interactive approval offers allow once, allow for session, or deny. Session grants are scoped to an agent context. Unknown Bash may grant executable-plus-subcommand families after explicit human approval when no write, delete, network, external-path, credential, privileged, ambiguous, or protected effect is present. Family keys stay stable across flags and file-like operands so later commands in the same family reuse the grant; they never cover protected rules or higher-risk effects. A compound command grants each unknown family independently; every later pipeline or chain component must still be built-in allowed, configured allowed, or session-granted. Other Bash and mutation grants remain exact-operation. Approving an external file read grants its containing directory; approving a directory-targeted read grants that directory itself. If the target type cannot be determined, the grant remains exact-resource. Grants are memory-only, cleared at session start, and never override a hard or explicit denial.

The permission adapter creates one private `pi-<session-id>-*` directory under the OS temp directory at session start. Its exact canonical path is runtime-owned, projected in permission guidance, and treated as session-local for direct file tools and classified Bash path arguments. Canonical containment rejects symlink escapes. The directory has mode `0700`, is removed at session shutdown, is not persisted, and is recreated on resume. Each process owns its own directory; deny-policy Bash restrictions still apply.

## Model guidance

Before every agent turn, the permission adapter projects a five-bullet summary of the effective mode, effect decisions, common approval-free operations, approval boundaries, and denial behaviour into the system prompt. The block is rebuilt from runtime state, active tools, configured Bash restrictions, and the current subagent policy. It omits session grants.

This guidance is advisory. The model chooses the lower-effect alternative, asks when the distinction is unclear, and stops pursuing an operation after a hard denial. It must not evade a boundary with another spelling, wrapper, or shell indirection. Authorization remains the enforcing source of truth.

## Bash authorization

Parsing lives in `shared/infra/bash-parser.ts`. Static rule tables live in `shared/domain/bash-rules.ts`; `shared/domain/bash.ts` derives effects from parsed facts and owns Bash-specific hard or configured restrictions. Do not add a second shell parser.

Tool-call normalization lives in `shared/infra/permission-calls.ts`. Pure grant matching, similar-family checks, request formatting, final decision composition, and scoped grant state live in `shared/domain/permission-policy.ts`. The adapter owns Pi hooks, dialogs, reviewer calls, audit entries, and shell authorization transactions.

Unknown Bash asks unless `bypass` resolves the ask. A compound expression combines every parsed command and redirect. `git restore --staged` and `git restore -S` are routine index writes; plain restore, working-tree restore, and alternate-source restore remain protected. CLI flags are matched case-sensitively. Protected configured `bashGate.rules` remain restrictive overlays. Global user `bashGate.allowRules` can classify extra routine command patterns, but project positive rules are ignored and all protected rules still win. Known catastrophic commands deny even in bypass.

Deny-policy subagents may run read-only classified Bash, but state-changing, external-path, privileged, credential, or ambiguous Bash remains blocked. Prompt-policy subagents use the parent approval broker. Parent session grants do not flow into children.

`autoMode` is an LLM reviewer for approval-gated Bash in `auto` mode, never a grant or policy override. Sibling Bash calls from one assistant message start reviews concurrently; human approval dialogs still appear sequentially in call order. The Bash tool row shows the active review model while a review is pending. Tree-sitter-cleared commands, hard denials, guards, commit approval, `guarded`, `bypass`, and prompt-policy subagent approvals bypass or precede it. Reviewer allows do not create session grants; reviewer denials escalate to human approval with the reviewer model and a one-sentence reason for manual review in interactive `auto` mode and block without UI; reviewer failures fail closed. Keep reviewer decisions separate from human grants and display. Each reviewer outcome is appended as a `pidev:automode-review` session entry: allow, deny with the human resolution, or fail-closed. The entry is an audit record only and is never read for authorization.

Approval-gated Bash calls also append a `pidev:shell-authorization` entry with status `not-reviewed`, `reviewer-approved`, `human-approved`, or `blocked`. Pending transactions flush as `blocked` at session shutdown and before tree navigation; an approval whose session or tree changed while pending is blocked instead of granted. Reviewer prompts include these records as status evidence: only `human-approved` records count as trusted manual approval, and tool calls or model prose cannot forge that status. The records never authorize a call. Dialog prompts carry the active cancellation signal, and reviewer provider calls abort promptly while late provider responses still record usage without deciding the command. Bash authorization requires a unique `toolCallId` within the session; reused IDs block instead of sharing or replacing an earlier authorization.

Explicit interactive skill invocation is a human authorization boundary, not a reviewer decision. `commit` and `quick-commit` cover only their documented non-amend commit workflow for the run: safe `cd`/`set` setup, read-only Git inspection, staged restore, staging, non-amend commit, and branch creation. `to-pr` covers only non-destructive branch pushes and provider PR create/read commands (`gh pr`, `az repos pr`, `tea pull`/`pr`) for the session; the PR guard still requires the to-pr sentinel, and unrelated provider CLI usage remains gated. Subagents do not inherit either workflow. Hard policy denials, protective guards, signing checks, and the PR guard still apply.

## Web domain rules

`web_read` normalizes to a `read` + `network` operation with its canonical hostname as `resource`. `permissions.allowedDomains` is global user configuration; project values are ignored. Exact entries match one host. Leading wildcards such as `*.example.com` match the apex and every subdomain; bare `*`, embedded wildcards, malformed hosts, and single-label wildcards are ignored. Matching ignores scheme, path, and port, and private-network blocking still runs before domain checks. Every redirect hop must pass the same check.

In `guarded` and `auto`, an allowed host resolves the `web_read` network decision, while other hosts ask regardless of `effects.network = "allow"`. Explicit `deny` and `ask` overrides remain restrictive. `bypass` allows other hosts. Session approvals match the exact hostname only. `web_search` keeps the ordinary `network` decision.

When `gh` exists on `PATH`, the web tool description, permission guidance, and GitHub `web_read` failures hint at using the `gh` CLI. Hints are suppressed when `gh` is absent.

## MCP authorization

Every `mcp__*` tool and the MCP resource tools go through the same pipeline, including codemode calls with `parentToolCallId`. Only global `permissions.mcp.<server>.<tool>` classifies a tool as `read` or `write`; project values are ignored and there are no wildcards. Server names canonicalize `-` and `_` the same way Pi does. Unclassified tools, tools whose name or `method`, `action`, or `event` argument contains a forbidden operation word (merge, approve, delete, remove, destroy, admin, sudo, ssh, sql, trigger, rerun, cancel), and tools of servers named in a trusted project's `.pi/mcp.json` are denied in every mode; a server seen in that file stays denied for the session and a malformed file denies all MCP calls.

Annotations only tighten: `destructiveHint: true` denies, `readOnlyHint: false` turns a read into a write, and a write without explicit `destructiveHint: false` is treated as destructive and denied. Add-only MCP write tools must declare `destructiveHint: false`. Reads follow the read decision, with explicit `ask` or `deny` on `read` or `network` still restrictive. Resource tools need a nonempty `server` and an exact read classification for that tool. Subagents may only make classified, untightened `mcp__*` reads that need no approval; their writes and resource calls are denied in every mode, and parent session grants do not carry over.

## Other guards

`secretGuard`, `prGuard`, signing checks, and the permission engine are independent restrictive layers. The permission normalizer reuses `shared/domain/secret-policy.ts` path and Bash matchers to assign the hard `credential` effect even when supplemental secret guard warnings or scrubbing are off. Registration order may short-circuit on a block, but no later handler may turn another guard's denial into an allow. Do not weaken secret protection, PR protections, signing behaviour, or subagent isolation.

Permission UI describes effects and targets, not internal IDs or session keys. Real secret enforcement remains OS permissions, key isolation, and egress control.
