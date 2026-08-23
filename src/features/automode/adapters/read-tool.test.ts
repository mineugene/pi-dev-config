import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, test } from "vitest";

import { createReviewerRead } from "./read-tool.ts";

const cleanup: string[] = [];

async function makeWorkspace() {
    const root = await mkdtemp(join(tmpdir(), "pidev-reviewer-read-"));
    cleanup.push(root);
    return root;
}

function textResult(result: Awaited<ReturnType<ReturnType<typeof createReviewerRead>["execute"]>>) {
    return result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n");
}

afterEach(async () => {
    const { rm } = await import("node:fs/promises");
    await Promise.all(cleanup.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("createReviewerRead", () => {
    test("reads a text file inside the owning workspace", async () => {
        const root = await makeWorkspace();
        await writeFile(join(root, "notes.txt"), "line one\nline two\n", "utf8");
        const read = createReviewerRead(root, root, new AbortController().signal);

        const result = await read.execute("read-1", { path: "notes.txt" }, undefined);

        expect(textResult(result)).toContain("line one");
        expect(textResult(result)).toContain("line two");
    });

    test("rejects paths outside the workspace, including symlink escapes", async () => {
        const root = await makeWorkspace();
        const outside = await makeWorkspace();
        await writeFile(join(outside, "outside.txt"), "outside secret\n", "utf8");
        await symlink(join(outside, "outside.txt"), join(root, "link.txt"));
        const read = createReviewerRead(root, root, new AbortController().signal);

        await expect(
            read.execute("read-1", { path: join(outside, "outside.txt") }, undefined),
        ).rejects.toThrow(/outside the owning session workspace/);
        await expect(read.execute("read-2", { path: "../outside.txt" }, undefined)).rejects.toThrow(
            /outside the owning session workspace/,
        );
        await expect(read.execute("read-3", { path: "link.txt" }, undefined)).rejects.toThrow(
            /escapes the owning session workspace/,
        );
    });

    test("rejects credential files and private configuration directories", async () => {
        const root = await makeWorkspace();
        await mkdir(join(root, ".ssh"));
        await mkdir(join(root, ".pi"));
        await writeFile(join(root, ".env"), "API_KEY=secret\n", "utf8");
        await writeFile(join(root, ".ssh", "id_rsa"), "private key\n", "utf8");
        await writeFile(join(root, ".pi", "settings.json"), "{}\n", "utf8");
        const read = createReviewerRead(root, root, new AbortController().signal);

        for (const path of [".env", ".ssh/id_rsa", ".pi/settings.json"]) {
            await expect(read.execute(`read-${path}`, { path }, undefined)).rejects.toThrow(
                /credential\/private configuration is unavailable/,
            );
        }
    });

    test("rejects directories, oversized files, binary data, and invalid UTF-8", async () => {
        const root = await makeWorkspace();
        await mkdir(join(root, "folder"));
        await writeFile(join(root, "large.txt"), "x".repeat(256 * 1024 + 1), "utf8");
        await writeFile(join(root, "binary.txt"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
        await writeFile(join(root, "invalid.txt"), Buffer.from([0xff, 0xfe, 0xfd]));
        const read = createReviewerRead(root, root, new AbortController().signal);

        await expect(read.execute("read-dir", { path: "folder" }, undefined)).rejects.toThrow(
            /regular text files/,
        );
        await expect(read.execute("read-large", { path: "large.txt" }, undefined)).rejects.toThrow(
            /256 KiB input limit/,
        );
        await expect(read.execute("read-bin", { path: "binary.txt" }, undefined)).rejects.toThrow(
            /text, not binary\/image content/,
        );
        await expect(
            read.execute("read-utf8", { path: "invalid.txt" }, undefined),
        ).rejects.toThrow();
    });

    test("rejects an aborted request before and during reads", async () => {
        const root = await makeWorkspace();
        await writeFile(join(root, "notes.txt"), "text\n", "utf8");
        const controller = new AbortController();
        const read = createReviewerRead(root, root, controller.signal);
        controller.abort();

        await expect(
            read.execute("read-1", { path: "notes.txt" }, controller.signal),
        ).rejects.toThrow();
    });

    test("accepts only the advertised argument shape and positive integer ranges", () => {
        const root = "/workspace";
        const read = createReviewerRead(root, root, new AbortController().signal);
        const call = (args: Record<string, unknown>) =>
            read.validateArguments({ id: "call-1", name: "read", arguments: args } as ToolCall);

        expect(call({ path: "src/file.ts" })).toEqual({ path: "src/file.ts" });
        expect(call({ path: "src/file.ts", offset: 1, limit: 50 })).toEqual({
            path: "src/file.ts",
            offset: 1,
            limit: 50,
        });
        expect(() => call({ path: " " })).toThrow("Invalid reviewer read arguments");
        expect(() => call({ path: "src/file.ts", offset: 0 })).toThrow(
            "Invalid reviewer read arguments",
        );
        expect(() => call({ path: "src/file.ts", limit: 1.5 })).toThrow(
            "Invalid reviewer read arguments",
        );
        expect(() => call({ path: "src/file.ts", encoding: "base64" })).toThrow(
            "Invalid reviewer read arguments",
        );
    });
});
