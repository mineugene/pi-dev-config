/**
 * Layer-boundary guard for feature slices.
 *
 * Each feature directory may contain `domain/`, `infra/`, and `adapters/`
 * subdirectories. Shared cross-feature code follows the same layers under
 * `src/shared/`. Dependencies point inward:
 *
 *   adapters uses infra, which uses domain; adapters also uses domain directly.
 *
 *   - domain      pure: no pi runtime, no fs/process I/O, no outward imports or
 *                 imports from another feature.
 *   - infra       concrete I/O: may use pi/libs and domain, but never adapters.
 *   - adapters    the pi-facing ring: unrestricted within the feature layering.
 *   - shared      never depends on any feature.
 *
 * type-only imports (`import type ...`) carry no runtime dependency and are allowed
 * everywhere.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const SRC = fileURLToPath(new URL(".", import.meta.url));
const LAYERS = ["domain", "adapters", "infra"] as const;
const PI_RUNTIME = /^@earendil-works\//;
const IO_BUILTIN = /^node:(?:fs|fs\/promises|child_process)$/;

function collectSources(dir: string): string[] {
    const out: string[] = [];
    for (const entry of readdirSync(dir)) {
        const full = join(dir, entry);
        if (statSync(full).isDirectory()) out.push(...collectSources(full));
        else if (full.endsWith(".ts") && !full.endsWith(".test.ts")) out.push(full);
    }
    return out;
}

function layerDirs(layer: (typeof LAYERS)[number]): string[] {
    const out: string[] = [];
    for (const file of collectSources(SRC)) {
        const parts = relative(SRC, file).split(sep);
        const index = parts.lastIndexOf(layer);
        if (index !== -1) {
            const dir = join(SRC, ...parts.slice(0, index + 1));
            if (!out.includes(dir)) out.push(dir);
        }
    }
    return out;
}

/** Every `import`/`export ... from "spec"` in the source, with its type-only flag. */
function moduleRefs(source: string): Array<{ typeOnly: boolean; spec: string }> {
    const pattern = /(?:import|export)\s+(type\s+)?[\s\S]*?from\s*["']([^"']+)["']/g;
    const refs: Array<{ typeOnly: boolean; spec: string }> = [];
    for (const match of source.matchAll(pattern)) {
        refs.push({ typeOnly: match[1] !== undefined, spec: match[2] ?? "" });
    }
    return refs;
}

/** The layer a specifier targets (`../infra/config.ts` maps to "infra"), or undefined. */
function targetLayer(spec: string): (typeof LAYERS)[number] | undefined {
    return LAYERS.find((layer) => spec.includes(`/${layer}/`));
}

function featureOwner(relPath: string): string | undefined {
    const match = relPath
        .split(sep)
        .join("/")
        .match(/(?:^|\/)features\/([^/]+)\//);
    return match?.[1];
}

function scan(
    layer: (typeof LAYERS)[number],
    forbid: (
        ref: { typeOnly: boolean; spec: string },
        context: { rel: string; owner: string | undefined },
    ) => string | null,
): string[] {
    const failures: string[] = [];
    for (const dir of layerDirs(layer)) {
        for (const file of collectSources(dir)) {
            const rel = relative(SRC, file);
            const owner = featureOwner(rel);
            for (const ref of moduleRefs(readFileSync(file, "utf8"))) {
                const reason = forbid(ref, { rel, owner });
                if (reason) failures.push(`${rel}: ${reason} (import "${ref.spec}")`);
            }
        }
    }
    return failures;
}

describe("layer boundaries", () => {
    it("domain stays pure and feature-local", () => {
        expect(
            scan("domain", ({ typeOnly, spec }, { rel }) => {
                if (PI_RUNTIME.test(spec) && !typeOnly)
                    return "domain must not import the pi runtime";
                if (IO_BUILTIN.test(spec)) return "domain must not do fs/process I/O";
                const layer = targetLayer(spec);
                if (layer && layer !== "domain") return `domain must not import ${layer}`;
                const owner = featureOwner(rel);
                if (owner && spec.startsWith(".")) {
                    const target = relative(SRC, resolve(SRC, rel, "..", spec))
                        .split(sep)
                        .join("/");
                    const targetOwner = target.match(/^features\/([^/]+)\//)?.[1];
                    if (targetOwner && targetOwner !== owner)
                        return `domain must not import another feature (${targetOwner})`;
                }
                return null;
            }),
        ).toEqual([]);
    });

    it("infra never imports adapters", () => {
        expect(
            scan("infra", ({ spec }) => {
                const layer = targetLayer(spec);
                if (layer === "adapters") return "infra must not import adapters";
                return null;
            }),
        ).toEqual([]);
    });

    it("shared code never imports a feature", () => {
        const failures: string[] = [];
        for (const file of collectSources(join(SRC, "shared"))) {
            const rel = relative(SRC, file);
            for (const ref of moduleRefs(readFileSync(file, "utf8"))) {
                if (ref.spec.includes("/features/"))
                    failures.push(`${rel}: shared must not import features (import "${ref.spec}")`);
            }
        }
        expect(failures).toEqual([]);
    });
});
