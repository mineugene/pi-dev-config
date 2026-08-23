/**
 * Usage card for a whole prompt: sums every assistant turn of one agent run and
 * appends a single card when the run is about to settle.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import { formatTokens } from "../../../shared/domain/format.ts";
import { finiteNumberOrZero } from "../../../shared/domain/number.ts";

export const TURN_USAGE_ENTRY = "pidev-turn-usage";

export interface TurnUsageEntry {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
}

export function addTurnUsage(
    total: TurnUsageEntry | undefined,
    turn: TurnUsageEntry,
): TurnUsageEntry {
    if (total === undefined) return turn;
    return {
        input: total.input + turn.input,
        output: total.output + turn.output,
        cacheRead: total.cacheRead + turn.cacheRead,
        cacheWrite: total.cacheWrite + turn.cacheWrite,
        cost: total.cost + turn.cost,
    };
}

export function formatTurnUsage(entry: TurnUsageEntry): string {
    return [
        `↑${formatTokens(entry.input)}`,
        `↓${formatTokens(entry.output)}`,
        `↺${formatTokens(entry.cacheRead)}`,
        `$${entry.cost.toFixed(4)}`,
    ].join("  ");
}

/** Reads an assistant message's usage; undefined when the turn reported none. */
export function turnUsageFromMessage(message: unknown): TurnUsageEntry | undefined {
    const candidate = message as { role?: unknown; usage?: Record<string, unknown> } | undefined;
    if (candidate?.role !== "assistant" || !candidate.usage) return undefined;
    const usage = candidate.usage;
    const cost = usage.cost as { total?: unknown } | undefined;
    const total = finiteNumberOrZero(usage.totalTokens);
    if (total === 0 && finiteNumberOrZero(cost?.total) === 0) return undefined;
    return {
        input: finiteNumberOrZero(usage.input),
        output: finiteNumberOrZero(usage.output),
        cacheRead: finiteNumberOrZero(usage.cacheRead),
        cacheWrite: finiteNumberOrZero(usage.cacheWrite),
        cost: finiteNumberOrZero(cost?.total),
    };
}

export default function registerTurnUsage(pi: ExtensionAPI): void {
    let runTotal: TurnUsageEntry | undefined;

    pi.on("agent_start", () => {
        runTotal = undefined;
    });

    pi.on("turn_end", (event) => {
        const turn = turnUsageFromMessage((event as { message?: unknown }).message);
        if (turn) runTotal = addTurnUsage(runTotal, turn);
    });

    pi.on("agent_before_settle", () => {
        if (runTotal) pi.appendEntry(TURN_USAGE_ENTRY, runTotal);
        runTotal = undefined;
    });

    pi.registerEntryRenderer<TurnUsageEntry | undefined>(
        TURN_USAGE_ENTRY,
        (entry, _options, theme) => {
            if (!entry.data) return undefined;
            return new Text(
                theme.fg("dim", formatTurnUsage(entry.data)),
                pi.getSettings().outputPad ?? 1,
                0,
            );
        },
    );
}
