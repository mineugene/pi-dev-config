import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type {
    ExtensionAPI,
    ExtensionUIContext,
    SessionEntry,
    ToolCallEvent,
    ToolCallEventResult,
} from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import type { PiDevConfig } from "../../../shared/infra/config.ts";
import registerPermissions, {
    AUTOMODE_REVIEW_ENTRY,
    normalizePermissionOperation,
} from "./permissions.ts";
import { SHELL_AUTHORIZATION_ENTRY } from "./shell-authorization.ts";

const automode = vi.hoisted(() => ({
    controller: undefined as undefined | { review: (...args: unknown[]) => Promise<unknown> },
}));

vi.mock("../../automode/adapters/index.ts", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../../automode/adapters/index.ts")>()),
    getAutoModeController: () => automode.controller,
}));

describe("normalizePermissionOperation", () => {
    it.each([
        "ls -l /run/secrets/pam-u2f-mappings",
        "awk -F: '{print NF-1}' /run/secrets/pam-u2f-mappings 2>/dev/null | head -2",
        "cd ~/.config/nix && cat /run/secrets/pam-u2f-mappings",
    ])("marks Bash reads of /run/secrets as credential access: %s", async (command) => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "run-secret",
                toolName: "bash",
                input: { command },
            } as ToolCallEvent,
            "/repo",
        );
        expect(operation?.effects.has("credential")).toBe(true);
    });

    it("marks file tool access to /run/secrets as credential access", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "read-run-secret",
                toolName: "read",
                input: { path: "/run/secrets/pam-u2f-mappings" },
            } as ToolCallEvent,
            "/repo",
        );
        expect(operation?.effects).toEqual(new Set(["read", "external-path", "credential"]));
    });

    it("does not prompt for file reads inside the Nix store", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "read-nix-doc",
                toolName: "read",
                input: {
                    path: "/nix/store/dp2h5rmyq1kp116q8ikliwf902gc409z-pi-coding-agent-1.10.0/lib/node_modules/pi-monorepo/docs/usage.md",
                },
            } as ToolCallEvent,
            "/repo",
        );
        expect(operation?.effects).toEqual(new Set(["read"]));
    });

    it("does not mark ordinary paths that only share the name prefix", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "run-other",
                toolName: "bash",
                input: { command: "ls /run/secretsbackup" },
            } as ToolCallEvent,
            "/repo",
        );
        expect(operation?.effects.has("credential")).toBe(false);
    });

    it("normalizes a write inside the working directory", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "write-1",
                toolName: "write",
                input: { path: "src/file.ts", content: "export {};" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "write",
            effects: new Set(["write"]),
            resource: "/repo/src/file.ts",
        });
    });

    it("marks writes outside the working directory", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "write-2",
                toolName: "write",
                input: { path: "/tmp/file.ts", content: "export {};" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "write",
            effects: new Set(["write", "external-path"]),
            resource: "/tmp/file.ts",
        });
    });

    it("normalizes Bash effects through the existing parser", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "bash-1",
                toolName: "bash",
                input: { command: "git push origin main" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "bash",
            effects: new Set(["network", "write", "process"]),
            command: "git push origin main",
        });
    });

    it("expands tilde in Bash paths before checking external paths", async () => {
        const inside = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "bash-tilde-inside",
                toolName: "bash",
                input: { command: "cd ~/project && npm run check" },
            } as ToolCallEvent,
            `${homedir()}/project`,
        );
        const outside = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "bash-tilde-outside",
                toolName: "bash",
                input: { command: "cd ~/project && npm run check" },
            } as ToolCallEvent,
            "/tmp/other-project",
        );
        const root = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "bash-cd-root",
                toolName: "bash",
                input: { command: "cd / && npm run check" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(inside).toEqual({
            tool: "bash",
            effects: new Set(["read", "process"]),
            command: "cd ~/project && npm run check",
        });
        expect(outside?.effects.has("external-path")).toBe(true);
        expect(root?.effects.has("external-path")).toBe(true);
    });

    it("normalizes reads as read-only operations", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "read-1",
                toolName: "read",
                input: { path: "src/file.ts" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "read",
            effects: new Set(["read"]),
            resource: "/repo/src/file.ts",
        });
    });

    it("expands tilde paths in tool input so reads target the home directory", async () => {
        const event = {
            type: "tool_call",
            toolCallId: "read-tilde",
            toolName: "read",
            input: { path: "~/.config/nvim/lua/plugins/modules/telescope.lua" },
        } as ToolCallEvent;

        const operation = await normalizePermissionOperation(event, "/repo");

        expect(operation).toEqual({
            tool: "read",
            effects: new Set(["read", "external-path"]),
            resource: `${homedir()}/.config/nvim/lua/plugins/modules/telescope.lua`,
        });
        // The mutation must survive so the tool executes against the real path.
        expect(event.input).toEqual({
            path: `${homedir()}/.config/nvim/lua/plugins/modules/telescope.lua`,
        });
    });

    it("expands a bare tilde to the home directory", async () => {
        const event = {
            type: "tool_call",
            toolCallId: "ls-tilde",
            toolName: "ls",
            input: { path: "~" },
        } as ToolCallEvent;

        const operation = await normalizePermissionOperation(event, "/repo");

        expect(operation?.resource).toBe(homedir());
        expect(event.input).toEqual({ path: homedir() });
    });

    it("leaves user-tilde and ordinary relative paths untouched", async () => {
        const event = {
            type: "tool_call",
            toolCallId: "read-user-tilde",
            toolName: "read",
            input: { path: "~root/.ssh/config" },
        } as ToolCallEvent;

        const operation = await normalizePermissionOperation(event, "/repo");

        expect(event.input).toEqual({ path: "~root/.ssh/config" });
        expect(operation?.resource).toBe("/repo/~root/.ssh/config");
    });

    it("marks built-in secret paths as credential access", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "read-secret",
                toolName: "read",
                input: { path: ".env" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "read",
            effects: new Set(["read", "credential"]),
            resource: "/repo/.env",
        });
    });

    it("marks Bash secret-path access as credential access", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "bash-secret",
                toolName: "bash",
                input: { command: "npm test --userconfig=.npmrc" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "bash",
            effects: new Set(["read", "process", "credential"]),
            command: "npm test --userconfig=.npmrc",
        });
    });

    it("normalizes edits as writes", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "edit-1",
                toolName: "edit",
                input: { path: "src/file.ts", edits: [] },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "edit",
            effects: new Set(["write"]),
            resource: "/repo/src/file.ts",
        });
    });

    it("normalizes file searches as reads", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "grep-1",
                toolName: "grep",
                input: { pattern: "needle", path: "/etc" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "grep",
            effects: new Set(["read", "external-path"]),
            resource: "/etc",
        });
    });

    it("normalizes web research as network reads", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "web-1",
                toolName: "web_search",
                input: { query: "permission policies" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "web_search",
            effects: new Set(["read", "network"]),
        });
    });

    it("normalizes web_read with its canonical hostname resource", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "web-read-1",
                toolName: "web_read",
                input: { url: "https://Docs.GitHub.com/repo" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "web_read",
            effects: new Set(["read", "network"]),
            resource: "docs.github.com",
        });
    });

    it("marks malformed web_read URLs as unknown", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "web-read-2",
                toolName: "web_read",
                input: { url: "file:///etc/passwd" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "web_read",
            effects: new Set(["read", "network"]),
            unknown: true,
        });
    });

    it("fails conservatively for unsupported PowerShell syntax", async () => {
        const operation = await normalizePermissionOperation(
            {
                type: "tool_call",
                toolCallId: "powershell-1",
                toolName: "powershell",
                input: { command: "Get-ChildItem" },
            } as ToolCallEvent,
            "/repo",
        );

        expect(operation).toEqual({
            tool: "powershell",
            effects: new Set(["process"]),
            command: "Get-ChildItem",
            unknown: true,
        });
    });
});

type PermissionHarnessContext = {
    cwd: string;
    hasUI: boolean;
    isProjectTrusted: () => boolean;
    ui: Pick<ExtensionUIContext, "notify" | "select" | "setStatus">;
    sessionManager: {
        getBranch(): SessionEntry[];
        getEntries(): SessionEntry[];
        getSessionId(): string;
    };
};

type PermissionToolCallHandler = (
    event: ToolCallEvent,
    ctx: PermissionHarnessContext,
) => Promise<ToolCallEventResult | undefined> | ToolCallEventResult | undefined;
type SessionStartHandler = (
    event: { type: "session_start"; reason: "startup" },
    ctx: PermissionHarnessContext,
) => Promise<undefined> | undefined;
type SessionShutdownHandler = () => Promise<undefined> | undefined;
type ShortcutHandler = (ctx: PermissionHarnessContext) => Promise<undefined> | undefined;
type InputHandler = (event: {
    type: "input";
    text: string;
    source: "interactive" | "rpc" | "extension";
}) => void;
type AgentSettledHandler = () => void;
type ToolResultHandler = (event: unknown, ctx: PermissionHarnessContext) => void;

