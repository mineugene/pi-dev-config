export interface UsageTokenStats {
    total: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

export function formatUsageCost(cost: number): string {
    if (cost === 0) return "-";
    if (cost < 0.01) return `$${cost.toFixed(4)}`;
    if (cost < 1) return `$${cost.toFixed(2)}`;
    if (cost < 10) return `$${cost.toFixed(2)}`;
    if (cost < 100) return `$${cost.toFixed(1)}`;
    return `$${Math.round(cost)}`;
}

export function formatUsageTokens(count: number): string {
    if (count === 0) return "-";
    if (count < 1000) return count.toString();
    if (count < 10000) return `${(count / 1000).toFixed(1)}k`;
    if (count < 1000000) return `${Math.round(count / 1000)}k`;
    if (count < 10000000) return `${(count / 1000000).toFixed(1)}M`;
    return `${Math.round(count / 1000000)}M`;
}

export function formatUsageNumber(n: number): string {
    if (n === 0) return "-";
    return n.toLocaleString();
}

export function formatCacheHitPercent(tokens: UsageTokenStats): string {
    const promptTokens = tokens.input + tokens.cacheRead + tokens.cacheWrite;
    if (promptTokens === 0 || tokens.cacheRead === 0) return "-";
    const percent = (tokens.cacheRead / promptTokens) * 100;
    if (percent >= 10) return `${Math.round(percent)}%`;
    return `${Math.round(percent * 10) / 10}%`;
}

export function formatInsightPercent(p: number): string {
    if (p >= 10) return `${Math.round(p)}%`;
    return `${Math.round(p * 10) / 10}%`;
}

export function formatThresholdTokens(n: number): string {
    if (n >= 1_000_000) return `${n / 1_000_000}M`;
    if (n >= 1_000) return `${n / 1_000}k`;
    return String(n);
}
