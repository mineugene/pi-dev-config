import { describe, expect, it } from "vitest";

import {
    isAllowedWebDomain,
    isGitHubHost,
    normalizeAllowedDomainPattern,
    normalizeAllowedDomains,
    normalizeWebHost,
    webHostFromUrl,
} from "./web-domain-rules.ts";

describe("web domain rules", () => {
    it("normalizes exact hosts and rejects malformed patterns", () => {
        expect(normalizeWebHost("GitHub.COM.")).toBe("github.com");
        expect(normalizeWebHost("localhost")).toBeUndefined();
        expect(normalizeWebHost("bad host")).toBeUndefined();
        expect(normalizeAllowedDomainPattern("*.Example.COM")).toBe("*.example.com");
        expect(normalizeAllowedDomainPattern("*.com")).toBeUndefined();
        expect(normalizeAllowedDomainPattern("*example.com")).toBeUndefined();
        expect(normalizeAllowedDomainPattern("a.*.example.com")).toBeUndefined();
    });

    it("filters and deduplicates configured domains", () => {
        expect(
            normalizeAllowedDomains([
                "github.com",
                "GITHUB.COM",
                "*.nixos.org",
                "*.com",
                "bad host",
                42,
            ]),
        ).toEqual(["github.com", "*.nixos.org"]);
    });

    it("matches exact hosts and explicit wildcard subdomains", () => {
        expect(isAllowedWebDomain("github.com", ["*.github.com"])).toBe(true);
        expect(isAllowedWebDomain("docs.github.com", ["*.github.com"])).toBe(true);
        expect(isAllowedWebDomain("notgithub.com", ["*.github.com"])).toBe(false);
        expect(isAllowedWebDomain("docs.github.com", ["github.com"])).toBe(false);
    });

    it("derives canonical HTTP(S) hostnames from URLs", () => {
        expect(webHostFromUrl("https://Docs.GitHub.com./path")).toBe("docs.github.com");
        expect(webHostFromUrl("file:///etc/passwd")).toBeUndefined();
        expect(webHostFromUrl("not a url")).toBeUndefined();
    });

    it("recognizes GitHub hosts for CLI hints", () => {
        expect(isGitHubHost("github.com")).toBe(true);
        expect(isGitHubHost("api.github.com")).toBe(true);
        expect(isGitHubHost("raw.githubusercontent.com")).toBe(true);
        expect(isGitHubHost("example.com")).toBe(false);
    });
});