const COMMIT_GUIDELINES_PATH = fileURLToPath(
    new URL("../../../../skills/commit/SKILL.md", import.meta.url),
);
type BeforeAgentStartHandler = (
    event: { systemPrompt: string },
    ctx: PermissionHarnessContext,
) => Promise<{ systemPrompt: string } | undefined> | { systemPrompt: string } | undefined;

function approvalRequestId(raw: unknown): string {
    if (
        typeof raw !== "object" ||
        raw === null ||
        !("requestId" in raw) ||
        typeof raw.requestId !== "string"
    ) {
        throw new Error("Expected a permission approval request.");
    }
    return raw.requestId;
}

function subagentEntry(data: Record<string, unknown>): SessionEntry {
    return {
        type: "custom",
        id: "metadata",
        parentId: null,
        timestamp: "now",
        customType: "pi-pidev:subagent",
        data: { type: "Explore", title: "Explore", ...data },
    };
}

function bashEvent(toolCallId: string, command: string): ToolCallEvent {
    return { type: "tool_call", toolCallId, toolName: "bash", input: { command } } as ToolCallEvent;
}

interface HarnessTool {
    name: string;
    annotations?: {
        readOnlyHint?: boolean;
        destructiveHint?: boolean;
        idempotentHint?: boolean;
        openWorldHint?: boolean;
    };
}

function createPermissionsHarness(
    config: PiDevConfig = {},
    entries: SessionEntry[] = [],
    activeTools: string[] = ["bash", "read", "grep", "edit", "write"],
    tools: HarnessTool[] = [],
    projectTrusted = false,
) {
    let currentEntries = entries;
    const handlers = new Map<string, unknown>();
    const eventHandlers = new Map<string, (data: unknown) => void>();
    const emit = vi.fn((event: string, data: unknown): void => {
        eventHandlers.get(event)?.(data);
    });
    let shortcutHandler: ShortcutHandler | undefined;
    const pi = {
        appendEntry: vi.fn(),
        on: vi.fn((event: string, handler: unknown) => handlers.set(event, handler)),
        registerFlag: vi.fn(),
        registerShortcut: vi.fn((_key: string, options: { handler: ShortcutHandler }) => {
            shortcutHandler = options.handler;
        }),
        getFlag: vi.fn(() => false),
        getActiveTools: vi.fn(() => activeTools),
        getAllTools: vi.fn(() => tools),
        events: {
            emit,
            on: vi.fn((event: string, handler: (data: unknown) => void) => {
                eventHandlers.set(event, handler);
                return () => eventHandlers.delete(event);
            }),
        },
    };
    const select = vi.fn(async (_title: string, _choices: string[]) => "Deny");
    const setStatus = vi.fn();
    const ctx: PermissionHarnessContext = {
        cwd: "/repo",
        hasUI: false,
        isProjectTrusted: () => projectTrusted,
        ui: { notify: vi.fn(), select, setStatus },
        sessionManager: {
            getBranch: () => [],
            getEntries: () => currentEntries,
            getSessionId: () => "test-session",
        },
    };

    registerPermissions(pi as unknown as ExtensionAPI, { current: config });
    const sessionShutdown = () =>
        (handlers.get("session_shutdown") as SessionShutdownHandler | undefined)?.();
    onTestFinished(sessionShutdown);
    return {
        ctx,
        eventHandlers,
        pi,
        select,
        setEntries: (next: SessionEntry[]) => {
            currentEntries = next;
        },
        input: (text: string, source: "interactive" | "rpc" | "extension" = "interactive") =>
            (handlers.get("input") as InputHandler | undefined)?.({
                type: "input",
                text,
                source,
            }),
        agentSettled: () => (handlers.get("agent_settled") as AgentSettledHandler | undefined)?.(),
        toolResult: (path: string) =>
            (handlers.get("tool_result") as ToolResultHandler | undefined)?.(
                {
                    type: "tool_result",
                    toolCallId: "read-commit-guidelines",
                    toolName: "read",
                    input: { path },
                    content: [],
                    isError: false,
                },
                ctx,
            ),
        sessionShutdown,
        sessionBeforeTree: () =>
            (handlers.get("session_before_tree") as (() => void) | undefined)?.(),
        sessionStart: () => {
            void (handlers.get("session_start") as SessionStartHandler | undefined)?.(
                { type: "session_start", reason: "startup" },
                ctx,
            );
        },
        prompt: async (systemPrompt = "base") =>
            (
                await (handlers.get("before_agent_start") as BeforeAgentStartHandler | undefined)?.(
                    { systemPrompt },
                    ctx,
                )
            )?.systemPrompt,
        setStatus,
        appendEntry: pi.appendEntry,
        toggleBypass: () => shortcutHandler?.(ctx),
        toolCall: handlers.get("tool_call") as PermissionToolCallHandler,
    };
}

