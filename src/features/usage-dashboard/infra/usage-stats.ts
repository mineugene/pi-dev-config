import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";

import { decodeSubagentUsageRecord } from "../../../shared/domain/subagent-usage.ts";
import {
    decodeSessionUsageEntry,
    type DashboardSessionMessage as SessionMessage,
} from "../domain/usage.ts";
import { buildUsageData, type ParsedUsageSession, type UsageData } from "../domain/usage-stats.ts";

function getSessionsDir(): string {
    return join(getAgentDir(), "sessions");
}

function getSubagentUsageDir(): string {
    return join(getAgentDir(), "pidev", "usage");
}

async function collectSessionFilesRecursively(
    dir: string,
    files: string[],
    signal?: AbortSignal,
): Promise<void> {
    try {
        const entries = await readdir(dir, { withFileTypes: true });
        for (const entry of entries) {
            if (signal?.aborted) return;
            const entryPath = join(dir, entry.name);
            if (entry.isDirectory()) {
                await collectSessionFilesRecursively(entryPath, files, signal);
            } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
                files.push(entryPath);
            }
        }
    } catch {
        // Skip directories we can't read
    }
}

async function getAllSessionFiles(signal?: AbortSignal): Promise<string[]> {
    const files: string[] = [];
    await collectSessionFilesRecursively(getSessionsDir(), files, signal);
    files.sort();
    return files;
}

async function getAllSubagentUsageFiles(signal?: AbortSignal): Promise<string[]> {
    const files: string[] = [];
    await collectSessionFilesRecursively(getSubagentUsageDir(), files, signal);
    files.sort();
    return files;
}

async function parseSessionFile(
    filePath: string,
    seenHashes: Set<string>,
    signal?: AbortSignal,
): Promise<ParsedUsageSession | null> {
    try {
        const content = await readFile(filePath, "utf8");
        if (signal?.aborted) return null;
        const lines = content.trim().split("\n");
        const messages: SessionMessage[] = [];
        let sessionId = "";

        for (let i = 0; i < lines.length; i++) {
            if (signal?.aborted) return null;
            if (i % 500 === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            const line = lines[i];
            if (!line?.trim()) continue;
            try {
                const entry = decodeSessionUsageEntry(JSON.parse(line));
                if (entry?.type === "session") {
                    sessionId = entry.sessionId;
                } else if (entry?.type === "message") {
                    const message = entry.message;
                    const totalTokens =
                        message.input + message.output + message.cacheRead + message.cacheWrite;
                    const hash = `${message.timestamp}:${totalTokens}`;
                    if (seenHashes.has(hash)) continue;
                    seenHashes.add(hash);
                    messages.push(message);
                }
            } catch {
                // Skip malformed lines
            }
        }

        return sessionId ? { sessionId, messages } : null;
    } catch {
        return null;
    }
}

async function parseSubagentUsageFile(
    filePath: string,
    signal?: AbortSignal,
): Promise<ParsedUsageSession[]> {
    try {
        const content = await readFile(filePath, "utf8");
        if (signal?.aborted) return [];
        const lines = content.trim().split("\n");
        const bySession = new Map<string, SessionMessage[]>();

        for (let i = 0; i < lines.length; i++) {
            if (signal?.aborted) return [];
            if (i % 500 === 0) {
                await new Promise<void>((resolve) => setImmediate(resolve));
            }
            const line = lines[i];
            if (!line?.trim()) continue;
            try {
                const entry = decodeSubagentUsageRecord(JSON.parse(line));
                if (
                    !entry?.sessionId ||
                    entry.timestamp === undefined ||
                    !entry.provider ||
                    !entry.model
                ) {
                    continue;
                }

                const usage = entry.usage;
                const messages = bySession.get(entry.sessionId) ?? [];
                messages.push({
                    provider: entry.provider,
                    model: entry.model,
                    cost: usage.cost.total,
                    input: usage.input,
                    output: usage.output,
                    cacheRead: usage.cacheRead,
                    cacheWrite: usage.cacheWrite,
                    timestamp: entry.timestamp,
                });
                bySession.set(entry.sessionId, messages);
            } catch {
                // Skip malformed lines
            }
        }

        return Array.from(bySession.entries()).map(([sessionId, messages]) => ({
            sessionId,
            messages,
        }));
    } catch {
        return [];
    }
}

export async function collectUsageData(signal?: AbortSignal): Promise<UsageData | null> {
    const sessions: ParsedUsageSession[] = [];
    const sessionFiles = await getAllSessionFiles(signal);
    if (signal?.aborted) return null;
    const seenHashes = new Set<string>();

    for (const filePath of sessionFiles) {
        if (signal?.aborted) return null;
        const parsed = await parseSessionFile(filePath, seenHashes, signal);
        if (signal?.aborted) return null;
        if (parsed) sessions.push(parsed);
        await new Promise<void>((resolve) => setImmediate(resolve));
    }

    const subagentUsageFiles = await getAllSubagentUsageFiles(signal);
    if (signal?.aborted) return null;
    for (const filePath of subagentUsageFiles) {
        if (signal?.aborted) return null;
        const parsedRuns = await parseSubagentUsageFile(filePath, signal);
        if (signal?.aborted) return null;
        sessions.push(...parsedRuns);
        await new Promise<void>((resolve) => setImmediate(resolve));
    }

    return buildUsageData(sessions);
}
