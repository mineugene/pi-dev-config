/**
 * secretGuard - layered guard for plaintext secret files (.env, .npmrc,
 * nuget.config, appsettings*.json, dotnet user-secrets, ssh keys, ...). Ciphertext
 * names (sops/age/gpg blobs) are not blocked by path; only the decrypt command gate
 * and the value scrubber cover them.
 *
 * THREAT MODEL - READ THIS BEFORE TRUSTING IT.
 * This extension runs INSIDE the agent process and its source lives in a repo
 * the agent can edit/write/bash. It is NOT a security boundary against an
 * adversarial or prompt-injected model: such a model can rewrite this file,
 * turn off its supplemental layers, or setActiveTools past it. Treat it as (a) accident
 * and lazy-leak prevention for a cooperative model and (b) a tripwire. The real
 * boundary lives where the agent cannot reach: OS file permissions, sops age/PGP
 * key isolation, and network egress control. See the checklist in the PR/README.
 *
 * Three layers, weakest to strongest:
 *   1. Path gate (tool_call): deny a built-in file tool (read/grep/find/ls/edit/
 *      write) pointed at a secret path. Blocks the honest path; a rename escapes it.
 *   2. Command gate (tool_call/bash): deny a bash segment that decrypts a sops/
 *      age/gpg blob, dumps a secret path, relocates one to a staging name (the
 *      "store now, decrypt/exfil later" move), or pipes one into an egress tool.
 *      Heuristic over the command string, not a shell parser; leaky by nature.
 *   3. Output scrubber (tool_result): replace known secret VALUES in every tool
 *      result with ***. Matches on value, not path, so it survives a rename and is
 *      the layer that answers "what if they renamed the file". Only covers values
 *      it can learn up front (configured plaintext files + readable /run/secrets);
 *      a secret the model freshly mints cannot be scrubbed.
 *
 * The pure matchers below (isSecretPath / classifySecretBashCommand / scrubSecrets)
 * are kept side-effect free and SHOULD move into util.ts with unit tests mirroring
 * isSigningCommand / isGuardedPrCommand once the shape settles.
 */

