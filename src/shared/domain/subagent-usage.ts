import { finiteNumberOrZero } from "./number.ts";
import { isRecord } from "./record.ts";

export type SubagentUsageRecord = {
    type: "subagent_usage";
    subagent: string;
    sessionId: string;
    parentSessionId?: string;
    timestamp: number;
    provider: string;
    model: string;
    usage: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        cost: { total: number };
    };
};

export type DecodedSubagentUsageRecord = Pick<SubagentUsageRecord, "type" | "subagent" | "usage"> &
    Partial<Pick<SubagentUsageRecord, "sessionId" | "timestamp" | "provider" | "model">>;

/** Decode persisted usage, including legacy records without model/session metadata. */
export function decodeSubagentUsageRecord(value: unknown): DecodedSubagentUsageRecord | undefined {
    if (
        !isRecord(value) ||
        value.type !== "subagent_usage" ||
        typeof value.subagent !== "string" ||
        !isRecord(value.usage) ||
        (value.sessionId !== undefined && typeof value.sessionId !== "string") ||
        (value.timestamp !== undefined && typeof value.timestamp !== "number") ||
        (value.provider !== undefined && typeof value.provider !== "string") ||
        (value.model !== undefined && typeof value.model !== "string")
    ) {
        return undefined;
    }

    const usage = value.usage;
    return {
        type: "subagent_usage",
        subagent: value.subagent,
        ...(value.sessionId === undefined ? {} : { sessionId: value.sessionId }),
        ...(value.timestamp === undefined
            ? {}
            : { timestamp: finiteNumberOrZero(value.timestamp) }),
        ...(value.provider === undefined ? {} : { provider: value.provider }),
        ...(value.model === undefined ? {} : { model: value.model }),
        usage: {
            input: finiteNumberOrZero(usage.input),
            output: finiteNumberOrZero(usage.output),
            cacheRead: finiteNumberOrZero(usage.cacheRead),
            cacheWrite: finiteNumberOrZero(usage.cacheWrite),
            cost: {
                total: finiteNumberOrZero(isRecord(usage.cost) ? usage.cost.total : usage.cost),
            },
        },
    };
}
