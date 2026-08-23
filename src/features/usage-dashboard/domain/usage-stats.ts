import type { DashboardSessionMessage as SessionMessage } from "./usage.ts";
import { formatThresholdTokens } from "./usage-format.ts";

export interface TokenStats {
    total: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
}

export interface BaseStats {
    messages: number;
    cost: number;
    tokens: TokenStats;
}

export interface ModelStats extends BaseStats {
    sessions: Set<string>;
}

export interface ProviderStats extends BaseStats {
    sessions: Set<string>;
    models: Map<string, ModelStats>;
}

export interface TotalStats extends BaseStats {
    sessions: number;
}

export interface Insight {
    percent: number;
    headline: string;
    advice: string;
}

export interface PeriodInsights {
    insights: Insight[];
}

export interface RawMessage {
    sessionId: string;
    timestamp: number;
    cost: number;
    input: number;
    cacheRead: number;
    cacheWrite: number;
}

export interface PeriodRawData {
    messages: RawMessage[];
    sessionCosts: Map<string, number>;
}

export interface GlobalSessionSpan {
    startMs: number;
    endMs: number;
}

export interface TimeFilteredStats {
    providers: Map<string, ProviderStats>;
    totals: TotalStats;
    insights: PeriodInsights;
}

export interface UsageData {
    today: TimeFilteredStats;
    thisWeek: TimeFilteredStats;
    lastWeek: TimeFilteredStats;
    allTime: TimeFilteredStats;
}

export const USAGE_TABS = ["today", "thisWeek", "lastWeek", "allTime"] as const;
export type UsageTab = (typeof USAGE_TABS)[number];

export interface ParsedUsageSession {
    sessionId: string;
    messages: SessionMessage[];
}

const PARALLEL_WINDOW_MS = 2 * 60_000;
const PARALLEL_SESSION_THRESHOLD = 4;
const LARGE_CONTEXT_THRESHOLD = 150_000;
const LARGE_CACHE_MISS_THRESHOLD = 100_000;
const LONG_SESSION_MS = 8 * 60 * 60 * 1000;
const TOP_SESSION_COUNT = 5;
const MIN_MESSAGES_FOR_PARALLEL_INSIGHT = 10;
const MIN_PERCENT_TO_SHOW = 1;