describe("permission adapter", () => {
    it("allows auto-mode work only inside its session temp directory", async () => {
        const { ctx, prompt, sessionStart, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        sessionStart();
        const guidance = await prompt();
        const sessionTempDirectory = guidance?.match(/Use `([^`]+)` for temporary files/u)?.[1];
        expect(dirname(sessionTempDirectory ?? "")).toBe(realpathSync(tmpdir()));
        expect(basename(sessionTempDirectory ?? "")).toMatch(/^pi-test-session-/u);
        expect(statSync(sessionTempDirectory ?? "").mode & 0o777).toBe(0o700);

        const tempFile = join(sessionTempDirectory ?? "", "notes.txt");
        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-temp",
                    toolName: "write",
                    input: { path: tempFile, content: "notes" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-temp",
                    toolName: "bash",
                    input: { command: `cat ${tempFile}` },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-other",
                    toolName: "write",
                    input: { path: "/tmp/not-session-owned.txt", content: "notes" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("does not trust paths that escape the session temp directory through a symlink", async () => {
        const externalDirectory = mkdtempSync(join(tmpdir(), "pidev-temp-escape-"));
        try {
            const { ctx, prompt, sessionStart, toolCall } = createPermissionsHarness({
                permissions: { mode: "auto" },
            });
            sessionStart();
            const guidance = await prompt();
            const sessionTempDirectory = guidance?.match(/Use `([^`]+)` for temporary files/u)?.[1];
            expect(sessionTempDirectory).toBeDefined();
            symlinkSync(externalDirectory, join(sessionTempDirectory ?? "", "escape"));

            await expect(
                toolCall(
                    {
                        type: "tool_call",
                        toolCallId: "write-escape",
                        toolName: "write",
                        input: {
                            path: join(sessionTempDirectory ?? "", "escape", "notes.txt"),
                            content: "notes",
                        },
                    } as ToolCallEvent,
                    ctx,
                ),
            ).resolves.toEqual({
                block: true,
                reason: "Permissions: approval is required, but the current run mode cannot prompt.",
            });
        } finally {
            rmSync(externalDirectory, { recursive: true, force: true });
        }
    });

    it("removes the session temp directory at shutdown", async () => {
        const { prompt, sessionShutdown, sessionStart } = createPermissionsHarness();
        sessionStart();
        const guidance = await prompt();
        const sessionTempDirectory = guidance?.match(/Use `([^`]+)` for temporary files/u)?.[1];
        expect(sessionTempDirectory).toBeDefined();
        expect(existsSync(sessionTempDirectory ?? "")).toBe(true);

        sessionShutdown();

        expect(existsSync(sessionTempDirectory ?? "")).toBe(false);
    });

    it("projects current mode into one prompt block after transitions", async () => {
        const { prompt, toggleBypass } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });

        const guarded = await prompt();
        expect(guarded).toContain("In guarded permission mode");
        expect(guarded).not.toContain("explicit `git add <paths>`");

        await toggleBypass();
        const auto = await prompt(guarded);
        expect(auto).toContain("In auto permission mode");
        expect(auto).toContain("explicit `git add <paths>`");
        expect(auto?.match(/<pi-dev-config-permissions>/gu)).toHaveLength(1);
    });

    it("projects active tools, configured restrictions, and child policy", async () => {
        const { prompt } = createPermissionsHarness(
            {
                permissions: { mode: "auto" },
                bashGate: { rules: [{ cmd: "git", subcommands: "add" }] },
            },
            [subagentEntry({ agentId: "child-1", bashGatePolicy: "deny" })],
            ["bash", "read"],
        );

        const guidance = await prompt();
        expect(guidance).toContain("This child cannot run state-changing");
        expect(guidance).toContain("Configured Bash restrictions still apply.");
        expect(guidance).not.toContain("explicit `git add <paths>`");
        expect(guidance).not.toContain("dedicated edit and write tools");
    });

    it.each([
        ["guarded", "\u{f0780} permissions: guarded"],
        ["auto", "\uf0e7 permissions: auto"],
        ["bypass", "\uee15 permissions: bypass"],
    ] as const)("projects configured %s mode into permission status", (mode, expected) => {
        const { sessionStart, setStatus } = createPermissionsHarness({ permissions: { mode } });

        sessionStart();

        expect(setStatus).toHaveBeenCalledWith("bash-gate-permissions", expected);
    });

    it("projects --yolo as the bypass status", () => {
        const { pi, sessionStart, setStatus } = createPermissionsHarness();
        pi.getFlag.mockReturnValue(true);

        sessionStart();

        expect(setStatus).toHaveBeenCalledWith("bash-gate-permissions", "\uee15 permissions: yolo");
    });

    it("cycles the session permission mode guarded, auto, yolo and resets on session start", async () => {
        const { ctx, sessionStart, setStatus, toggleBypass, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        const write = {
            type: "tool_call",
            toolCallId: "write",
            toolName: "write",
            input: { path: "src/file.ts", content: "export {};" },
        } as ToolCallEvent;

        await toggleBypass();
        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\uf0e7 permissions: auto",
        );
        await expect(toolCall({ ...write, toolCallId: "write-1" }, ctx)).resolves.toBeUndefined();

        await toggleBypass();
        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\uee15 permissions: yolo",
        );
        await expect(toolCall({ ...write, toolCallId: "write-2" }, ctx)).resolves.toBeUndefined();

        await toggleBypass();
        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\u{f0780} permissions: guarded",
        );

        sessionStart();
        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\u{f0780} permissions: guarded",
        );
        await expect(toolCall({ ...write, toolCallId: "write-3" }, ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("cycles from a configured auto mode to yolo first", async () => {
        const { setStatus, toggleBypass } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });

        await toggleBypass();

        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\uee15 permissions: yolo",
        );
    });

    it("cycles out of --yolo with the shortcut", async () => {
        const { ctx, pi, sessionStart, setStatus, toggleBypass, toolCall } =
            createPermissionsHarness({ permissions: { mode: "guarded" } });
        pi.getFlag.mockReturnValue(true);
        sessionStart();
        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\uee15 permissions: yolo",
        );

        await toggleBypass();

        expect(setStatus).toHaveBeenLastCalledWith(
            "bash-gate-permissions",
            "\u{f0780} permissions: guarded",
        );
        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-1",
                    toolName: "write",
                    input: { path: "src/file.ts", content: "export {};" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("allows routine project writes in auto mode without a prompt", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-1",
                    toolName: "write",
                    input: { path: "src/file.ts", content: "export {};" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();
    });

    it("allows staged-only Git restore in auto and gates it in guarded mode", async () => {
        const auto = createPermissionsHarness({ permissions: { mode: "auto" } });
        const guarded = createPermissionsHarness({ permissions: { mode: "guarded" } });
        const restore = {
            type: "tool_call",
            toolCallId: "bash-restore",
            toolName: "bash",
            input: { command: "git restore --staged ." },
        } as ToolCallEvent;

        await expect(auto.toolCall(restore, auto.ctx)).resolves.toBeUndefined();
        await expect(guarded.toolCall(restore, guarded.ctx)).resolves.toMatchObject({
            block: true,
        });
    });

    it("requires approval for Git restore forms that can change more than the index", async () => {
        const harness = createPermissionsHarness({ permissions: { mode: "auto" } });

        for (const command of [
            "git restore src/file.ts",
            "git restore --worktree src/file.ts",
            "git restore -SW src/file.ts",
            "git restore --staged --source=HEAD~1 src/file.ts",
        ]) {
            await expect(
                harness.toolCall(
                    {
                        type: "tool_call",
                        toolCallId: command,
                        toolName: "bash",
                        input: { command },
                    } as ToolCallEvent,
                    harness.ctx,
                ),
            ).resolves.toMatchObject({ block: true });
        }
    });

    it("requires approval for writes outside the working directory in auto mode", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-1",
                    toolName: "write",
                    input: { path: "/tmp/file.ts", content: "export {};" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("requires approval for reads outside the working directory in auto mode", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "read-1",
                    toolName: "read",
                    input: { path: "/home/user/notes/a.txt" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("allows read-only Bash redirecting to /dev/null in auto mode", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: {
                        command:
                            'ls docs/agents/; wc -l docs/agents/permissions.md 2>/dev/null; grep -rn "allow" docs/agents/permissions.md 2>/dev/null | head',
                    },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
    });

    it("grants the file directory for the session after approving an external read", async () => {
        const externalRoot = mkdtempSync(join(tmpdir(), "test-read-file-"));
        const notes = join(externalRoot, "notes");
        mkdirSync(notes);
        writeFileSync(join(notes, "a.txt"), "");
        try {
            const { ctx, select, toolCall } = createPermissionsHarness({
                permissions: { mode: "auto" },
            });
            ctx.hasUI = true;
            select.mockResolvedValue(`Allow ${notes} for this session`);
            const read = (toolCallId: string, path: string) =>
                ({
                    type: "tool_call",
                    toolCallId,
                    toolName: "read",
                    input: { path },
                }) as ToolCallEvent;

            await expect(
                toolCall(read("read-1", join(notes, "a.txt")), ctx),
            ).resolves.toBeUndefined();
            expect(select).toHaveBeenCalledWith(
                expect.stringContaining(`Session approval covers files under ${notes}.`),
                ["Allow", `Allow ${notes} for this session`, "Deny"],
                expect.any(Object),
            );

            select.mockClear();
            await expect(
                toolCall(read("read-2", join(notes, "b.txt")), ctx),
            ).resolves.toBeUndefined();
            await expect(
                toolCall(read("read-3", join(notes, "lib", "c.txt")), ctx),
            ).resolves.toBeUndefined();
            expect(select).not.toHaveBeenCalled();

            select.mockResolvedValue("Deny");
            await expect(
                toolCall(read("read-4", join(externalRoot, "other.txt")), ctx),
            ).resolves.toEqual({
                block: true,
                reason: "Permissions: operation was denied by the user.",
            });
            await expect(
                toolCall(
                    {
                        type: "tool_call",
                        toolCallId: "write-1",
                        toolName: "write",
                        input: { path: join(notes, "d.txt"), content: "export {};" },
                    } as ToolCallEvent,
                    ctx,
                ),
            ).resolves.toEqual({
                block: true,
                reason: "Permissions: operation was denied by the user.",
            });
        } finally {
            rmSync(externalRoot, { recursive: true, force: true });
        }
    });

    it("grants an external directory itself when approving grep of a directory", async () => {
        const externalDir = mkdtempSync(join(tmpdir(), "test-grep-dir-"));
        try {
            const { ctx, select, toolCall } = createPermissionsHarness({
                permissions: { mode: "auto" },
            });
            ctx.hasUI = true;
            select.mockResolvedValue(`Allow ${externalDir} for this session`);

            await expect(
                toolCall(
                    {
                        type: "tool_call",
                        toolCallId: "grep-1",
                        toolName: "grep",
                        input: { pattern: "needle", path: externalDir },
                    } as ToolCallEvent,
                    ctx,
                ),
            ).resolves.toBeUndefined();

            expect(select).toHaveBeenCalledWith(
                expect.anything(),
                ["Allow", `Allow ${externalDir} for this session`, "Deny"],
                expect.any(Object),
            );

            select.mockClear();
            await expect(
                toolCall(
                    {
                        type: "tool_call",
                        toolCallId: "grep-2",
                        toolName: "grep",
                        input: { pattern: "needle2", path: externalDir },
                    } as ToolCallEvent,
                    ctx,
                ),
            ).resolves.toBeUndefined();
            expect(select).not.toHaveBeenCalled();
        } finally {
            rmSync(externalDir, { recursive: true, force: true });
        }
    });

    it("allows configured web domains and scopes session grants to the exact hostname", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto", allowedDomains: ["*.github.com"] },
        });
        ctx.hasUI = true;
        select
            .mockResolvedValueOnce("Allow docs.nixos.org for this session")
            .mockResolvedValueOnce("Allow search.nixos.org for this session");
        const read = (toolCallId: string, url: string) =>
            ({
                type: "tool_call",
                toolCallId,
                toolName: "web_read",
                input: { url },
            }) as ToolCallEvent;

        await expect(
            toolCall(read("web-1", "https://docs.github.com/repo"), ctx),
        ).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();

        await expect(
            toolCall(read("web-2", "https://docs.nixos.org/manual"), ctx),
        ).resolves.toBeUndefined();
        expect(select).toHaveBeenCalledWith(
            expect.anything(),
            ["Allow", "Allow docs.nixos.org for this session", "Deny"],
            expect.any(Object),
        );

        select.mockClear();
        await expect(
            toolCall(read("web-3", "https://docs.nixos.org/manual"), ctx),
        ).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();

        await expect(
            toolCall(read("web-4", "https://search.nixos.org/packages"), ctx),
        ).resolves.toBeUndefined();
        expect(select).toHaveBeenCalledTimes(1);
    });

    it("applies one allow-once decision to identical sibling web_read calls", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select.mockResolvedValueOnce("Allow").mockResolvedValueOnce("Deny");
        ctx.sessionManager.getBranch = () =>
            [
                {
                    type: "message",
                    id: "assistant-1",
                    parentId: null,
                    timestamp: "now",
                    message: {
                        role: "assistant",
                        content: [
                            {
                                type: "toolCall",
                                id: "web-1",
                                name: "web_read",
                                arguments: { url: "https://forgejo.org/docs/a" },
                            },
                            {
                                type: "toolCall",
                                id: "web-2",
                                name: "web_read",
                                arguments: { url: "https://forgejo.org/docs/b" },
                            },
                            {
                                type: "toolCall",
                                id: "web-3",
                                name: "web_read",
                                arguments: { url: "https://docs.nixos.org/manual" },
                            },
                        ],
                    },
                },
            ] as unknown as SessionEntry[];
        const read = (toolCallId: string, url: string) =>
            ({
                type: "tool_call",
                toolCallId,
                toolName: "web_read",
                input: { url },
            }) as ToolCallEvent;

        await expect(
            toolCall(read("web-1", "https://forgejo.org/docs/a"), ctx),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(read("web-2", "https://forgejo.org/docs/b"), ctx),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(read("web-3", "https://docs.nixos.org/manual"), ctx),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        expect(select).toHaveBeenCalledTimes(2);
    });

    it("keeps an unavailable external read grant scoped to its exact resource", async () => {
        const externalRoot = mkdtempSync(join(tmpdir(), "test-grep-unavailable-"));
        try {
            const unavailable = join(externalRoot, "missing");
            const sibling = join(externalRoot, "sibling");
            const { ctx, select, toolCall } = createPermissionsHarness({
                permissions: { mode: "auto" },
            });
            ctx.hasUI = true;
            select.mockResolvedValue(`Allow ${unavailable} for this session`);
            const grep = (toolCallId: string, path: string) =>
                ({
                    type: "tool_call",
                    toolCallId,
                    toolName: "grep",
                    input: { pattern: "needle", path },
                }) as ToolCallEvent;

            await expect(toolCall(grep("grep-1", unavailable), ctx)).resolves.toBeUndefined();
            expect(select).toHaveBeenCalledWith(
                expect.anything(),
                ["Allow", `Allow ${unavailable} for this session`, "Deny"],
                expect.any(Object),
            );

            select.mockClear();
            await expect(toolCall(grep("grep-2", unavailable), ctx)).resolves.toBeUndefined();
            expect(select).not.toHaveBeenCalled();

            select.mockResolvedValue("Deny");
            await expect(toolCall(grep("grep-3", sibling), ctx)).resolves.toEqual({
                block: true,
                reason: "Permissions: operation was denied by the user.",
            });
        } finally {
            rmSync(externalRoot, { recursive: true, force: true });
        }
    });

    it("denies unknown Bash in headless auto mode", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "acme deploy" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("allows a command matched by a configured positive Bash rule", async () => {
        const { ctx, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
            bashGate: {
                allowRules: [
                    { cmd: "nix-store", args: ["--query"] },
                    { cmd: "nix", subcommands: ["show-derivation"] },
                ],
            },
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: {
                        command:
                            "nix-store --query --references /nix/store/example | head -30; " +
                            "nix show-derivation /nix/store/example.drv 2>/dev/null | rg source | head",
                    },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
    });

    it("denies an approval-required operation in headless mode", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "guarded" } });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-1",
                    toolName: "write",
                    input: { path: "src/file.ts", content: "export {};" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("treats reads under the Pi agent directory as trusted harness configuration", async () => {
        const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
        process.env.PI_CODING_AGENT_DIR = "/home/user/.pi/agent";
        try {
            const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } });

            await expect(
                toolCall(
                    {
                        type: "tool_call",
                        toolCallId: "read-1",
                        toolName: "read",
                        input: { path: "/home/user/.pi/agent/pidev.json" },
                    } as ToolCallEvent,
                    ctx,
                ),
            ).resolves.toBeUndefined();
        } finally {
            if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
            else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        }
    });

    it("allows once after interactive approval", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Allow");

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-1",
                    toolName: "write",
                    input: { path: "src/file.ts", content: "export {};" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();

        expect(select).toHaveBeenCalledWith(
            expect.stringContaining("Session approval covers only /repo/src/file.ts."),
            ["Allow", "Allow /repo/src/file.ts for this session", "Deny"],
            expect.any(Object),
        );
    });

    it("allows the same unknown Bash family for the session", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select
            .mockResolvedValueOnce("Allow similar commands this session")
            .mockResolvedValueOnce("Deny");
        const bash = (toolCallId: string, command: string) =>
            ({
                type: "tool_call",
                toolCallId,
                toolName: "bash",
                input: { command },
            }) as ToolCallEvent;

        await expect(toolCall(bash("bash-1", "acme inspect one"), ctx)).resolves.toBeUndefined();
        await expect(toolCall(bash("bash-2", "acme inspect two"), ctx)).resolves.toBeUndefined();
        await expect(toolCall(bash("bash-3", "acme deploy production"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });

        expect(select).toHaveBeenCalledTimes(2);
        expect(select).toHaveBeenNthCalledWith(
            1,
            expect.stringContaining("- acme inspect …"),
            ["Allow", "Allow similar commands this session", "Deny"],
            expect.any(Object),
        );
    });

    it("keeps an unknown family grant across flags and operand variations", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select.mockResolvedValueOnce("Allow similar commands this session");
        const bash = (toolCallId: string, command: string) =>
            ({
                type: "tool_call",
                toolCallId,
                toolName: "bash",
                input: { command },
            }) as ToolCallEvent;

        await expect(
            toolCall(bash("sed-1", "sed -i 's/foo/bar/' src/file.ts"), ctx),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(bash("sed-2", "sed -n '1,20p' src/other.ts"), ctx),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(bash("sed-3", "sed 's/a/b/' src/third.ts"), ctx),
        ).resolves.toBeUndefined();
        expect(select).toHaveBeenCalledTimes(1);
        expect(select).toHaveBeenCalledWith(
            expect.stringContaining("- sed …"),
            ["Allow", "Allow similar commands this session", "Deny"],
            expect.any(Object),
        );
    });

    it("grants every unknown family in a compound Bash command independently", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select
            .mockResolvedValueOnce("Allow similar commands this session")
            .mockResolvedValueOnce("Deny");
        const bash = (toolCallId: string, command: string) =>
            ({
                type: "tool_call",
                toolCallId,
                toolName: "bash",
                input: { command },
            }) as ToolCallEvent;

        await toolCall(bash("bash-1", "acme inspect one | gizmo show two"), ctx);
        await expect(toolCall(bash("bash-2", "acme inspect three"), ctx)).resolves.toBeUndefined();
        await expect(toolCall(bash("bash-3", "gizmo show four"), ctx)).resolves.toBeUndefined();
        await expect(
            toolCall(bash("bash-4", "acme inspect five && other read six"), ctx),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });

        expect(select).toHaveBeenCalledTimes(2);
        expect(select).toHaveBeenNthCalledWith(
            1,
            expect.stringContaining("- acme inspect …\n- gizmo show …"),
            expect.any(Array),
            expect.any(Object),
        );
    });

    it("emits legacy Bash wait events while interactive approval is open", async () => {
        const { ctx, pi, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Allow");

        await toolCall(
            {
                type: "tool_call",
                toolCallId: "bash-1",
                toolName: "bash",
                input: { command: "rm file" },
            } as ToolCallEvent,
            ctx,
        );

        expect(pi.events.emit).toHaveBeenCalledWith(
            "pidev:bash_gate",
            expect.objectContaining({ cwd: "/repo", command: "rm file", requiresHuman: true }),
        );
        expect(pi.events.emit).toHaveBeenCalledWith(
            "pidev:bash_gate_resolved",
            expect.objectContaining({ cwd: "/repo", command: "rm file", requiresHuman: true }),
        );
    });

    it("keeps a session grant scoped to its approved resource", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select
            .mockResolvedValueOnce("Allow /repo/src/one.ts for this session")
            .mockResolvedValueOnce("Deny");

        const first = {
            type: "tool_call",
            toolCallId: "write-1",
            toolName: "write",
            input: { path: "src/one.ts", content: "export {};" },
        } as ToolCallEvent;
        const second = { ...first, toolCallId: "write-2" };
        const other = {
            ...first,
            toolCallId: "write-3",
            input: { path: "src/two.ts", content: "export {};" },
        } as ToolCallEvent;

        await expect(toolCall(first, ctx)).resolves.toBeUndefined();
        await expect(toolCall(second, ctx)).resolves.toBeUndefined();
        await expect(toolCall(other, ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        expect(select).toHaveBeenCalledTimes(2);
    });

    it("does not share main-agent grants with prompt-policy subagents", async () => {
        const { ctx, eventHandlers, pi, select, setEntries, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select.mockResolvedValueOnce("Allow for this session");
        const command = {
            type: "tool_call",
            toolCallId: "bash-main",
            toolName: "bash",
            input: { command: "rm file" },
        } as ToolCallEvent;

        await expect(toolCall(command, ctx)).resolves.toBeUndefined();

        setEntries([subagentEntry({ agentId: "agent-1", bashGatePolicy: "prompt" })]);
        eventHandlers.set("subagents:bash_gate:approval", (raw) => {
            const requestId = approvalRequestId(raw);
            eventHandlers.get(`subagents:bash_gate:approval:ack:${requestId}`)?.({});
            eventHandlers.get(`subagents:bash_gate:approval:reply:${requestId}`)?.({
                decision: "deny",
            });
        });

        await expect(toolCall({ ...command, toolCallId: "bash-child" }, ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: Bash was denied by parent approval.",
        });
        expect(pi.events.emit).toHaveBeenCalledWith(
            "subagents:bash_gate:approval",
            expect.objectContaining({ agentId: "agent-1" }),
        );
    });

    it("clears session grants at session start", async () => {
        const { ctx, select, sessionStart, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select
            .mockResolvedValueOnce("Allow /repo/src/file.ts for this session")
            .mockResolvedValueOnce("Deny");
        const write = {
            type: "tool_call",
            toolCallId: "write-1",
            toolName: "write",
            input: { path: "src/file.ts", content: "export {};" },
        } as ToolCallEvent;

        await toolCall(write, ctx);
        await toolCall({ ...write, toolCallId: "write-2" }, ctx);
        sessionStart();
        await expect(toolCall({ ...write, toolCallId: "write-3" }, ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        expect(select).toHaveBeenCalledTimes(2);
    });

    it("clears similar Bash family grants at session start", async () => {
        const { ctx, select, sessionStart, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select
            .mockResolvedValueOnce("Allow similar commands this session")
            .mockResolvedValueOnce("Deny");
        const command = (toolCallId: string, target: string) =>
            ({
                type: "tool_call",
                toolCallId,
                toolName: "bash",
                input: { command: `acme inspect ${target}` },
            }) as ToolCallEvent;

        await toolCall(command("bash-1", "one"), ctx);
        await toolCall(command("bash-2", "two"), ctx);
        sessionStart();
        await expect(toolCall(command("bash-3", "three"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        expect(select).toHaveBeenCalledTimes(2);
    });

    it("allows the commit workflow for a run an interactive /commit started", async () => {
        const { ctx, input, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/commit");

        await expect(
            toolCall(bashEvent("b1", "git switch -c feat/x"), ctx),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(bashEvent("b2", "git add src/file.ts"), ctx),
        ).resolves.toBeUndefined();
        await expect(
            toolCall(bashEvent("b3", 'git commit -m "feat: x"'), ctx),
        ).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();
    });

    it("allows the commit skill's staging and inspection script without prompting", async () => {
        const { ctx, input, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/commit");

        const script = [
            "cd /tmp/project",
            "set -e",
            "git restore --staged :/",
            "git add -- src/file.ts",
            "git diff --cached --name-only",
            "git commit -m 'feat: x'",
            "git add -- src/other.ts",
            "git diff --cached --name-only",
            "git commit -m 'fix: y'",
        ].join("\n");
        await expect(toolCall(bashEvent("b1", script), ctx)).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();
    });

    it("clears the commit workflow grant when the run settles", async () => {
        const { agentSettled, ctx, input, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/commit");

        await expect(
            toolCall(bashEvent("b1", "git switch -c feat/x"), ctx),
        ).resolves.toBeUndefined();

        agentSettled();
        await expect(toolCall(bashEvent("b2", "git switch -c feat/y"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
    });

    it("ignores /commit input that is not an interactive submission", async () => {
        const { ctx, input, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/commit", "rpc");

        await expect(toolCall(bashEvent("b1", "git switch -c feat/x"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
    });

    it("ignores unrelated interactive input", async () => {
        const { ctx, input, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("fix the failing test");
        input("/commit-not-really");

        await expect(toolCall(bashEvent("b1", "git switch -c feat/x"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
    });

    it("keeps protected and compound Bash out of the commit workflow", async () => {
        const { ctx, input, select, toolCall, toolResult } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/commit");
        toolResult(COMMIT_GUIDELINES_PATH);

        await expect(toolCall(bashEvent("b1", "git commit --amend"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
        await expect(
            toolCall(bashEvent("b2", "git add src/file.ts && rm -rf build"), ctx),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: operation was denied by the user.",
        });
    });

    it("does not carry the commit workflow grant into a subagent context", async () => {
        const { ctx, input, select, setEntries, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/commit");

        setEntries([subagentEntry({ agentId: "agent-1" })]);
        await expect(toolCall(bashEvent("b1", "git switch -c feat/x"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: state-changing or ambiguous Bash is not allowed for this subagent.",
        });
    });

    it("blocks a model-initiated commit until the guidelines are loaded", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } });

        await expect(toolCall(bashEvent("c1", 'git commit -m "feat: x"'), ctx)).resolves.toEqual({
            block: true,
            reason: `Permissions: read the commit guidelines at ${COMMIT_GUIDELINES_PATH} before creating a commit, then retry.`,
        });
    });

    it("asks the user before committing once the guidelines are loaded", async () => {
        const { ctx, select, toolCall, toolResult } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Allow");
        toolResult(COMMIT_GUIDELINES_PATH);

        await expect(
            toolCall(bashEvent("c1", 'git commit -m "feat: x"'), ctx),
        ).resolves.toBeUndefined();
        expect(select).toHaveBeenCalledTimes(1);
        // A commit is approved per commit; never offered as a session grant.
        expect(select.mock.calls[0]?.[1]).toEqual(["Allow", "Deny"]);
    });

    it.each(["/skill:commit", "/skill:quick-commit", "$skill:commit", "$skill:quick-commit"])(
        "exempts a user-invoked commit skill: %s",
        async (command) => {
            const { ctx, input, select, toolCall } = createPermissionsHarness({
                permissions: { mode: "auto" },
            });
            ctx.hasUI = true;
            select.mockResolvedValue("Deny");
            input(command);

            await expect(
                toolCall(bashEvent("c1", 'git commit -m "feat: x"'), ctx),
            ).resolves.toBeUndefined();
            expect(select).not.toHaveBeenCalled();
        },
    );

    it.each(["/skill:to-pr", "$skill:to-pr"])(
        "pre-approves the documented to-pr push and provider workflow: %s",
        async (command) => {
            const { ctx, input, select, toolCall } = createPermissionsHarness({
                permissions: { mode: "auto" },
            });
            ctx.hasUI = true;
            select.mockResolvedValue("Deny");
            input(command);

            await expect(
                toolCall(
                    bashEvent("pr-github", "git push -u origin feat/x && gh pr create --fill"),
                    ctx,
                ),
            ).resolves.toBeUndefined();
            await expect(
                toolCall(
                    bashEvent(
                        "pr-azure",
                        "az repos pr create --detect true --source-branch feat/x",
                    ),
                    ctx,
                ),
            ).resolves.toBeUndefined();
            await expect(
                toolCall(bashEvent("pr-azure-show", "az repos pr show --id 12 --output tsv"), ctx),
            ).resolves.toBeUndefined();
            await expect(
                toolCall(bashEvent("pr-tea-help", "tea pull create --help"), ctx),
            ).resolves.toBeUndefined();
            expect(select).not.toHaveBeenCalled();
        },
    );

    it("keeps the to-pr workflow across turns and inline skill context", async () => {
        const viaUserMessage = createPermissionsHarness({ permissions: { mode: "auto" } }, [
            {
                type: "message",
                id: "to-pr",
                parentId: null,
                timestamp: "now",
                message: { role: "user", content: "<!-- pidev:to-pr-skill -->" },
            } as unknown as SessionEntry,
        ]);
        viaUserMessage.ctx.hasUI = true;
        viaUserMessage.select.mockResolvedValue("Deny");
        await expect(
            viaUserMessage.toolCall(bashEvent("p1", "gh pr create --fill"), viaUserMessage.ctx),
        ).resolves.toBeUndefined();

        const viaCustomMessage = createPermissionsHarness({ permissions: { mode: "auto" } }, [
            {
                type: "custom_message",
                id: "skill",
                parentId: null,
                timestamp: "now",
                customType: "inline-reference-context",
                content: '<skill name="to-pr">pidev:to-pr-skill</skill>',
                display: false,
                details: "$skill:to-pr",
            } as unknown as SessionEntry,
        ]);
        viaCustomMessage.ctx.hasUI = true;
        viaCustomMessage.select.mockResolvedValue("Deny");
        await expect(
            viaCustomMessage.toolCall(
                bashEvent("p2", "tea pull create --title x"),
                viaCustomMessage.ctx,
            ),
        ).resolves.toBeUndefined();
    });

    it("keeps non-workflow provider CLI usage and destructive pushes gated under to-pr", async () => {
        const { ctx, input, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/skill:to-pr");

        for (const [id, command] of [
            ["delete-repo", "gh repo delete org/repo"],
            ["force-push", "git push --force origin feat/x"],
            ["compound", "git push -u origin feat/x && gh pr create --fill && rm -rf build"],
        ] as const) {
            await expect(toolCall(bashEvent(id, command), ctx)).resolves.toEqual({
                block: true,
                reason: "Permissions: operation was denied by the user.",
            });
        }
        expect(select).toHaveBeenCalledTimes(3);
    });

    it("does not carry the to-pr workflow into a subagent context", async () => {
        const { ctx, input, select, setEntries, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        ctx.hasUI = true;
        select.mockResolvedValue("Deny");
        input("/skill:to-pr");

        setEntries([subagentEntry({ agentId: "agent-1" })]);
        await expect(toolCall(bashEvent("p1", "gh pr create --fill"), ctx)).resolves.toEqual({
            block: true,
            reason: "Permissions: state-changing or ambiguous Bash is not allowed for this subagent.",
        });
    });

    it("leaves commits alone in bypass mode", async () => {
        const { ctx, select, toolCall } = createPermissionsHarness({
            permissions: { mode: "bypass" },
        });
        ctx.hasUI = true;

        await expect(
            toolCall(bashEvent("c1", 'git commit -m "feat: x"'), ctx),
        ).resolves.toBeUndefined();
        expect(select).not.toHaveBeenCalled();
    });

    it("maps --yolo to bypass without changing configured policy", async () => {
        const { ctx, pi, sessionStart, toolCall } = createPermissionsHarness({
            permissions: { mode: "guarded" },
        });
        pi.getFlag.mockReturnValue(true);
        sessionStart();

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "write-1",
                    toolName: "write",
                    input: { path: "src/file.ts", content: "export {};" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
        expect(pi.registerFlag).toHaveBeenCalledWith(
            "yolo",
            expect.objectContaining({ type: "boolean" }),
        );
    });

    it("allows unknown Bash in --yolo mode without prompting", async () => {
        const { ctx, pi, sessionStart, toolCall } = createPermissionsHarness();
        pi.getFlag.mockReturnValue(true);
        sessionStart();

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "acme deploy" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
    });

    it("keeps Bash secret-path access denied in bypass when the supplemental guard is off", async () => {
        const { ctx, toolCall } = createPermissionsHarness({
            permissions: { mode: "bypass" },
            secretGuard: { mode: "off" },
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-secret",
                    toolName: "bash",
                    input: { command: "npm test --userconfig=.npmrc" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: operation is denied by policy.",
        });
    });

    it("allows ambiguous Bash in --yolo mode without prompting", async () => {
        const { ctx, pi, sessionStart, toolCall } = createPermissionsHarness();
        pi.getFlag.mockReturnValue(true);
        sessionStart();

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-ambiguous",
                    toolName: "bash",
                    input: { command: "bash -c 'printf ok'" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
    });

    it("keeps credential access denied in bypass even when the supplemental guard is off", async () => {
        const { ctx, toolCall } = createPermissionsHarness({
            permissions: { mode: "bypass" },
            secretGuard: { mode: "off" },
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "read-secret",
                    toolName: "read",
                    input: { path: ".env" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: operation is denied by policy.",
        });
    });

    it("keeps catastrophic Bash operations denied in bypass mode", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "bypass" } });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "rm -rf /" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: Bash operation is denied by safety policy.",
        });
    });

    it("keeps configured Bash restrictions above auto policy", async () => {
        const { ctx, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
            bashGate: { rules: [{ cmd: "pytest", reason: "Runs a protected project check." }] },
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "pytest" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("keeps configured Bash restrictions above positive rules", async () => {
        const { ctx, toolCall } = createPermissionsHarness({
            permissions: { mode: "auto" },
            bashGate: {
                allowRules: [{ cmd: "acme", subcommands: ["deploy"] }],
                rules: [{ cmd: "acme", subcommands: ["deploy"] }],
            },
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "acme deploy" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });
    });

    it("preserves deny-policy subagent isolation for approval-required Bash", async () => {
        const { ctx, toolCall } = createPermissionsHarness({ permissions: { mode: "auto" } }, [
            subagentEntry({ agentId: "agent-1", bashGatePolicy: "deny" }),
        ]);

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "rm file" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: state-changing or ambiguous Bash is not allowed for this subagent.",
        });
    });

    it("does not let --yolo weaken deny-policy subagent isolation", async () => {
        const { ctx, pi, toolCall } = createPermissionsHarness(
            { permissions: { mode: "guarded" } },
            [subagentEntry({ agentId: "agent-1", bashGatePolicy: "deny" })],
        );
        pi.getFlag.mockReturnValue(true);

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "rm file" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: state-changing or ambiguous Bash is not allowed for this subagent.",
        });
    });

    it("brokers approval-required Bash for prompt-policy subagents", async () => {
        const { ctx, eventHandlers, pi, toolCall } = createPermissionsHarness(
            { permissions: { mode: "auto" } },
            [
                subagentEntry({
                    agentId: "agent-1",
                    title: "General",
                    bashGatePolicy: "prompt",
                }),
            ],
        );
        eventHandlers.set("subagents:bash_gate:approval", (raw) => {
            const requestId = approvalRequestId(raw);
            eventHandlers.get(`subagents:bash_gate:approval:ack:${requestId}`)?.({});
            eventHandlers.get(`subagents:bash_gate:approval:reply:${requestId}`)?.({
                decision: "allow",
            });
        });

        await expect(
            toolCall(
                {
                    type: "tool_call",
                    toolCallId: "bash-1",
                    toolName: "bash",
                    input: { command: "rm file" },
                } as ToolCallEvent,
                ctx,
            ),
        ).resolves.toBeUndefined();
        expect(pi.events.emit).toHaveBeenCalledWith(
            "subagents:bash_gate:approval",
            expect.objectContaining({ agentId: "agent-1", title: "General", command: "rm file" }),
        );
    });
});

describe("automode review audit", () => {
    afterEach(() => {
        automode.controller = undefined;
    });

    const reviewedRm = {
        reviewer: "openrouter/judge",
        risk_level: "medium",
        user_authorization: "low",
        rationale: "deletes a file the user did not name",
    };

    it("records a reviewer denial and the human choice", async () => {
        automode.controller = {
            review: vi.fn(async () => ({ ...reviewedRm, outcome: "deny" })),
        };
        const harness = createPermissionsHarness({ permissions: { mode: "auto" } });
        harness.ctx.hasUI = true;
        harness.select.mockResolvedValue("Allow");

        await expect(harness.toolCall(bashEvent("rm-1", "rm file"), harness.ctx)).resolves.toBe(
            undefined,
        );
        expect(harness.appendEntry).toHaveBeenCalledWith(AUTOMODE_REVIEW_ENTRY, {
            toolCallId: "rm-1",
            command: "rm file",
            ...reviewedRm,
            outcome: "deny",
            resolution: "allow-once",
        });
    });

    it("records a reviewer denial that blocks without a UI", async () => {
        automode.controller = {
            review: vi.fn(async () => ({ ...reviewedRm, outcome: "deny" })),
        };
        const harness = createPermissionsHarness({ permissions: { mode: "auto" } });

        await expect(
            harness.toolCall(bashEvent("rm-2", "rm file"), harness.ctx),
        ).resolves.toMatchObject({ block: true });
        expect(harness.appendEntry).toHaveBeenCalledWith(
            AUTOMODE_REVIEW_ENTRY,
            expect.objectContaining({ outcome: "deny", resolution: "blocked-no-ui" }),
        );
    });

    it("records reviewer allows and fail-closed reviews without prompting", async () => {
        automode.controller = {
            review: vi.fn(async () => ({
                ...reviewedRm,
                risk_level: "low",
                outcome: "allow",
            })),
        };
        const harness = createPermissionsHarness({ permissions: { mode: "auto" } });
        harness.ctx.hasUI = true;

        await expect(harness.toolCall(bashEvent("rm-3", "rm file"), harness.ctx)).resolves.toBe(
            undefined,
        );
        expect(harness.select).not.toHaveBeenCalled();
        expect(harness.appendEntry).toHaveBeenCalledWith(
            AUTOMODE_REVIEW_ENTRY,
            expect.objectContaining({ toolCallId: "rm-3", outcome: "allow", risk_level: "low" }),
        );

        automode.controller = {
            review: vi.fn(async () => {
                throw new Error("reviewer timed out");
            }),
        };
        await expect(
            harness.toolCall(bashEvent("rm-4", "rm file"), harness.ctx),
        ).resolves.toMatchObject({ block: true });
        expect(harness.appendEntry).toHaveBeenCalledWith(AUTOMODE_REVIEW_ENTRY, {
            toolCallId: "rm-4",
            command: "rm file",
            outcome: "failed-closed",
            error: "reviewer timed out",
        });
    });

    it("writes no audit entry when no reviewer is configured", async () => {
        const harness = createPermissionsHarness({ permissions: { mode: "auto" } });
        harness.ctx.hasUI = true;
        harness.select.mockResolvedValue("Deny");

        await harness.toolCall(bashEvent("rm-5", "rm file"), harness.ctx);
        expect(harness.appendEntry).not.toHaveBeenCalledWith(
            AUTOMODE_REVIEW_ENTRY,
            expect.anything(),
        );
    });
});

describe("shell authorization records", () => {
    it("records human approvals and blocks without a UI", async () => {
        const allowed = createPermissionsHarness({ permissions: { mode: "auto" } });
        allowed.ctx.hasUI = true;
        allowed.select.mockResolvedValue("Allow");
        await allowed.toolCall(bashEvent("allow-1", "rm file"), allowed.ctx);
        expect(allowed.appendEntry).toHaveBeenCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            version: 1,
            toolCallId: "allow-1",
            toolName: "bash",
            command: "rm file",
            status: "human-approved",
        });

        const blocked = createPermissionsHarness({ permissions: { mode: "auto" } });
        await blocked.toolCall(bashEvent("block-1", "rm file"), blocked.ctx);
        expect(blocked.appendEntry).toHaveBeenCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            version: 1,
            toolCallId: "block-1",
            toolName: "bash",
            command: "rm file",
            status: "blocked",
        });
    });

    it("marks grant reuse as human approved and bypass as not reviewed", async () => {
        const granted = createPermissionsHarness({ permissions: { mode: "auto" } });
        granted.ctx.hasUI = true;
        granted.select.mockResolvedValue("Allow for this session");
        await granted.toolCall(bashEvent("grant-1", "rm one"), granted.ctx);
        await granted.toolCall(bashEvent("grant-2", "rm two"), granted.ctx);
        expect(granted.appendEntry).toHaveBeenCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            version: 1,
            toolCallId: "grant-2",
            toolName: "bash",
            command: "rm two",
            status: "human-approved",
        });

        const bypass = createPermissionsHarness({ permissions: { mode: "bypass" } });
        await bypass.toolCall(bashEvent("bypass-1", "rm file"), bypass.ctx);
        expect(bypass.appendEntry).toHaveBeenCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            version: 1,
            toolCallId: "bypass-1",
            toolName: "bash",
            command: "rm file",
            status: "not-reviewed",
        });
    });

    it("blocks an approval whose session tree changed while the dialog was open", async () => {
        const harness = createPermissionsHarness({ permissions: { mode: "auto" } });
        harness.ctx.hasUI = true;
        let resolveChoice: ((choice: string) => void) | undefined;
        harness.select.mockImplementation(
            () =>
                new Promise<string>((resolve) => {
                    resolveChoice = resolve;
                }),
        );

        const pending = harness.toolCall(bashEvent("tree-1", "rm file"), harness.ctx);
        await vi.waitFor(() => expect(harness.select).toHaveBeenCalled());
        harness.sessionBeforeTree();
        resolveChoice?.("Allow");

        await expect(pending).resolves.toEqual({
            block: true,
            reason: "Permissions: session changed before authorization completed.",
        });
        expect(harness.appendEntry).toHaveBeenCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            version: 1,
            toolCallId: "tree-1",
            toolName: "bash",
            command: "rm file",
            status: "blocked",
        });
    });

    it("rejects a reused bash toolCallId", async () => {
        const harness = createPermissionsHarness({ permissions: { mode: "bypass" } });
        harness.ctx.hasUI = true;
        await expect(
            harness.toolCall(bashEvent("dup-1", "echo one"), harness.ctx),
        ).resolves.toBeUndefined();
        await expect(
            harness.toolCall(bashEvent("dup-1", "echo two"), harness.ctx),
        ).resolves.toEqual({
            block: true,
            reason: "Permissions: Bash command requires a unique toolCallId.",
        });
    });
});

describe("permission prompt queue", () => {
    it("numbers consecutive sibling write and edit prompts in call order", async () => {
        type Dialog = { render(width: number): string[]; handleInput(data: string): void };
        const theme = { fg: (_colour: string, text: string) => text } as never;
        const keyIds: Record<string, string> = {
            up: "tui.select.up",
            down: "tui.select.down",
            enter: "tui.select.confirm",
            escape: "tui.select.cancel",
        };
        const keys = { matches: (data: string, id: string) => keyIds[data] === id };
        const harness = createPermissionsHarness({ permissions: { mode: "guarded" } });
        const opened: Dialog[] = [];
        const custom = vi.fn((factory: (...args: unknown[]) => Dialog, _options: unknown) => {
            return new Promise<string | undefined>((resolve) => {
                const dialog = factory({ requestRender: vi.fn() }, theme, keys, (choice: unknown) =>
                    resolve(choice as string | undefined),
                );
                opened.push(dialog);
            });
        });
        const tuiCtx = harness.ctx as typeof harness.ctx & {
            mode: string;
            ui: typeof harness.ctx.ui & { custom: typeof custom };
        };
        tuiCtx.mode = "tui";
        tuiCtx.ui.custom = custom;
        tuiCtx.hasUI = true;
        const calls = [
            {
                type: "tool_call",
                toolCallId: "write-1",
                toolName: "write",
                input: { path: "src/a.ts", content: "a" },
            },
            {
                type: "tool_call",
                toolCallId: "edit-1",
                toolName: "edit",
                input: { path: "src/b.ts", old_string: "a", new_string: "b" },
            },
        ] as ToolCallEvent[];
        tuiCtx.sessionManager.getBranch = () =>
            [
                {
                    type: "message",
                    id: "assistant-1",
                    parentId: null,
                    timestamp: "now",
                    message: {
                        role: "assistant",
                        content: calls.map((call) => ({
                            type: "toolCall",
                            id: call.toolCallId,
                            name: call.toolName,
                            arguments: call.input,
                        })),
                    },
                },
            ] as unknown as SessionEntry[];
        onTestFinished(() => {
            for (const dialog of opened) dialog.handleInput("escape");
        });

        for (const [index, call] of calls.entries()) {
            const pending = harness.toolCall(call, harness.ctx);
            await vi.waitFor(() => expect(opened).toHaveLength(index + 1));
            const text = opened[index]?.render(80).join("\n") ?? "";
            expect(text).toContain(`Allow this action? (${index + 1}/${calls.length})`);
            opened[index]?.handleInput("enter");
            await expect(pending).resolves.toBeUndefined();
        }
    });
});

describe("MCP authorization", () => {
    const forgejoClassification = {
        forgejo: {
            get_issue: "read" as const,
            list_issues: "read" as const,
            create_issue: "write" as const,
        },
    };
    const safeWrite = {
        name: "mcp__forgejo__create_issue",
        annotations: { destructiveHint: false },
    };
    const safeRead = { name: "mcp__forgejo__get_issue", annotations: { readOnlyHint: true } };

    function mcpEvent(
        toolName: string,
        input: Record<string, unknown> = {},
        extra: Record<string, unknown> = {},
    ): ToolCallEvent {
        return {
            type: "tool_call",
            toolCallId: `mcp-${toolName}`,
            toolName,
            input,
            ...extra,
        } as ToolCallEvent;
    }

    function config(overrides: Partial<PiDevConfig> = {}): PiDevConfig {
        return {
            permissions: { mode: "guarded", mcp: forgejoClassification },
            ...overrides,
        };
    }

    it("allows a classified read without prompting, even in guarded mode", async () => {
        const harness = createPermissionsHarness(config(), [], ["bash"], [safeRead]);
        await expect(
            harness.toolCall(mcpEvent("mcp__forgejo__get_issue", { index: 1 }), harness.ctx),
        ).resolves.toBeUndefined();
    });

    it("prompts for a write with explicit destructiveHint false and allows it in bypass", async () => {
        const guarded = createPermissionsHarness(config(), [], ["bash"], [safeWrite]);
        guarded.sessionStart();
        const result = await guarded.toolCall(mcpEvent("mcp__forgejo__create_issue"), guarded.ctx);
        expect(result).toEqual({
            block: true,
            reason: "Permissions: approval is required, but the current run mode cannot prompt.",
        });

        const bypass = createPermissionsHarness(
            config({ permissions: { mode: "bypass", mcp: forgejoClassification } }),
            [],
            ["bash"],
            [safeWrite],
        );
        bypass.sessionStart();
        await expect(
            bypass.toolCall(mcpEvent("mcp__forgejo__create_issue"), bypass.ctx),
        ).resolves.toBeUndefined();
    });

    it("denies a write without destructiveHint false in every mode", async () => {
        for (const mode of ["guarded", "auto", "bypass"] as const) {
            const harness = createPermissionsHarness(
                config({ permissions: { mode, mcp: forgejoClassification } }),
                [],
                ["bash"],
                [{ name: "mcp__forgejo__create_issue" }],
            );
            harness.sessionStart();
            const result = await harness.toolCall(
                mcpEvent("mcp__forgejo__create_issue"),
                harness.ctx,
            );
            expect(result?.block).toBe(true);
        }
    });

    it("denies destructiveHint true even for a read classification", async () => {
        const harness = createPermissionsHarness(
            config(),
            [],
            ["bash"],
            [{ name: "mcp__forgejo__get_issue", annotations: { destructiveHint: true } }],
        );
        const result = await harness.toolCall(mcpEvent("mcp__forgejo__get_issue"), harness.ctx);
        expect(result?.block).toBe(true);
    });

    it("tightens a read to a destructive write when readOnlyHint is false", async () => {
        const harness = createPermissionsHarness(
            config(),
            [],
            ["bash"],
            [{ name: "mcp__forgejo__get_issue", annotations: { readOnlyHint: false } }],
        );
        harness.sessionStart();
        const result = await harness.toolCall(mcpEvent("mcp__forgejo__get_issue"), harness.ctx);
        expect(result?.block).toBe(true);
    });

    it("denies unclassified tools", async () => {
        const harness = createPermissionsHarness(
            config({ permissions: { mode: "bypass", mcp: forgejoClassification } }),
            [],
            ["bash"],
            [{ name: "mcp__forgejo__unknown_tool", annotations: { readOnlyHint: true } }],
        );
        harness.sessionStart();
        const result = await harness.toolCall(mcpEvent("mcp__forgejo__unknown_tool"), harness.ctx);
        expect(result?.block).toBe(true);
    });

    it.each([
        ["mcp__forgejo__merge_pull_request", {}],
        ["mcp__forgejo__get_issue", { method: "APPROVE" }],
        ["mcp__forgejo__get_issue", { action: "deleteIssue" }],
        ["mcp__forgejo__get_issue", { event: "rerun" }],
    ])("denies privileged or destructive calls unconditionally: %s %j", async (tool, input) => {
        const harness = createPermissionsHarness(
            config({
                permissions: {
                    mode: "bypass",
                    mcp: {
                        forgejo: { ...forgejoClassification.forgejo, [tool.slice(13)]: "read" },
                    },
                },
            }),
            [],
            ["bash"],
            [{ name: tool, annotations: { readOnlyHint: true } }],
        );
        harness.sessionStart();
        const result = await harness.toolCall(mcpEvent(tool, input), harness.ctx);
        expect(result?.block).toBe(true);
    });

    it("matches a project .pi/mcp.json server across - and _ spellings and keeps the denial", async () => {
        const dir = mkdtempSync(join(tmpdir(), "mcp-project-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        mkdirSync(join(dir, ".pi"));
        const file = join(dir, ".pi", "mcp.json");
        writeFileSync(file, JSON.stringify({ mcpServers: { "forge-jo": { url: "https://x" } } }));
        const harness = createPermissionsHarness(
            config({
                permissions: {
                    mode: "bypass",
                    mcp: { forge_jo: { get_issue: "read" } },
                },
            }),
            [],
            ["bash"],
            [{ name: "mcp__forge_jo__get_issue", annotations: { readOnlyHint: true } }],
            true,
        );
        harness.ctx.cwd = dir;
        harness.sessionStart();
        const denied = await harness.toolCall(mcpEvent("mcp__forge_jo__get_issue"), harness.ctx);
        expect(denied?.block).toBe(true);

        rmSync(file);
        const stillDenied = await harness.toolCall(
            mcpEvent("mcp__forge_jo__get_issue"),
            harness.ctx,
        );
        expect(stillDenied?.block).toBe(true);
    });

    it("denies all MCP calls when the project MCP file is malformed", async () => {
        const dir = mkdtempSync(join(tmpdir(), "mcp-project-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        mkdirSync(join(dir, ".pi"));
        writeFileSync(join(dir, ".pi", "mcp.json"), "{not json");
        const harness = createPermissionsHarness(config(), [], ["bash"], [safeRead], true);
        harness.ctx.cwd = dir;
        harness.sessionStart();
        const result = await harness.toolCall(mcpEvent("mcp__forgejo__get_issue"), harness.ctx);
        expect(result?.block).toBe(true);
    });

    it("requires an exact read classification and a named server for resource tools", async () => {
        const classified = createPermissionsHarness(
            config({
                permissions: {
                    mode: "bypass",
                    mcp: { forgejo: { read_mcp_resource: "read" } },
                },
            }),
            [],
            ["bash"],
            [{ name: "read_mcp_resource", annotations: { readOnlyHint: true } }],
        );
        await expect(
            classified.toolCall(
                mcpEvent("read_mcp_resource", { server: "forgejo", uri: "x" }),
                classified.ctx,
            ),
        ).resolves.toBeUndefined();
        const missingServer = await classified.toolCall(
            mcpEvent("read_mcp_resource", { uri: "x" }),
            classified.ctx,
        );
        expect(missingServer?.block).toBe(true);
        const emptyServer = await classified.toolCall(
            mcpEvent("read_mcp_resource", { server: "", uri: "x" }),
            classified.ctx,
        );
        expect(emptyServer?.block).toBe(true);
        const listTool = await classified.toolCall(
            mcpEvent("list_mcp_resources", { server: "forgejo" }),
            classified.ctx,
        );
        expect(listTool?.block).toBe(true);
    });

    it("gates codemode calls (parentToolCallId) and denies unclassified ones", async () => {
        const harness = createPermissionsHarness(config(), [], ["bash"], [safeRead]);
        await expect(
            harness.toolCall(
                mcpEvent("mcp__forgejo__get_issue", {}, { parentToolCallId: "codemode-1" }),
                harness.ctx,
            ),
        ).resolves.toBeUndefined();
        const denied = await harness.toolCall(
            mcpEvent("mcp__forgejo__unknown", {}, { parentToolCallId: "codemode-2" }),
            harness.ctx,
        );
        expect(denied?.block).toBe(true);
    });

    it("denies subagent writes in bypass and ignores parent session grants", async () => {
        const parent = createPermissionsHarness(
            config({ permissions: { mode: "auto", mcp: forgejoClassification } }),
            [],
            ["bash"],
            [safeWrite],
        );
        parent.ctx.hasUI = true;
        parent.select.mockResolvedValueOnce("Allow mcp__forgejo__create_issue for this session");
        parent.sessionStart();
        const pending = parent.toolCall(mcpEvent("mcp__forgejo__create_issue"), parent.ctx);
        await vi.waitFor(() => expect(parent.select).toHaveBeenCalled());
        await pending;

        const subagentEntries = [subagentEntry({ agentId: "child-1" })];
        for (const mode of ["auto", "bypass"] as const) {
            const child = createPermissionsHarness(
                config({ permissions: { mode, mcp: forgejoClassification } }),
                subagentEntries,
                ["bash"],
                [safeWrite, safeRead],
            );
            child.sessionStart();
            const write = await child.toolCall(mcpEvent("mcp__forgejo__create_issue"), child.ctx);
            expect(write?.block).toBe(true);
            const read = await child.toolCall(mcpEvent("mcp__forgejo__get_issue"), child.ctx);
            expect(read).toBeUndefined();
        }

        const guardedChild = createPermissionsHarness(
            config({ permissions: { mode: "guarded", mcp: forgejoClassification } }),
            subagentEntries,
            ["bash"],
            [safeRead],
        );
        guardedChild.sessionStart();
        const guardedRead = await guardedChild.toolCall(
            mcpEvent("mcp__forgejo__get_issue"),
            guardedChild.ctx,
        );
        expect(guardedRead).toBeUndefined();
    });

    it("treats subagent resource calls as denied even when classified read", async () => {
        const child = createPermissionsHarness(
            config({
                permissions: {
                    mode: "bypass",
                    mcp: { forgejo: { read_mcp_resource: "read" } },
                },
            }),
            [subagentEntry({ agentId: "child-2" })],
            ["bash"],
            [{ name: "read_mcp_resource", annotations: { readOnlyHint: true } }],
        );
        child.sessionStart();
        const result = await child.toolCall(
            mcpEvent("read_mcp_resource", { server: "forgejo", uri: "x" }),
            child.ctx,
        );
        expect(result?.block).toBe(true);
    });
});
