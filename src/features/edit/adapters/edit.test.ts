import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { type ExtensionAPI, withFileMutationQueue } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test } from "vitest";

import registerEdit from "./edit.ts";

interface EditParams {
    path: string;
    old_string: string;
    new_string: string;
    replace_all?: boolean;
}

interface EditResult {
    content: Array<{ type: string; text: string }>;
    details?: { matchTier?: string; diff?: string };
}

interface CapturedTool {
    parameters: {
        properties: Record<string, unknown>;
        required?: string[];
    };
    promptGuidelines?: string[];
    execute(
        toolCallId: string,
        params: EditParams,
        signal: AbortSignal | undefined,
        onUpdate: unknown,
        ctx: { cwd: string },
    ): Promise<EditResult>;
}

const tempDirectories: string[] = [];

function captureTool(): CapturedTool {
    let registered: unknown;
    registerEdit({
        registerTool: (tool: unknown) => {
            registered = tool;
        },
    } as unknown as ExtensionAPI);
    return registered as CapturedTool;
}

async function tempFile(content: string): Promise<string> {
    const directory = await mkdtemp(join(tmpdir(), "pidev-edit-"));
    tempDirectories.push(directory);
    const path = join(directory, "target.txt");
    await writeFile(path, content);
    return path;
}

afterEach(async () => {
    await Promise.all(
        tempDirectories.splice(0).map((directory) => rm(directory, { recursive: true })),
    );
});

function execute(
    tool: CapturedTool,
    path: string,
    oldString: string,
    newString: string,
    replaceAll?: boolean,
    cwd = process.cwd(),
) {
    return tool.execute(
        crypto.randomUUID(),
        {
            path,
            old_string: oldString,
            new_string: newString,
            ...(replaceAll === undefined ? {} : { replace_all: replaceAll }),
        },
        undefined,
        undefined,
        { cwd },
    );
}

describe("edit tool override", () => {
    test("registers the single-replacement contract and performs an exact edit", async () => {
        const tool = captureTool();
        const path = await tempFile("alpha\nbeta\n");

        expect(Object.keys(tool.parameters.properties)).toEqual([
            "path",
            "old_string",
            "new_string",
            "replace_all",
        ]);
        expect(tool.parameters.required).toEqual(["path", "old_string", "new_string"]);
        expect(tool.parameters.properties).not.toHaveProperty("edits");

        const result = await execute(tool, path, "beta", "gamma");
        expect(await readFile(path, "utf8")).toBe("alpha\ngamma\n");
        expect(result.details?.matchTier).toBe("exact");
        expect(result.details?.diff).toContain("-2 beta");
    });

    test("rejects ambiguity by default and replaces all when requested", async () => {
        const tool = captureTool();
        const path = await tempFile("old old old\n");

        await expect(execute(tool, path, "old", "new")).rejects.toThrow("Found 3 matches");
        const result = await execute(tool, path, "old", "new", true);
        expect(await readFile(path, "utf8")).toBe("new new new\n");
        expect(result.content[0]?.text).toContain("replaced 3 occurrence(s)");
    });

    test("tolerates whitespace, Unicode punctuation, and indentation tiers", async () => {
        const tool = captureTool();
        const unicodePath = await tempFile("before  \nconst label = “old”;  \nafter\t\n");
        const unicode = await execute(
            tool,
            unicodePath,
            'const label = "old";',
            'const label = "new";',
        );
        expect(await readFile(unicodePath, "utf8")).toBe(
            'before  \nconst label = "new";  \nafter\t\n',
        );
        expect(unicode.details?.matchTier).toBe("whitespace-unicode");
        expect(unicode.content[0]?.text).toContain("Used whitespace-unicode matching");

        const indentPath = await tempFile("  first\n\tsecond\nkeep\n");
        const indent = await execute(tool, indentPath, "first\nsecond", "changed\nblock");
        expect(await readFile(indentPath, "utf8")).toBe("changed\nblock\nkeep\n");
        expect(indent.details?.matchTier).toBe("indentation");
    });

    test("supports CRLF, relative paths, and leading at-sign references", async () => {
        const tool = captureTool();
        const path = await tempFile("one\r\ntwo\r\n");
        const relativePath = relative(process.cwd(), path);

        await execute(tool, relativePath, "one\ntwo", "three\nfour");
        expect(await readFile(path, "utf8")).toBe("three\r\nfour\r\n");

        await execute(tool, `@${relativePath}`, "three", "five");
        expect(await readFile(path, "utf8")).toBe("five\r\nfour\r\n");
    });

    test("uses the session cwd captured before awaiting", async () => {
        const tool = captureTool();
        const path = await tempFile("old\n");
        const cwd = dirname(path);
        let active = true;
        const editing = tool.execute(
            "edit-cwd",
            { path: "@target.txt", old_string: "old", new_string: "new" },
            undefined,
            undefined,
            {
                get cwd() {
                    if (!active) throw new Error("stale execution context");
                    return cwd;
                },
            },
        );
        active = false;
        await editing;
        expect(await readFile(path, "utf8")).toBe("new\n");
    });

    test("rejects a stale plan when another queued mutation changes the file", async () => {
        const tool = captureTool();
        const path = await tempFile("foo  \n");
        let release = () => {};
        let locked = () => {};
        const acquired = new Promise<void>((resolve) => {
            locked = resolve;
        });
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        const holding = withFileMutationQueue(path, async () => {
            locked();
            await gate;
        });
        await acquired;

        const editing = expect(execute(tool, path, "foo", "bar")).rejects.toThrow(
            "the file changed",
        );
        await new Promise((resolve) => setTimeout(resolve, 20));
        await writeFile(path, "foo\t\n");
        release();
        await holding;

        await editing;
        expect(await readFile(path, "utf8")).toBe("foo\t\n");
    });

    test("guidance tells agents to read first and use replace_all intentionally", () => {
        const tool = captureTool();
        const guidance = tool.promptGuidelines?.join(" ") ?? "";
        expect(guidance).toContain("Read a target file before using edit");
        expect(guidance).toContain("Preserve exact whitespace and indentation");
        expect(guidance).toContain("replace_all only when every occurrence should change");
    });
});
