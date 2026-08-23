import { execFileSync } from "node:child_process";

/** Effective value of a single git config key in `cwd`, or null when unset. */
export function gitConfig(cwd: string, key: string): string | null {
    try {
        return execFileSync("git", ["config", "--get", key], {
            cwd,
            encoding: "utf8",
            stdio: ["ignore", "pipe", "ignore"],
        }).trim();
    } catch {
        // Exit 1 (key unset) or not a git repo.
        return null;
    }
}

/** True when the repo is configured to sign commits by default. */
export function repoSignsCommits(cwd: string): boolean {
    return gitConfig(cwd, "commit.gpgsign") === "true";
}

/**
 * Ceiling on the signing probe. A warm cache answers in milliseconds; a card
 * waiting for a physical touch answers only when the card gives up.
 */
const PROBE_TIMEOUT_MS = 2000;

/**
 * True when a signed commit needs no passphrase entry: the key already sits in
 * the gpg agent cache, or signing goes through `ssh-agent`, which never prompts.
 * `--pinentry-mode error` makes a cold cache fail instead of prompting.
 */
export function signingCacheWarm(cwd: string): boolean {
    if (gitConfig(cwd, "gpg.format") === "ssh") return true;
    const key = gitConfig(cwd, "user.signingkey") ?? gitConfig(cwd, "user.email");
    if (key === null) return false;
    try {
        execFileSync(
            "gpg",
            [
                "--batch",
                "--no-tty",
                "--pinentry-mode",
                "error",
                "--local-user",
                key,
                "--detach-sign",
                "-o",
                "/dev/null",
            ],
            {
                cwd,
                input: "probe",
                stdio: ["pipe", "ignore", "ignore"],
                timeout: PROBE_TIMEOUT_MS,
                killSignal: "SIGKILL",
            },
        );
        return true;
    } catch (error) {
        // Only a stalled probe means the touch is already pending and the
        // cache is warm; every other failure is a cold cache.
        return (error as { code?: string }).code === "ETIMEDOUT";
    }
}
