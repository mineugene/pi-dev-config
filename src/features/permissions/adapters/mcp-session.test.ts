/**
 * Real pi-mono session test: a codemode nested MCP call (`parentToolCallId`)
 * goes through the real extension pipeline loaded from `src/index.ts`.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import {
    createAgentSession,
    DefaultResourceLoader,
    SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.setConfig({ testTimeout: 30_000 });

const EXTENSION = resolve(fileURLToPath(new URL("../../../index.ts", import.meta.url)));

describe("MCP authorization in a real session", () => {
    let root: string | undefined;
    afterEach(() => {
        if (root) rmSync(root, { recursive: true, force: true });
        root = undefined;
        vi.unstubAllEnvs();
    });

    it("gates nested codemode MCP calls by classification", async () => {
        root = mkdtempSync(join(tmpdir(), "mcp-session-"));
        const agentDir = join(root, "agent");
        const projectDir = join(root, "project");
        mkdirSync(agentDir, { recursive: true });
        mkdirSync(projectDir, { recursive: true });
        writeFileSync(
            join(agentDir, "pidev.json"),
            JSON.stringify({
                permissions: {
                    mcp: { forgejo: { get_issue: "read", create_issue: "write" } },
                },
            }),
        );
        vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);

        const faux = fauxProvider({
            provider: "faux",
            models: [{ id: "faux-1", contextWindow: 200_000 }],
        });
        const loader = new DefaultResourceLoader({
            cwd: projectDir,
            agentDir,
            noSkills: true,
            noPromptTemplates: true,
            noThemes: true,
            noContextFiles: true,
            additionalExtensionPaths: [EXTENSION],
        });
        await loader.reload();
        const { session } = await createAgentSession({
            cwd: projectDir,
            agentDir,
            model: faux.getModel(),
            settingsManager: SettingsManager.inMemory(),
            resourceLoader: loader,
            tools: ["bash"],
        });
        try {
            const beforeToolCall = (
                session as unknown as {
                    _beforeToolCall(
                        context: { toolCall: { id: string; name: string }; args: unknown },
                        parentToolCallId?: string,
                    ): Promise<{ block?: boolean } | undefined>;
                }
            )._beforeToolCall.bind(session);
            const unclassified = await beforeToolCall(
                { toolCall: { id: "code-1", name: "mcp__forgejo__unknown" }, args: {} },
                "codemode-1",
            );
            expect(unclassified?.block).toBe(true);
            const write = await beforeToolCall(
                { toolCall: { id: "code-2", name: "mcp__forgejo__create_issue" }, args: {} },
                "codemode-2",
            );
            expect(write?.block).toBe(true);
        } finally {
            session.dispose();
        }
    });
});
