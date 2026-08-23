import { homedir } from "node:os";
import { basename, dirname, isAbsolute, resolve } from "node:path";

/**
 * Canonical name of an extension for `extensions: [...]` allowlist matching.
 * Lowercased — extension names match case-insensitively so `extensions: [Mcp]`
 * resolves the same as `[mcp]`.
 * Directory extensions (`foo/index.ts`) resolve to the parent directory name;
 * single-file extensions to the basename minus `.ts`/`.js`.
 */
export function extensionCanonicalName(extPath: string): string {
    const base = basename(extPath);
    const name =
        base === "index.ts" || base === "index.js"
            ? basename(dirname(extPath))
            : base.replace(/\.(ts|js)$/, "");
    return name.toLowerCase();
}

/**
 * Classify `extensions: string[]` frontmatter entries for the loader-level filter.
 *
 * An entry is a PATH when it contains a path separator or starts with `~`, and a
 * NAME otherwise. `"*"` sets the wildcard flag (keep all default-discovered extensions).
 *
 * Path entries are resolved (`~` expanded, made absolute against `cwd`) into `paths`
 * — and their canonical name is also added to `names`. The loader override matches
 * everything by canonical name, so path-loaded extensions are matched via their name
 * rather than their post-staging `Extension.path`.
 */
export function parseExtensionsSpec(
    entries: string[],
    cwd: string,
): { names: Set<string>; paths: string[]; wildcard: boolean } {
    const names = new Set<string>();
    const paths: string[] = [];
    let wildcard = false;
    for (const entry of entries) {
        if (!entry) continue;
        if (entry === "*") {
            wildcard = true;
            continue;
        }
        const isPathEntry = entry.includes("/") || entry.includes("\\") || entry.startsWith("~");
        if (!isPathEntry) {
            names.add(entry.toLowerCase());
            continue;
        }
        let p = entry;
        if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) {
            p = homedir() + p.slice(1);
        }
        const abs = isAbsolute(p) ? p : resolve(cwd, p);
        paths.push(abs);
        names.add(extensionCanonicalName(abs));
    }
    return { names, paths, wildcard };
}
