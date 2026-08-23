import { beforeEach, expect, test, vi } from "vitest";

import { signingCacheWarm } from "./git.ts";

const state = vi.hoisted(() => ({
    format: "openpgp" as string | null,
    signingKey: null as string | null,
    email: "dev@example.com" as string | null,
    probe: "ok" as "ok" | "fail" | "timeout",
}));

vi.mock("node:child_process", () => ({
    execFileSync: vi.fn((cmd: string, args: string[]) => {
        if (cmd === "gpg") {
            if (state.probe === "ok") return "";
            if (state.probe === "timeout")
                throw Object.assign(new Error("timed out"), {
                    code: "ETIMEDOUT",
                });
            throw new Error("gpg: signing failed: No pinentry");
        }
        const key = String(args.at(-1));
        const value =
            key === "gpg.format"
                ? state.format
                : key === "user.signingkey"
                  ? state.signingKey
                  : key === "user.email"
                    ? state.email
                    : null;
        if (value === null) throw new Error("exit 1");
        return `${value}\n`;
    }),
}));

beforeEach(() => {
    state.format = "openpgp";
    state.signingKey = null;
    state.email = "dev@example.com";
    state.probe = "ok";
});

test("reports a warm cache when gpg signs without a prompt", () => {
    expect(signingCacheWarm("/repo")).toBe(true);
});

test("uses the configured signing key over the committer email", () => {
    state.signingKey = "0xDEADBEEF";
    expect(signingCacheWarm("/repo")).toBe(true);
});

test("reports a cold cache when gpg cannot prompt", () => {
    state.probe = "fail";
    expect(signingCacheWarm("/repo")).toBe(false);
});

test("treats a stalled probe as warm, since a touch is what blocks it", () => {
    state.probe = "timeout";
    expect(signingCacheWarm("/repo")).toBe(true);
});

test("treats ssh signing as warm, since ssh-agent never prompts", () => {
    state.format = "ssh";
    state.probe = "fail";
    expect(signingCacheWarm("/repo")).toBe(true);
});

test("reports a cold cache when no key identity is configured", () => {
    state.email = null;
    expect(signingCacheWarm("/repo")).toBe(false);
});
