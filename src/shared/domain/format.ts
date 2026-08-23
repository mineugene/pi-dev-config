/**
 * Pure display formatting. No I/O; cheap to unit test.
 */

/** Compact token counts: 950 renders as "950", 8200 as "8.2k", 128000 as "128k", 2e6 as "2.0M". */
export function formatTokens(count: number): string {
    if (!Number.isFinite(count) || count < 0) return "?";
    if (count < 1_000) return String(Math.round(count));
    if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
    if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
    if (count < 10_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
    return `${Math.round(count / 1_000_000)}M`;
}

/** Human-readable byte sizes for gate messages: 512 renders as "512B", 262144 as "256KB", 3e6 as "2.9MB". */
export function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes < 0) return "?";
    if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)}KB`;
    return `${Math.round(bytes)}B`;
}

/** Wall-clock time of day, zero padded: 09:05:07. */
export function formatClockTime(date: Date): string {
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
