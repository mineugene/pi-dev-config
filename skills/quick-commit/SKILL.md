---
name: quick-commit
description: Commit the intended changes on the current branch without branch or worktree policy checks.
argument-hint: "Optional commit message or scope"
disable-model-invocation: true
---
# Quick Commit

Commit only the intended changes, on the current branch. Do not create, switch, rename, rebase, merge, or delete a branch or worktree. Do not push.

## Procedure

1. Run `git branch --show-current`. If the output is empty, stop and report `detached HEAD`.
2. Run `git status --short` and `git diff`. Read relevant untracked files listed in `git status --short`; `git diff` omits their contents.
3. Identify the paths changed by the intended work from `$ARGUMENTS` and the conversation. If the paths are unclear, ask which to include before staging. Group changes by concern so each group forms one atomic commit, unless `$ARGUMENTS` requests a single commit. Order prerequisite groups first.
4. For each group:
   - Stage exactly that group's paths with `git add <paths>`.
   - Run `git diff --cached --check` and `git diff --cached`.
     - If `--check` reports an error, stop and report it.
     - If the staged paths differ from the group, correct the staging area and
       repeat this step.
   - If the group includes executable code or tests, run the smallest existing
     validation command that covers them. Record its exit code. If no such
     command runs, record `skipped: <reason>`. Stop if validation fails.
   - Use `$ARGUMENTS` as the subject when it is a valid Conventional Commit
     subject and a single commit is intended. Otherwise derive the subject from
     the group's staged diff.
   - Run `git commit -m <subject>` in Bash, adding another `-m <body>` only when
     the subject does not explain the reason for the change. The harness
     prompts only when the signing cache is cold.

## Output

Report the result as a Markdown table. Use these fields in this order, omitting a row only when it has nothing to report:

| Field | Value |
|:------|:------|
| Branch | `<current-branch>` |
| Commits | `<hash> <subject>` (one per group) |
| Validation | `<command: exit code>` or `skipped: <reason>` |
| Blockers | hook output, signing wait, or failure reason |
