---
name: update-dependencies
description: "Update npm or NuGet dependencies by mode: security (vulnerable and deprecated only), compatible (latest non-breaking), or latest."
argument-hint: "security | compatible | latest [npm|nuget] [path]"
disable-model-invocation: true
---
# Update dependencies

Update the project's dependencies in one **mode**. One skill covers every
ecosystem; the mode decides which packages move and how far.

| Mode         | Moves                                                    | Ceiling                       |
| ------------ | -------------------------------------------------------- | ----------------------------- |
| `security`   | Only packages with a vulnerability or deprecation        | Lowest version that clears it |
| `compatible` | Every package                                            | Newest within the declared range or the same major |
| `latest`     | Every package                                            | Newest stable, majors included |

Take the mode from the user's arguments. When absent, ask. Detect the
ecosystem from manifests (`package.json` and its lockfile; `*.csproj`,
`Directory.Packages.props`). For each one found, read its reference and follow
it for commands: [npm](./npm.md), [nuget](./nuget.md). Do several ecosystems
in sequence, one at a time.

## Steps

1. Start from a clean tree for the manifests. Run the project's check
   (tests, build) and record the result as the **baseline**. Stop and report
   if the baseline is red.
2. Build the **findings** list with the ecosystem's audit commands: every
   vulnerable and deprecated package, direct and transitive, with its
   severity, current version, fixed version, and the chain of parents that
   brings it in.
3. For `compatible` and `latest`, add the ecosystem's outdated packages that
   are inside the mode's ceiling.
4. Resolve each **direct** package at or below its mode ceiling.
5. Resolve each **transitive** finding by the [ladder](#transitive-ladder).
6. After each resolution, run the check. When it goes red against the
   baseline, revert that resolution and record it as **blocked** with the
   failure.
7. Re-run the audit commands. Done when every finding is **resolved**,
   **blocked**, or **deferred**, and the report below is written.

## Transitive ladder

Take the first rung that clears the finding. Never skip to a lower rung
without trying the rung above.

1. **Upgrade the parent** that brings it in: the newest parent version, within
   the mode's ceiling, whose resolved tree no longer contains the bad
   version. Check every parent chain; a transitive often has several.
2. **Defer a parent major** in `security` and `compatible`: when only a
   parent major clears the finding, go to rung 3 and list the major upgrade
   in the report as an option. `latest` takes the major.
3. **Pin** the transitive to its fixed version with the ecosystem's override
   mechanism. Add a note beside the pin naming the finding and the parent
   that should drop it.
4. **Promote to direct** only where the ecosystem has no override mechanism.
5. **Blocked** when no fixed version exists. Report the advisory.

Pins are debt: each one stays only until its parent releases a fix.

## Report

Write one table, then stop. Do not commit; the user decides (the `commit`
skill applies).

- **Resolved**: package, from, to, mode rung used (direct, parent upgrade, pin).
- **Pins added**: package, version, finding, parent to watch.
- **Blocked**: package, finding, failure or missing fix.
- **Deferred**: parent majors that would remove a pin, and updates beyond the
  mode's ceiling.
