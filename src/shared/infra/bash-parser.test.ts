import { describe, expect, test } from "vitest";

import { extractBashFacts } from "./bash-parser.ts";

describe("extractBashFacts", () => {
    test("extracts commands, redirects, path-ish args, pipe presence, and flags", async () => {
        const facts = await extractBashFacts("git push origin main > out.txt | tee ./log.txt");

        expect(facts.hasPipe).toBe(true);
        expect(facts.commands.map((command) => command.argv)).toEqual([
            ["git", "push", "origin", "main"],
            ["tee", "./log.txt"],
        ]);
        expect(facts.commands[0]?.flags).toEqual([]);
        expect(facts.redirects).toContainEqual({ operator: ">", target: "out.txt" });
        expect(facts.pathCandidates).toContain("./log.txt");
        expect(facts.hasParseError).toBe(false);
    });

    test("extracts command and process substitutions", async () => {
        const facts = await extractBashFacts("printf '%s' \"$(pwd)\" <(git status)");

        expect(facts.constructs).toEqual(["command-substitution", "process-substitution"]);
    });

    test("does not classify pseudo-devices as path candidates", async () => {
        const facts = await extractBashFacts(
            "grep -rn needle docs/ 2>/dev/null | head; tee /dev/stderr </dev/stdin >/dev/tty; cat /dev/urandom >/dev/zero",
        );

        expect(facts.pathCandidates).toEqual(["docs/"]);
        expect(facts.redirects).toContainEqual({ operator: ">", target: "/dev/null" });
    });

    test("keeps kernel pseudo-filesystems and block devices as path candidates", async () => {
        const facts = await extractBashFacts("cat /proc/self/environ /sys/class/net /dev/sda");

        expect(facts.pathCandidates).toEqual(["/proc/self/environ", "/sys/class/net", "/dev/sda"]);
    });
});
