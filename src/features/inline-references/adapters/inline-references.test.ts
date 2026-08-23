import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, test, vi } from "vitest";
import registerInlineReferences, { parseInlineReferences } from "./index.ts";

describe("parseInlineReferences", () => {
    test("parses skill and prompt references", () => {
        expect(parseInlineReferences("use $skill:handoff then $prompt:review")).toEqual([
            { kind: "skill", name: "handoff", raw: "$skill:handoff" },
            { kind: "prompt", name: "review", raw: "$prompt:review" },
        ]);
    });

    test("requires token boundary and strips trailing punctuation", () => {
        expect(parseInlineReferences("cost is $5, use($skill:nope) and $skill:triage.")).toEqual([
            { kind: "skill", name: "triage", raw: "$skill:triage" },
        ]);
    });

    test("dedupes by kind and name", () => {
        expect(parseInlineReferences("$skill:triage $skill:triage $prompt:triage")).toEqual([
            { kind: "skill", name: "triage", raw: "$skill:triage" },
            { kind: "prompt", name: "triage", raw: "$prompt:triage" },
        ]);
    });

    test("ignores custom-message turns", async () => {
        type BeforeAgentStart = (
            event: {
                prompt?: string;
                messageType?: "user" | "custom";
                systemPrompt: string;
                systemPromptOptions: { skills?: [] };
            },
            ctx: { cwd: string },
        ) => Promise<unknown>;
        let beforeAgentStart: BeforeAgentStart | undefined;
        const pi = {
            on(name: string, handler: unknown) {
                if (name === "before_agent_start") beforeAgentStart = handler as BeforeAgentStart;
            },
            registerCommand: vi.fn(),
            registerMarkdownTransformer: vi.fn(),
        };
        registerInlineReferences(pi as unknown as Parameters<typeof registerInlineReferences>[0]);

        expect(beforeAgentStart).toBeTypeOf("function");
        await expect(
            beforeAgentStart?.(
                { messageType: "custom", systemPrompt: "base", systemPromptOptions: {} },
                { cwd: process.cwd() },
            ),
        ).resolves.toBeUndefined();
    });

    test("opens full skill instructions from /skill-info", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pidev-skill-info-"));
        const filePath = join(dir, "SKILL.md");
        writeFileSync(
            filePath,
            "---\nname: demo\ndescription: Demo skill\n---\n\n# Usage\n\n`demo <required>`\n",
        );

        let handler: ((args: string, ctx: unknown) => Promise<void>) | undefined;
        const pi = {
            registerCommand(name: string, definition: { handler: typeof handler }) {
                if (name === "skill-info") handler = definition.handler;
            },
            on: vi.fn(),
            registerMarkdownTransformer: vi.fn(),
        };
        registerInlineReferences(pi as unknown as Parameters<typeof registerInlineReferences>[0]);

        const editor = vi.fn(async () => undefined);
        try {
            await handler?.("demo", {
                mode: "tui",
                getSystemPromptOptions: () => ({
                    skills: [
                        {
                            name: "demo",
                            description: "Demo skill",
                            filePath,
                            baseDir: dir,
                        },
                    ],
                }),
                ui: { editor, notify: vi.fn(), select: vi.fn() },
            });
            expect(editor).toHaveBeenCalledWith(
                "Skill: demo (view only; Esc closes)",
                "Demo skill\n\n# Usage\n\n`demo <required>`",
            );
        } finally {
            rmSync(dir, { force: true, recursive: true });
        }
    });
});

describe("inline reference injection cache", () => {
    test("skips unchanged loaded references until session compaction", async () => {
        const dir = mkdtempSync(join(tmpdir(), "pidev-inline-dedupe-"));
        const skillPath = join(dir, "SKILL.md");
        writeFileSync(skillPath, "---\nname: demo\ndescription: Demo\n---\n\nBody\n");
        const handlers = new Map<string, (event: unknown, ctx: unknown) => Promise<unknown>>();
        const pi = {
            on(name: string, handler: (event: unknown, ctx: unknown) => Promise<unknown>) {
                if (
                    name === "before_agent_start" ||
                    name === "message_end" ||
                    name.startsWith("session_")
                ) {
                    handlers.set(name, handler);
                }
            },
            registerCommand: vi.fn(),
            registerMarkdownTransformer: vi.fn(),
            getCommands: () => [
                {
                    name: "skill:demo",
                    source: "skill",
                    sourceInfo: { path: skillPath, baseDir: dir },
                },
            ],
        };
        registerInlineReferences(pi as unknown as Parameters<typeof registerInlineReferences>[0]);
        const event = {
            message: { role: "user", content: "use $skill:demo" },
        };
        const ctx = { cwd: dir };
        try {
            const first = await handlers.get("message_end")?.(event, ctx);
            expect(JSON.stringify(first)).toContain("inline-context");
            expect(JSON.stringify(first)).toContain("Body");
            const second = await handlers.get("message_end")?.(event, ctx);
            expect(second).toBeUndefined();
            await handlers.get("session_compact")?.({}, {});
            const third = await handlers.get("message_end")?.(event, ctx);
            expect(JSON.stringify(third)).toContain("inline-context");
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});
