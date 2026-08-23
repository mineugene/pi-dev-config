import { describe, expect, it } from "vitest";

import { EXTENSION_NAMES, FEATURES } from "./registry.ts";

describe("feature tiers", () => {
    it("keeps foreground-only prompt and planning features out of child processes", () => {
        const childFeatures = FEATURES.filter((feature) => feature.tier === "core").map(
            (feature) => feature.name,
        );

        expect(childFeatures).not.toContain("caveman");
        expect(childFeatures).not.toContain("ponytail");
        expect(childFeatures).not.toContain("todo");

        for (const name of ["caveman", "ponytail", "todo"]) {
            expect(FEATURES.find((feature) => feature.name === name)?.tier).toBe("session");
        }
    });

    it("ships child-safe web research in core", () => {
        expect(FEATURES.find((feature) => feature.name === "web")?.tier).toBe("core");
    });

    it("registers one core permission owner after independent guards", () => {
        const permissions = FEATURES.find((feature) => feature.name === "permissions");
        const names = FEATURES.map((feature) => feature.name);

        expect(permissions?.tier).toBe("core");
        expect(EXTENSION_NAMES).toContain("permissions");
        expect(FEATURES.some((feature) => feature.name === "bashGate")).toBe(false);
        expect(names.indexOf("secretGuard")).toBeLessThan(names.indexOf("permissions"));
        expect(names.indexOf("prGuard")).toBeLessThan(names.indexOf("permissions"));
    });

    it("registers the Automode reviewer before permissions in core", () => {
        const names = FEATURES.map((feature) => feature.name);
        const autoMode = FEATURES.find((feature) => feature.name === "autoMode");

        expect(autoMode?.tier).toBe("core");
        expect(EXTENSION_NAMES).toContain("autoMode");
        expect(names.indexOf("autoMode")).toBeLessThan(names.indexOf("permissions"));
    });

    it("routes before checking the routed model for preflight compaction", () => {
        const names = FEATURES.map((feature) => feature.name);
        expect(names.indexOf("routing")).toBeLessThan(names.indexOf("autoCompact"));
    });

    it("registers lazy discovery after optional tools and audits the final prompt", () => {
        const names = FEATURES.map((feature) => feature.name);
        expect(names.indexOf("lazyTools")).toBeGreaterThan(names.indexOf("subagents"));
        expect(FEATURES.at(-1)?.name).toBe("contextAudit");
    });
});
