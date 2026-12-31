import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_DIR_NAME } from "@earendil-works/pi-coding-agent";

import { canonicalMcpServerName } from "../domain/mcp.ts";
import { isPlainRecord } from "../domain/record.ts";

export interface ProjectMcpServers {
    readonly malformed: boolean;
    readonly servers: ReadonlySet<string>;
}

const EMPTY: ProjectMcpServers = { malformed: false, servers: new Set() };

/** Server names declared in a trusted project's `.pi/mcp.json`, canonicalized. */
export function readProjectMcpServers(cwd: string): ProjectMcpServers {
    let text: string;
    try {
        text = readFileSync(join(cwd, CONFIG_DIR_NAME, "mcp.json"), "utf8");
    } catch {
        return EMPTY;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text.replace(/^\uFEFF/u, ""));
    } catch {
        return { malformed: true, servers: new Set() };
    }
    if (!isPlainRecord(parsed)) return { malformed: true, servers: new Set() };
    if (parsed.mcpServers === undefined) return EMPTY;
    if (!isPlainRecord(parsed.mcpServers)) return { malformed: true, servers: new Set() };
    const servers = new Set<string>();
    for (const [server, entry] of Object.entries(parsed.mcpServers)) {
        if (!isPlainRecord(entry)) continue;
        const canonical = canonicalMcpServerName(server);
        if (canonical.length > 0) servers.add(canonical);
    }
    return { malformed: false, servers };
}