function emptyTokens(): TokenStats {
    return { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
}

function emptyModelStats(): ModelStats {
    return { sessions: new Set(), messages: 0, cost: 0, tokens: emptyTokens() };
}

function emptyProviderStats(): ProviderStats {
    return { sessions: new Set(), messages: 0, cost: 0, tokens: emptyTokens(), models: new Map() };
}

function emptyTimeFilteredStats(): TimeFilteredStats {
    return {
        providers: new Map(),
        totals: { sessions: 0, messages: 0, cost: 0, tokens: emptyTokens() },
        insights: { insights: [] },
    };
}

function emptyPeriodRawData(): PeriodRawData {
    return { messages: [], sessionCosts: new Map() };
}

function emptyUsageData(): UsageData {
    return {
        today: emptyTimeFilteredStats(),
        thisWeek: emptyTimeFilteredStats(),
        lastWeek: emptyTimeFilteredStats(),
        allTime: emptyTimeFilteredStats(),
    };
}

function getPeriodsForTimestamp(
    timestamp: number,
    todayMs: number,
    weekStartMs: number,
    lastWeekStartMs: number,
): UsageTab[] {
    const periods: UsageTab[] = ["allTime"];
    if (timestamp >= todayMs) periods.push("today");
    if (timestamp >= weekStartMs) {
        periods.push("thisWeek");
    } else if (timestamp >= lastWeekStartMs) {
        periods.push("lastWeek");
    }
    return periods;
}

function accumulateStats(target: BaseStats, cost: number, tokens: TokenStats): void {
    target.messages++;
    target.cost += cost;
    target.tokens.total += tokens.total;
    target.tokens.input += tokens.input;
    target.tokens.output += tokens.output;
    target.tokens.cacheRead += tokens.cacheRead;
    target.tokens.cacheWrite += tokens.cacheWrite;
}

function addMessagesToUsageData(
    data: UsageData,
    sessionId: string,
    messages: SessionMessage[],
    todayMs: number,
    weekStartMs: number,
    lastWeekStartMs: number,
    rawByPeriod: Record<UsageTab, PeriodRawData>,
    globalSessionSpans: Map<string, GlobalSessionSpan>,
): void {
    const sessionContributed = { today: false, thisWeek: false, lastWeek: false, allTime: false };

    for (const msg of messages) {
        if (msg.timestamp > 0) {
            const span = globalSessionSpans.get(sessionId);
            if (!span) {
                globalSessionSpans.set(sessionId, { startMs: msg.timestamp, endMs: msg.timestamp });
            } else {
                if (msg.timestamp < span.startMs) span.startMs = msg.timestamp;
                if (msg.timestamp > span.endMs) span.endMs = msg.timestamp;
            }
        }

        const periods = getPeriodsForTimestamp(
            msg.timestamp,
            todayMs,
            weekStartMs,
            lastWeekStartMs,
        );
        const tokens: TokenStats = {
            total: msg.input + msg.output + msg.cacheWrite,
            input: msg.input,
            output: msg.output,
            cacheRead: msg.cacheRead,
            cacheWrite: msg.cacheWrite,
        };

        for (const period of periods) {
            const stats = data[period];

            let providerStats = stats.providers.get(msg.provider);
            if (!providerStats) {
                providerStats = emptyProviderStats();
                stats.providers.set(msg.provider, providerStats);
            }

            let modelStats = providerStats.models.get(msg.model);
            if (!modelStats) {
                modelStats = emptyModelStats();
                providerStats.models.set(msg.model, modelStats);
            }

            modelStats.sessions.add(sessionId);
            accumulateStats(modelStats, msg.cost, tokens);

            providerStats.sessions.add(sessionId);
            accumulateStats(providerStats, msg.cost, tokens);

            accumulateStats(stats.totals, msg.cost, tokens);
            sessionContributed[period] = true;

            const raw = rawByPeriod[period];
            raw.messages.push({
                sessionId,
                timestamp: msg.timestamp,
                cost: msg.cost,
                input: msg.input,
                cacheRead: msg.cacheRead,
                cacheWrite: msg.cacheWrite,
            });
            raw.sessionCosts.set(sessionId, (raw.sessionCosts.get(sessionId) ?? 0) + msg.cost);
        }
    }

    if (sessionContributed.today) data.today.totals.sessions++;
    if (sessionContributed.thisWeek) data.thisWeek.totals.sessions++;
    if (sessionContributed.lastWeek) data.lastWeek.totals.sessions++;
    if (sessionContributed.allTime) data.allTime.totals.sessions++;
}

function computeInsights(raw: PeriodRawData, longSessionIds: Set<string>): PeriodInsights {
    if (raw.messages.length === 0) {
        return { insights: [] };
    }

    const total = raw.messages.reduce((sum, m) => sum + m.cost, 0);
    if (total <= 0) {
        return { insights: [] };
    }

    const candidates: Insight[] = [];

    const parallelWeight = computeParallelCostWeight(raw.messages);
    if (parallelWeight !== null) {
        candidates.push({
            percent: (parallelWeight / total) * 100,
            headline: `of your cost was while ${PARALLEL_SESSION_THRESHOLD}+ sessions ran in parallel`,
            advice: "All sessions share one rate limit. If you don't need them all at once, queueing uses capacity more evenly.",
        });
    }

    const largeContextWeight = raw.messages
        .filter((m) => m.input + m.cacheRead + m.cacheWrite > LARGE_CONTEXT_THRESHOLD)
        .reduce((sum, m) => sum + m.cost, 0);
    candidates.push({
        percent: (largeContextWeight / total) * 100,
        headline: `of your cost was at >${formatThresholdTokens(LARGE_CONTEXT_THRESHOLD)} context`,
        advice: "Longer sessions are more expensive even when cached. /compact mid-task, /clear when switching to new tasks.",
    });

    const uncachedWeight = raw.messages
        .filter((m) => m.input + m.cacheWrite > LARGE_CACHE_MISS_THRESHOLD)
        .reduce((sum, m) => sum + m.cost, 0);
    candidates.push({
        percent: (uncachedWeight / total) * 100,
        headline: `of your cost came from >${formatThresholdTokens(LARGE_CACHE_MISS_THRESHOLD)}-token uncached prompts`,
        advice: "Uncached input is expensive, and often happens when sending a message to a session that has gone idle. /compact before stepping away keeps the cold-start small.",
    });

    const longWeight = raw.messages
        .filter((m) => longSessionIds.has(m.sessionId))
        .reduce((sum, m) => sum + m.cost, 0);
    if (longWeight > 0) {
        candidates.push({
            percent: (longWeight / total) * 100,
            headline: `of your cost came from sessions active for ${LONG_SESSION_MS / 3_600_000}+ hours`,
            advice: "These are often background/loop sessions. Continuous usage can add up quickly so make sure it is intentional.",
        });
    }

    if (raw.sessionCosts.size > TOP_SESSION_COUNT) {
        const sortedSessions = Array.from(raw.sessionCosts.values()).sort((a, b) => b - a);
        const topN = Math.min(TOP_SESSION_COUNT, sortedSessions.length);
        const topWeight = sortedSessions.slice(0, topN).reduce((sum, c) => sum + c, 0);
        candidates.push({
            percent: (topWeight / total) * 100,
            headline: `of your cost came from your top ${topN} session${topN === 1 ? "" : "s"}`,
            advice: "A small number of sessions drives most of your spend. The table view can help pinpoint which ones.",
        });
    }

    const insights = candidates
        .filter((i) => i.percent >= MIN_PERCENT_TO_SHOW)
        .sort((a, b) => b.percent - a.percent);
    return { insights };
}

function computeParallelCostWeight(messages: RawMessage[]): number | null {
    const timed = messages.filter((m) => m.timestamp > 0);
    if (timed.length < MIN_MESSAGES_FOR_PARALLEL_INSIGHT) return null;
    const distinctSessions = new Set(timed.map((m) => m.sessionId));
    if (distinctSessions.size < PARALLEL_SESSION_THRESHOLD) return null;

    const sorted = timed.slice().sort((a, b) => a.timestamp - b.timestamp);
    const sidCount = new Map<string, number>();
    let uniqueCount = 0;
    let left = 0;
    let right = 0;
    let parallelCost = 0;

    for (const current of sorted) {
        const high = current.timestamp + PARALLEL_WINDOW_MS;
        const low = current.timestamp - PARALLEL_WINDOW_MS;

        while (right < sorted.length) {
            const message = sorted[right];
            if (!message || message.timestamp > high) break;
            const sid = message.sessionId;
            const next = (sidCount.get(sid) ?? 0) + 1;
            sidCount.set(sid, next);
            if (next === 1) uniqueCount++;
            right++;
        }
        while (left < right) {
            const message = sorted[left];
            if (!message || message.timestamp >= low) break;
            const sid = message.sessionId;
            const next = (sidCount.get(sid) ?? 0) - 1;
            if (next === 0) {
                sidCount.delete(sid);
                uniqueCount--;
            } else {
                sidCount.set(sid, next);
            }
            left++;
        }

        if (uniqueCount >= PARALLEL_SESSION_THRESHOLD) parallelCost += current.cost;
    }

    return parallelCost;
}

export function buildUsageData(
    sessions: readonly ParsedUsageSession[],
    now: Date = new Date(),
): UsageData {
    const startOfToday = new Date(now);
    startOfToday.setHours(0, 0, 0, 0);
    const todayMs = startOfToday.getTime();

    const startOfWeek = new Date(now);
    const dayOfWeek = startOfWeek.getDay();
    const daysSinceMonday = dayOfWeek === 0 ? 6 : dayOfWeek - 1;
    startOfWeek.setDate(startOfWeek.getDate() - daysSinceMonday);
    startOfWeek.setHours(0, 0, 0, 0);
    const weekStartMs = startOfWeek.getTime();

    const startOfLastWeek = new Date(startOfWeek);
    startOfLastWeek.setDate(startOfLastWeek.getDate() - 7);
    const lastWeekStartMs = startOfLastWeek.getTime();

    const data = emptyUsageData();
    const rawByPeriod: Record<UsageTab, PeriodRawData> = {
        today: emptyPeriodRawData(),
        thisWeek: emptyPeriodRawData(),
        lastWeek: emptyPeriodRawData(),
        allTime: emptyPeriodRawData(),
    };
    const globalSessionSpans = new Map<string, GlobalSessionSpan>();

    for (const session of sessions) {
        addMessagesToUsageData(
            data,
            session.sessionId,
            session.messages,
            todayMs,
            weekStartMs,
            lastWeekStartMs,
            rawByPeriod,
            globalSessionSpans,
        );
    }

    const longSessionIds = new Set<string>();
    for (const [id, span] of globalSessionSpans) {
        if (span.endMs - span.startMs >= LONG_SESSION_MS) longSessionIds.add(id);
    }

    for (const period of USAGE_TABS) {
        data[period].insights = computeInsights(rawByPeriod[period], longSessionIds);
    }

    return data;
}
