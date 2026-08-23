import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import registerAtMentionContext, {
    expandMention,
    formatAtMentionContext,
    parseAtMentions,
} from "./index.ts";

const fixtureDirs: string[] = [];

async function fixture() {
    const dir = await mkdtemp(join(tmpdir(), "pidev-at-mention-"));
    fixtureDirs.push(dir);
    await writeFile(join(dir, "foo.ts"), "one\ntwo\nthree\nfour\nfive\n");
    await writeFile(join(dir, "foo.ts:12"), "literal suffix file\n");
    await writeFile(join(dir, "foo bar.ts"), "alpha\nbeta\ngamma\n");
    return dir;
}

afterEach(async () => {
    await Promise.all(
        fixtureDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
    );
});

describe("parseAtMentions", () => {
    test("keeps line suffixes on unquoted and quoted mentions", () => {
        expect(parseAtMentions('read @foo.ts:2-3 and @"foo bar.ts:2"')).toEqual([
            { raw: "@foo.ts:2-3", path: "foo.ts:2-3" },
            { raw: '@"foo bar.ts:2"', path: "foo bar.ts:2" },
        ]);
    });

    test("keeps same file mentions with different line ranges", () => {
        expect(parseAtMentions("@foo.ts:1 @foo.ts:2 @foo.ts:1")).toEqual([
            { raw: "@foo.ts:1", path: "foo.ts:1" },
            { raw: "@foo.ts:2", path: "foo.ts:2" },
        ]);
    });
});

describe("formatAtMentionContext", () => {
    test("shares a hard context budget across mentions", () => {
        const content = formatAtMentionContext(
            [
                {
                    mention: { raw: "@one.ts", path: "one.ts" },
                    absolutePath: "/repo/one.ts",
                    text: "a".repeat(2_000),
                },
                {
                    mention: { raw: "@two.ts", path: "two.ts" },
                    absolutePath: "/repo/two.ts",
                    text: "b".repeat(2_000),
                },
            ],
            1_000,
        );

        expect(content.length).toBeLessThanOrEqual(1_000);
        expect(content).toContain("/repo/one.ts");
        expect(content).toContain("/repo/two.ts");
        expect(content).toContain("[...truncated;");
    });
});

describe("expandMention", () => {
    test("reads from a start line", async () => {
        const dir = await fixture();

        const expansion = await expandMention(dir, { raw: "@foo.ts:3", path: "foo.ts:3" });

        expect(expansion?.absolutePath).toBe(resolve(dir, "foo.ts"));
        expect(expansion?.mention.path).toBe("foo.ts");
        expect(expansion?.mention.lineRange).toEqual({ start: 3, end: undefined });
        expect(expansion?.text).toContain("three");
        expect(expansion?.text).not.toContain("two");
    });

    test("reads an inclusive line range", async () => {
        const dir = await fixture();

        const expansion = await expandMention(dir, { raw: "@foo.ts:2-3", path: "foo.ts:2-3" });

        expect(expansion?.mention.lineRange).toEqual({ start: 2, end: 3 });
        expect(expansion?.text).toContain("two");
        expect(expansion?.text).toContain("three");
        expect(expansion?.text).not.toContain("four");
    });

    test("supports quoted paths with spaces and line suffixes", async () => {
        const dir = await fixture();

        const expansion = await expandMention(dir, {
            raw: '@"foo bar.ts:2"',
            path: "foo bar.ts:2",
        });

        expect(expansion?.absolutePath).toBe(resolve(dir, "foo bar.ts"));
        expect(expansion?.text).toContain("beta");
        expect(expansion?.text).not.toContain("alpha");
    });

    test("treats exact files with suffix-looking names as exact paths", async () => {
        const dir = await fixture();

        const expansion = await expandMention(dir, { raw: "@foo.ts:12", path: "foo.ts:12" });

        expect(expansion?.absolutePath).toBe(resolve(dir, "foo.ts:12"));
        expect(expansion?.mention.lineRange).toBeUndefined();
        expect(expansion?.text).toContain("literal suffix file");
    });

    test("ignores invalid ranges and reads the base path", async () => {
        const dir = await fixture();

        const zero = await expandMention(dir, { raw: "@foo.ts:0", path: "foo.ts:0" });
        const descending = await expandMention(dir, { raw: "@foo.ts:3-2", path: "foo.ts:3-2" });

        expect(zero?.absolutePath).toBe(resolve(dir, "foo.ts"));
        expect(zero?.mention.lineRange).toBeUndefined();
        expect(zero?.text).toContain("one");
        expect(descending?.absolutePath).toBe(resolve(dir, "foo.ts"));
        expect(descending?.mention.lineRange).toBeUndefined();
        expect(descending?.text).toContain("one");
    });

    test("supports absolute paths with line suffixes", async () => {
        const dir = await fixture();
        const absolute = join(dir, "foo.ts");

        const expansion = await expandMention(dir, {
            raw: `@${absolute}:4`,
            path: `${absolute}:4`,
        });

        expect(expansion?.absolutePath).toBe(absolute);
        expect(expansion?.text).toContain("four");
        expect(expansion?.text).not.toContain("three");
    });
});

describe("at-mention injection cache", () => {
    test("skips unchanged context until compaction or tree navigation clears it", async () => {
        const dir = await fixture();
        const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
        registerAtMentionContext({
            on: (name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) =>
                handlers.set(name, handler),
            registerMarkdownTransformer: vi.fn(),
        } as unknown as Parameters<typeof registerAtMentionContext>[0]);
        const input = () =>
            handlers.get("message_end")?.(
                { message: { role: "user", content: "read @foo.ts" } },
                { cwd: dir, signal: undefined },
            );

        expect(JSON.stringify(await input())).toContain("inline-context");
        expect(await input()).toBeUndefined();
        await handlers.get("session_compact")?.({}, {});
        expect(JSON.stringify(await input())).toContain("inline-context");
        await handlers.get("session_tree")?.({}, {});
        expect(JSON.stringify(await input())).toContain("inline-context");
    });
});
