/**
 * Proactive auto-compaction.
 *
 * Pi's built-in trigger (`contextTokens > contextWindow - reserveTokens`) is a
 * last resort: it fires deep inside a turn, and on models whose advertised
 * window exceeds the provider's real limit it never fires at all before the API
 * rejects the prompt. This compacts earlier at safe turn boundaries, including
 * after routing selects the next model, so the cut avoids pi's split-turn path.
 * Settled checks let summarization and cache invalidation run while the user reads.
 *
 * Policy lives in domain/auto-compact.ts; this only gathers state and calls
 * `ctx.compact()`. Pi core stays the backstop for a runaway single turn.
 */

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { ConfigRef } from "../../feature.ts";
import { todosOpen } from "../../todo/adapters/todo.ts";
import { type AutoCompactSettings, decideCompaction } from "../domain/auto-compact.ts";

/**
 * Assistant turns recorded after the newest compaction, or null when the session
 * has never compacted. Drives the cooldown that stops summary churn.
 */
function turnsSinceCompaction(entries: readonly { type: string }[]): number | null {
    let lastCompaction = -1;
    for (let i = entries.length - 1; i >= 0; i--) {
        if (entries[i]?.type === "compaction") {
            lastCompaction = i;
            break;
        }
    }
    if (lastCompaction === -1) return null;
    let turns = 0;
    for (let i = lastCompaction + 1; i < entries.length; i++) {
        const entry = entries[i] as { type: string; message?: { role?: string } };
        if (entry.type === "message" && entry.message?.role === "assistant") turns++;
    }
    return turns;
}

export default function registerAutoCompact(pi: ExtensionAPI, config: ConfigRef): void {
    let active = true;
    let inFlight: Promise<void> | undefined;
    /** Set after a real compaction failure so we stop retrying every settle. */
    let failed = false;

    const compactIfNeeded = (ctx: ExtensionContext): Promise<void> | undefined => {
        if (!active) return;
        if (failed) return;
        if (inFlight) return inFlight;

        const settings: AutoCompactSettings = config.current.autoCompact ?? {};
        const usage = ctx.getContextUsage();
        const decision = decideCompaction(
            {
                tokens: usage?.tokens ?? null,
                contextWindow: usage?.contextWindow ?? 0,
                todosOpen: todosOpen(),
                turnsSinceCompaction: turnsSinceCompaction(ctx.sessionManager.getBranch()),
            },
            settings,
        );
        if (!decision.compact) return;

        let resolveCompletion: () => void;
        const completion = new Promise<void>((resolve) => {
            resolveCompletion = resolve;
        });
        inFlight = completion;
        const finish = () => {
            if (inFlight === completion) inFlight = undefined;
            resolveCompletion();
        };

        ctx.compact({
            onComplete: finish,
            // ctx.compact() rethrows AgentSession#compact()'s own error unchanged. That
            // method computes "aborted" (user cancel, stays retryable) with exactly this
            // predicate before emitting compaction_end, so matching it here reuses pi
            // core's own cancellation signal instead of guessing from message text.
            onError: (error) => {
                finish();
                if (!active) return;
                if (error.name === "AbortError" || error.message === "Compaction cancelled") return;
                failed = true;
                ctx.ui.notify(
                    `Auto-compaction disabled for this session: ${error.message || "compaction failed"}`,
                    "warning",
                );
            },
        });
        return completion;
    };

    pi.on("agent_settled", (_event, ctx) => {
        // Start early so summarization can run while the user reads.
        void compactIfNeeded(ctx);
    });

    pi.on("before_agent_start", (_event, ctx) => {
        // Routing reviews can resume a turn after settle. Block the next request
        // until this compaction, or one already in flight, has completed.
        return compactIfNeeded(ctx);
    });

    pi.on("session_start", () => {
        active = true;
        inFlight = undefined;
        failed = false;
    });

    pi.on("session_shutdown", () => {
        active = false;
    });
}
