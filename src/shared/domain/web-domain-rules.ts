const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

function isValidHost(host: string): boolean {
    if (host.length === 0 || host.length > 253) return false;
    const labels = host.split(".");
    return labels.length >= 2 && labels.every((label) => HOST_LABEL.test(label));
}

/** Canonical hostname without a trailing dot, or undefined when malformed. */
export function normalizeWebHost(value: string): string | undefined {
    const host = value.trim().toLowerCase().replace(/\.$/u, "");
    return isValidHost(host) ? host : undefined;
}

/**
 * Accepts exact hostnames and leading wildcards such as `*.example.com`.
 * `*.example.com` matches the apex and every subdomain.
 */
export function normalizeAllowedDomainPattern(value: string): string | undefined {
    const pattern = value.trim().toLowerCase().replace(/\.$/u, "");
    if (pattern.startsWith("*.")) {
        const suffix = normalizeWebHost(pattern.slice(2));
        return suffix === undefined ? undefined : `*.${suffix}`;
    }
    return normalizeWebHost(pattern);
}

export function normalizeAllowedDomains(value: unknown): string[] | undefined {
    if (!Array.isArray(value)) return undefined;
    const patterns = new Set<string>();
    for (const entry of value) {
        if (typeof entry !== "string") continue;
        const pattern = normalizeAllowedDomainPattern(entry);
        if (pattern !== undefined) patterns.add(pattern);
    }
    return patterns.size === 0 ? undefined : [...patterns];
}

export function isAllowedWebDomain(host: string, allowedDomains: readonly string[]): boolean {
    const normalized = normalizeWebHost(host);
    if (normalized === undefined) return false;
    return allowedDomains.some((pattern) => {
        if (pattern.startsWith("*.")) {
            const suffix = pattern.slice(2);
            return normalized === suffix || normalized.endsWith(`.${suffix}`);
        }
        return normalized === pattern;
    });
}

export function webHostFromUrl(value: string): string | undefined {
    try {
        const url = new URL(value);
        if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
        return normalizeWebHost(url.hostname);
    } catch {
        return undefined;
    }
}

export function isGitHubHost(host: string): boolean {
    const normalized = normalizeWebHost(host);
    if (normalized === undefined) return false;
    return (
        normalized === "github.com" ||
        normalized.endsWith(".github.com") ||
        normalized === "githubusercontent.com" ||
        normalized.endsWith(".githubusercontent.com")
    );
}