import { readdirSync, readFileSync } from "node:fs";
import { basename, isAbsolute, resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import {
    classifySecretBashCommand,
    DEFAULT_RUN_SECRETS_DIR,
    DEFAULT_SECRET_PATTERNS,
    isSecretPath,
} from "../../../shared/domain/secret-policy.ts";
import type { PiDevConfig } from "../../../shared/infra/config.ts";

// ---------------------------------------------------------------------------
// Defaults
// ---------------------------------------------------------------------------

/** Values shorter than this are too generic to redact safely (e.g. "true", a port). */
const DEFAULT_MIN_SECRET_LEN = 6;

/**
 * Dotenv/ini keys whose values are treated as secrets. Without this, every
 * value in a plaintext config becomes a redaction needle, so an ordinary
 * entry (a username, a path) gets blanked from output the model still needs.
 */
const SECRET_KEY =
    /(secret|token|passw|credential|api[_-]?key|access[_-]?key|private[_-]?key|auth|bearer|client[_-]?(?:secret|id))/i;

/** Where sops-nix drops decrypted plaintext at activation. */

/**
 * Replace every occurrence of a known secret value (and its base64 form) in
 * `text` with a placeholder. Literal replacement, so no regex escaping needed.
 */
export function scrubSecrets(text: string, needles: readonly string[]): string {
    let out = text;
    for (const needle of needles) {
        if (needle && out.includes(needle)) out = out.split(needle).join("***REDACTED***");
    }
    return out;
}

/**
 * Build the redaction needle set from a value list: each value plus its base64
 * encoding (padded and unpadded), filtered to those at least `minLen` long and
 * sorted longest-first so a longer secret is redacted before a substring of it.
 */
export function buildNeedles(values: Iterable<string>, minLen: number): string[] {
    const set = new Set<string>();
    for (const raw of values) {
        const v = raw.trim();
        if (v.length < minLen) continue;
        set.add(v);
        const b64 = Buffer.from(v, "utf8").toString("base64");
        set.add(b64);
        set.add(b64.replace(/=+$/, ""));
    }
    return [...set].sort((a, b) => b.length - a.length);
}

// ---------------------------------------------------------------------------
// Secret value loading (for the scrubber)
//
// The guard deliberately does NOT decrypt sops here; that would need the key and
// defeat the point. It scrubs plaintext it can already see: configured dotfiles
// and the decrypted /run/secrets tree IF this uid can read it. If it cannot read
// /run/secrets (the desired OS boundary), those plaintexts never reach tool
// output either, so there is nothing to scrub - consistent, not a gap.
// ---------------------------------------------------------------------------

/**
 * Parse values out of a plaintext config file. JSON contributes every string;
 * a dotenv/ini file contributes only the RHS of credential-named keys.
 */
export function parseValues(content: string, path: string): string[] {
    const values: string[] = [];
    const base = basename(path).toLowerCase();
    if (base.endsWith(".json")) {
        try {
            collectJsonStrings(JSON.parse(content), values);
        } catch {
            // Malformed JSON: fall through to line parsing.
        }
    }
    // dotenv / npmrc / ini: RHS of the first `=` on each non-comment line.
    for (const line of content.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
        const eq = trimmed.indexOf("=");
        if (eq === -1) continue;
        if (!SECRET_KEY.test(trimmed.slice(0, eq))) continue;
        values.push(
            trimmed
                .slice(eq + 1)
                .trim()
                .replace(/^["']|["']$/g, ""),
        );
    }
    return values;
}

function collectJsonStrings(node: unknown, out: string[]): void {
    if (typeof node === "string") out.push(node);
    else if (Array.isArray(node)) for (const v of node) collectJsonStrings(v, out);
    else if (node && typeof node === "object") {
        for (const v of Object.values(node)) collectJsonStrings(v, out);
    }
}

function loadSecretValues(cwd: string, cfg: NonNullable<PiDevConfig["secretGuard"]>): string[] {
    const values: string[] = [];
    const files = new Set(cfg.scrubFrom ?? [".env", ".envrc", ".npmrc"]);
    for (const file of files) {
        const abs = isAbsolute(file) ? file : resolve(cwd, file);
        try {
            values.push(...parseValues(readFileSync(abs, "utf8"), abs));
        } catch {
            // Missing/unreadable: skip. Unreadable /run/secrets is the intended boundary.
        }
    }
    // Whole-file contents of /run/secrets/* (each file holds one plaintext secret).
    const runDir = cfg.runSecretsDir ?? DEFAULT_RUN_SECRETS_DIR;
    try {
        for (const entry of readdirSync(runDir, { withFileTypes: true })) {
            if (!entry.isFile()) continue;
            try {
                values.push(readFileSync(resolve(runDir, entry.name), "utf8").trim());
            } catch {
                // Not readable by this uid: good, nothing to scrub.
            }
        }
    } catch {
        // No /run/secrets or not readable.
    }
    return values;
}

// ---------------------------------------------------------------------------
// Wiring
// ---------------------------------------------------------------------------

const FILE_TOOLS = new Set(["read", "grep", "find", "ls", "edit", "write"]);

function isTextPart(part: unknown): part is { type: "text"; text: string } {
    return (
        typeof part === "object" &&
        part !== null &&
        (part as { type?: unknown }).type === "text" &&
        typeof (part as { text?: unknown }).text === "string"
    );
}

export default function registerSecretGuard(
    pi: ExtensionAPI,
    configRef: { current: PiDevConfig },
): void {
    let needles: string[] = [];

    const refresh = (ctx: { cwd: string }) => {
        const cfg = configRef.current.secretGuard ?? {};
        const minLen = cfg.minSecretLen ?? DEFAULT_MIN_SECRET_LEN;
        needles = buildNeedles(loadSecretValues(ctx.cwd, cfg), minLen);
    };

    pi.on("session_start", async (_event, ctx) => refresh(ctx));
    refresh({ cwd: process.cwd() });

    const patterns = () => [
        ...DEFAULT_SECRET_PATTERNS,
        ...(configRef.current.secretGuard?.paths ?? []),
    ];

    // Layers 1 + 2: pre-execution gate.
    pi.on("tool_call", async (event, ctx: ExtensionContext) => {
        const cfg = configRef.current.secretGuard ?? {};
        if (cfg.mode === "off") return undefined;

        if (event.toolName === "bash") {
            const command = typeof event.input?.command === "string" ? event.input.command : "";
            const reason = classifySecretBashCommand(command, patterns());
            if (reason) return warnOrBlock(cfg.mode, reason, ctx);
            return undefined;
        }

        if (FILE_TOOLS.has(event.toolName)) {
            const path =
                typeof (event.input as { path?: unknown })?.path === "string"
                    ? (event.input as { path: string }).path
                    : "";
            if (path && isSecretPath(path, patterns())) {
                return warnOrBlock(
                    cfg.mode,
                    `Blocked: ${event.toolName} of a secret file (${path}). Its contents must not enter context; pass it by path to the consuming command instead.`,
                    ctx,
                );
            }
        }
        return undefined;
    });

    // Layer 3: post-execution scrubber. Runs even when the gate is bypassed
    // (renamed file, unforeseen dumper) because it matches on value, not path.
    pi.on("tool_result", async (event) => {
        if ((configRef.current.secretGuard?.mode ?? "block") === "off") return undefined;
        if (needles.length === 0) return undefined;
        let changed = false;
        const content = event.content.map((part) => {
            if (!isTextPart(part)) return part;
            const scrubbed = scrubSecrets(part.text, needles);
            if (scrubbed === part.text) return part;
            changed = true;
            return { ...part, text: scrubbed };
        });
        return changed ? { content } : undefined;
    });
}

function warnOrBlock(
    mode: string | undefined,
    reason: string,
    ctx: ExtensionContext,
): { block: boolean; reason: string } | undefined {
    if (mode === "warn") {
        if (ctx.hasUI) ctx.ui.notify(reason, "warning");
        return undefined;
    }
    return { block: true, reason };
}
