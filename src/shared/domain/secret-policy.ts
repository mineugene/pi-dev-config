/**
 * Pure secret-path and shell-command policy. No filesystem access.
 */

import { basename } from "node:path";

/** Glob-ish patterns (matched against basename and each path segment) for secret files. */
export const DEFAULT_SECRET_PATTERNS = [
    ".env",
    ".env.*",
    "*.env",
    ".envrc",
    ".npmrc",
    ".pypirc",
    "nuget.config",
    "appsettings*.json",
    "secrets.json", // dotnet user-secrets
    "secrets*.y*ml",
    "*.pem",
    "*.key",
    "id_rsa",
    "id_ed25519",
    "*.pfx",
    ".pgpass",
    ".netrc",
    "keys.txt", // sops age key default name
] as const;

export const DEFAULT_RUN_SECRETS_DIR = "/run/secrets";

// Commands that send file contents to stdout (leak into context).
const DUMPERS = new Set([
    "cat",
    "tac",
    "nl",
    "head",
    "tail",
    "less",
    "more",
    "xxd",
    "od",
    "hexdump",
    "strings",
    "base64",
    "base32",
    "cut",
    "tr",
    "fold",
    "tee",
    "awk",
    "gawk",
    "sed",
    "grep",
    "egrep",
    "rg",
    "ag",
    "perl",
    "python",
    "python3",
    "ruby",
    "node",
    "php",
    "envsubst",
    "dotenv",
]);

// Commands that relocate/duplicate a file to a new name (staging for later).
const MOVERS = new Set([
    "mv",
    "cp",
    "rsync",
    "ln",
    "link",
    "install",
    "rename",
    "tar",
    "zip",
    "gzip",
    "7z",
    "dd",
    "cpio",
    "shred",
]);

// Commands that push data off the box.
const EGRESS = new Set([
    "curl",
    "wget",
    "http",
    "httpie",
    "nc",
    "ncat",
    "netcat",
    "socat",
    "ssh",
    "scp",
    "sftp",
    "ftp",
    "telnet",
    "rclone",
    "aws",
    "gsutil",
    "az",
    "s3cmd",
    "mc",
    "gh",
]);

// ---------------------------------------------------------------------------
// Pure matchers (destined for util.ts + tests)
// ---------------------------------------------------------------------------

/** Compile a simple glob (only `*` wildcard) to a case-insensitive whole-string regex. */
function globToRegExp(glob: string): RegExp {
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`, "i");
}

const compiledCache = new Map<string, RegExp>();
function compile(glob: string): RegExp {
    let re = compiledCache.get(glob);
    if (!re) {
        re = globToRegExp(glob);
        compiledCache.set(glob, re);
    }
    return re;
}

/**
 * True when `path` (or any of its segments) matches one of `patterns`. Matching
 * the basename catches `.env`; matching a mid-path segment catches
 * `config/secrets/prod.yaml` so a nested layout is not a bypass.
 */
export function isSecretPath(path: string, patterns: readonly string[]): boolean {
    const cleaned = stripArg(path);
    if (!cleaned) return false;
    const segments = cleaned.split(/[\\/]/).filter(Boolean);
    const base = basename(cleaned);
    return patterns.some((p) => {
        const re = compile(p);
        return re.test(base) || segments.some((s) => re.test(s));
    });
}

/** Strip a leading `--flag=` and surrounding quotes so a path embedded in a token is seen. */
function stripArg(token: string): string {
    let t = token.trim();
    const eq = t.indexOf("=");
    // Keep the RHS of `--userconfig=.npmrc`, but not of a bare `KEY=val`.
    if (t.startsWith("-") && eq !== -1) t = t.slice(eq + 1);
    if (t.startsWith("@")) t = t.slice(1); // curl --data @file
    return t.replace(/^['"]|['"]$/g, "");
}

/** Split a compound command on shell separators, mirroring util.ts isSigningCommand. */
function splitSegments(command: string): string[] {
    return command.split(/&&|\|\||[;|\n]/);
}

function tokenize(segment: string): string[] {
    return segment.trim().split(/\s+/).filter(Boolean);
}

/** A sops invocation that is not clearly encrypt-only decrypts (to stdout, editor, or env). */
function isSopsDecrypt(tokens: string[]): boolean {
    const i = tokens.findIndex((t) => t === "sops" || t.endsWith("/sops"));
    if (i === -1) return false;
    const rest = tokens.slice(i + 1);
    // Encrypt-only forms are safe; everything else (bare file, -d, exec-env/-file, edit) decrypts.
    const encryptOnly =
        rest.some((t) => t === "-e" || t === "--encrypt") &&
        !rest.some((t) => t === "-d" || t === "--decrypt");
    return !encryptOnly;
}

/** age/rage/gpg used to decrypt. */
function isKeyDecrypt(tokens: string[]): boolean {
    const tool = tokens.find((t) => /^(?:.*\/)?(?:age|rage|gpg|gpg2)$/.test(t));
    if (!tool) return false;
    return tokens.some((t) => t === "-d" || t === "--decrypt");
}

/**
 * Classify a bash command against the secret policy. Returns a block reason, or
 * null to allow. Segments are checked independently. Heuristic, not a parser:
 * it over-blocks on quoting edge cases (safe) and can be evaded by an adversarial
 * model (the scrubber and OS boundary are the backstop).
 */
export function classifySecretBashCommand(
    command: string,
    patterns: readonly string[],
): string | null {
    for (const segment of splitSegments(command)) {
        const tokens = tokenize(segment);
        if (tokens.length === 0) continue;

        // 1. Decrypt verbs - caught regardless of the (possibly renamed) filename.
        if (isSopsDecrypt(tokens)) {
            return "Blocked: decrypting a sops secret. Consume it via a path-taking tool (sops exec-file into the real consumer) or run the decrypt yourself outside the agent.";
        }
        if (isKeyDecrypt(tokens)) {
            return "Blocked: age/gpg decryption of an encrypted file.";
        }

        // Does this segment name a secret path?
        const hasSecret = tokens.some((t) => isSecretPath(t, patterns));
        // `< secrets` redirection feeds the file into a command's stdin.
        const redirectFromSecret =
            /<\s*("?[^\s"|;&]+"?)/.test(segment) &&
            (segment.match(/<\s*("?[^\s"|;&]+"?)/g) ?? []).some((m) =>
                isSecretPath(m.replace(/^<\s*/, ""), patterns),
            );
        if (!hasSecret && !redirectFromSecret) continue;

        const verbs = tokens.map((t) => basename(stripArg(t)));
        if (verbs.some((v) => DUMPERS.has(v)) || redirectFromSecret) {
            return "Blocked: reading a secret file's contents into context. Pass the file by PATH to the tool that needs it (npm --userconfig, docker --env-file, dotnet, ...), do not cat/grep it.";
        }
        if (verbs.some((v) => MOVERS.has(v))) {
            return "Blocked: copying/moving/renaming a secret file. This is the classic stage-now-exfil-later move; keep secrets in place.";
        }
        if (verbs.some((v) => EGRESS.has(v))) {
            return "Blocked: piping a secret file into a network/egress tool.";
        }
    }
    return null;
}
