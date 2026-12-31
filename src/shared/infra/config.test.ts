import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
    defaultRoutingPresetName,
    defaultRoutingTargetSetting,
    loadConfig,
    type PiDevConfig,
    routingModelId,
} from "./config.ts";

describe("routingModelId", () => {
    it("accepts compact and detailed routing model settings", () => {
        expect(routingModelId(" openai/luna ")).toBe("openai/luna");
        expect(routingModelId({ model: " openai/sol ", thinkingLevel: "max" })).toBe("openai/sol");
        expect(routingModelId({ model: "   " })).toBeUndefined();
        expect(routingModelId(["openai/first", "openai/second"])).toBe("openai/first");
        expect(routingModelId([{ model: "openai/first" }, "openai/second"])).toBe("openai/first");
        expect(routingModelId([])).toBeUndefined();
    });
});

describe("default routing preset", () => {
    it("prefers the active preset, then defaultPreset, then a preset named default", () => {
        const routing: NonNullable<PiDevConfig["routing"]> = {
            defaultPreset: "general",
            presets: {
                general: { draft: "openai/terra", fast: "openai/fast" },
                selected: { draft: "anthropic/base" },
                default: { draft: "openai/fallback" },
            },
        };
        expect(defaultRoutingPresetName(routing, "selected")).toBe("selected");
        expect(defaultRoutingPresetName(routing)).toBe("general");
        expect(defaultRoutingPresetName({ presets: { default: { draft: "x" } } })).toBe("default");
        expect(defaultRoutingTargetSetting(routing, "draft")).toBe("openai/terra");
        expect(defaultRoutingTargetSetting(routing, "base")).toBe("openai/terra");
        expect(defaultRoutingTargetSetting(routing, "fast", "general")).toBe("openai/fast");
        expect(defaultRoutingTargetSetting(routing, "draft", "missing")).toBeUndefined();

        const hybrid: NonNullable<PiDevConfig["routing"]> = {
            defaultPreset: "hybrid",
            presets: {
                hybrid: {
                    fast: "openai/fast",
                    base: "openai/base",
                    escalated: "openai/strong",
                    deep: "openai/deep",
                },
            },
        };
        expect(defaultRoutingTargetSetting(hybrid, "fast")).toBe("openai/fast");
        expect(defaultRoutingTargetSetting(hybrid, "base")).toBe("openai/base");
        expect(defaultRoutingTargetSetting(hybrid, "escalated")).toBe("openai/strong");
        expect(defaultRoutingTargetSetting(hybrid, "deep")).toBe("openai/deep");
    });
});

