# npm

Commands for [update-dependencies](./SKILL.md). Use the project's package
manager when `pnpm-lock.yaml` or `yarn.lock` exists; the npm commands below
name the intent.

## Findings

- Vulnerabilities: `npm audit --json` (direct and transitive; `via` shows the
  chain).
- Deprecations: `npm ls --all --parseable` for the package list, then
  `npm view <name>@<version> deprecated` per package. The install also prints
  `npm warn deprecated`.
- Parent chain: `npm explain <name>`.
- Outdated: `npm outdated --json` (`wanted` is the range ceiling, `latest` the
  newest).

## Moves

- Direct, `compatible`: `npm update <name>` (stays inside the range).
- Direct, `security` or `latest`: `npm install <name>@<version>`.
- Parent upgrade (ladder rung 1): `npm install <parent>@<version>`, then
  `npm explain <transitive>` to confirm the bad version is gone.
- `npm audit fix` without `--force` is a valid first pass for `security`; it
  stays semver-compatible. Never use `--force`.

## Pin

Add to `package.json`:

```json
"overrides": { "<transitive>": "<fixed-version>" }
```

Nest under the parent (`"<parent>": { "<transitive>": "..." }`) to limit the
pin to one chain. Run `npm install`, then `npm explain` to confirm.
pnpm uses `pnpm.overrides`; yarn uses `resolutions`.