describe("loadConfig merge", () => {
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    let agentDir: string;
    let projectDir: string;

    beforeEach(() => {
        agentDir = mkdtempSync(join(tmpdir(), "pidev-global-"));
        projectDir = mkdtempSync(join(tmpdir(), "pidev-project-"));
        mkdirSync(join(projectDir, CONFIG_DIR_NAME), { recursive: true });
        process.env.PI_CODING_AGENT_DIR = agentDir;
    });

    afterEach(() => {
        if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
        else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
        rmSync(agentDir, { recursive: true, force: true });
        rmSync(projectDir, { recursive: true, force: true });
    });

    const writeGlobal = (config: PiDevConfig): void =>
        writeFileSync(join(agentDir, "pidev.json"), JSON.stringify(config));
    const writeProject = (config: PiDevConfig): void =>
        writeFileSync(join(projectDir, CONFIG_DIR_NAME, "pidev.json"), JSON.stringify(config));

    it("unions list fields (disable, read.grepGateBypass) across global + project, de-duped", () => {
        writeGlobal({ disable: ["vim"], read: { grepGateBypass: ["pdf", "zip"] } });
        writeProject({ disable: ["vim", "rtk"], read: { grepGateBypass: ["wasm"] } });
        const config = loadConfig(projectDir);
        expect(config.disable).toEqual(["vim", "rtk"]);
        expect(config.read?.grepGateBypass).toEqual(["pdf", "zip", "wasm"]);
    });

    it("merges nested objects key by key; project scalars win", () => {
        writeGlobal({
            statusline: { command: "global-script" },
            commitSign: { mode: "warn", minTimeoutSec: 60 },
        });
        writeProject({ commitSign: { mode: "block" } });
        const config = loadConfig(projectDir);
        expect(config.statusline?.command).toBe("global-script");
        expect(config.commitSign).toEqual({ mode: "block", minTimeoutSec: 60 });
    });

    it("merges web search and reader settings by key", () => {
        writeGlobal({
            web: { search: { limit: 5 }, read: { maxTokens: 6000 } },
        });
        writeProject({ web: { read: { timeoutMs: 8_000 } } });

        expect(loadConfig(projectDir).web).toEqual({
            search: { limit: 5 },
            read: { maxTokens: 6000, timeoutMs: 8_000 },
        });
    });

    it("unions bashGate.rules across global + project", () => {
        writeGlobal({ bashGate: { rules: [{ cmd: "terraform" }] } });
        writeProject({ bashGate: { rules: [{ cmd: "kubectl", subcommands: ["delete"] }] } });
        const config = loadConfig(projectDir);
        expect(config.bashGate?.rules).toEqual([
            { cmd: "terraform" },
            { cmd: "kubectl", subcommands: ["delete"] },
        ]);
    });

    it("accepts positive Bash rules only from global user configuration", () => {
        writeGlobal({ bashGate: { allowRules: [{ cmd: "nix-store", args: ["--query"] }] } });
        writeProject({ bashGate: { allowRules: [{ cmd: "acme" }] } });

        expect(loadConfig(projectDir).bashGate?.allowRules).toEqual([
            { cmd: "nix-store", args: ["--query"] },
        ]);
    });

    it("does not let project permissions weaken global decisions", () => {
        writeGlobal({
            permissions: {
                mode: "auto",
                effects: { network: "deny", delete: "ask", write: "allow" },
            },
        });
        writeProject({
            permissions: {
                mode: "bypass",
                effects: { network: "allow", delete: "allow", write: "deny" },
            },
        });

        expect(loadConfig(projectDir).permissions).toMatchObject({
            mode: "auto",
            effects: { network: "deny", delete: "ask", write: "deny" },
        });
    });

    it("inherits a global permission mode when the project only tightens one effect", () => {
        writeGlobal({ permissions: { mode: "auto" } });
        writeProject({ permissions: { effects: { network: "ask" } } });

        expect(loadConfig(projectDir).permissions).toEqual({
            mode: "auto",
            effects: { network: "ask" },
        });
    });

    it("accepts MCP classification only from global configuration", () => {
        writeGlobal({ permissions: { mcp: { "forge-jo": { get_issue: "read" } } } });
        writeProject({
            permissions: { mcp: { forge_jo: { delete_issue: "write" }, other: { read: "read" } } },
        });

        expect(loadConfig(projectDir).permissions).toEqual({
            mcp: { forge_jo: { get_issue: "read" } },
        });
    });

    it("accepts allowedDomains only from global configuration", () => {
        writeGlobal({ permissions: { allowedDomains: ["github.com", "*.nixos.org"] } });
        writeProject({ permissions: { allowedDomains: ["example.com", "*.github.com"] } });

        expect(loadConfig(projectDir).permissions).toEqual({
            allowedDomains: ["github.com", "*.nixos.org"],
        });
    });

    it("ignores invalid allowedDomains entries", () => {
        writeGlobal({ permissions: { allowedDomains: ["GitHub.com", "*.com", "bad host"] } });

        expect(loadConfig(projectDir).permissions).toEqual({
            allowedDomains: ["github.com"],
        });
    });

    it("merges modes without materializing unchanged effect defaults", () => {
        writeGlobal({ permissions: { mode: "auto" } });
        writeProject({ permissions: { mode: "bypass" } });

        expect(loadConfig(projectDir).permissions).toEqual({ mode: "auto" });
    });

    it("merges routing roles by key", () => {
        writeGlobal({
            routing: {
                presets: {
                    general: {
                        draft: { model: "luna", thinkingLevel: "low" },
                        fast: { model: "luna", thinkingLevel: "low" },
                    },
                },
            },
        });
        writeProject({
            routing: {
                presets: {
                    general: {
                        draft: { model: "terra", thinkingLevel: "medium" },
                        escalated: { model: "sol", thinkingLevel: "max" },
                    },
                },
            },
        });

        expect(loadConfig(projectDir).routing).toEqual({
            presets: {
                general: {
                    draft: { model: "terra", thinkingLevel: "medium" },
                    fast: { model: "luna", thinkingLevel: "low" },
                    escalated: { model: "sol", thinkingLevel: "max" },
                },
            },
        });
    });

    it("merges named routing presets and lets the project select the default", () => {
        writeGlobal({
            routing: {
                defaultPreset: "general",
                presets: {
                    general: { draft: "terra", fast: "sol" },
                },
            },
        });
        writeProject({
            routing: {
                defaultPreset: "github-copilot",
                presets: {
                    "github-copilot": {
                        draft: "copilot/terra",
                        deep: ["copilot/opus"],
                    },
                },
            },
        });

        expect(loadConfig(projectDir).routing).toEqual({
            defaultPreset: "github-copilot",
            presets: {
                general: { draft: "terra", fast: "sol" },
                "github-copilot": { draft: "copilot/terra", deep: ["copilot/opus"] },
            },
        });
    });

    it("falls back to defaults when a file is missing", () => {
        writeProject({ vim: { enabled: true } }); // no global file at all
        const config = loadConfig(projectDir);
        expect(config.vim?.enabled).toBe(true);
        expect(config.disable).toBeUndefined();
    });
});
