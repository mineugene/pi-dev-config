import { describe, expect, test } from "vitest";

import {
    assessRoutingRisk,
    classifyRoutingFailure,
    classifyRoutingRetryFailure,
    classifyRoutingUserSignal,
    initialRoutingState,
    recordRoutingFailure,
    routingModeForModelId,
    routingTaskComplexity,
} from "./routing.ts";

describe("retry failure classification", () => {
    test("separates billing, transient, and other errors", () => {
        expect(classifyRoutingRetryFailure("insufficient credits")).toBe("billing");
        expect(
            classifyRoutingRetryFailure(
                '429: {"message":"Provider returned error","code":429,"metadata":{"raw":"deepseek is temporarily rate-limited upstream"}}',
            ),
        ).toBe("transient");
        expect(classifyRoutingRetryFailure("503 service unavailable")).toBe("transient");
        expect(classifyRoutingRetryFailure("maximum context length exceeded")).toBe("other");
        expect(classifyRoutingRetryFailure(undefined)).toBe("other");
    });
});

describe("routing modes", () => {
    test("maps only the standard virtual model id to a mode", () => {
        expect(routingModeForModelId("standard")).toBe("standard");
        expect(routingModeForModelId("cascade")).toBeUndefined();
        expect(routingModeForModelId("critique")).toBeUndefined();
        expect(routingModeForModelId("other")).toBeUndefined();
    });
});

describe("task planning signals", () => {
    test("classifies low, uncertain, and high risk prompts with explainable reasons", () => {
        expect(assessRoutingRisk("What is the status?")).toEqual({
            risk: "low",
            reasons: [],
        });
        expect(assessRoutingRisk("Please update the README.").risk).toBe("uncertain");
        const high = assessRoutingRisk("Fix the failing test and refactor auth.");
        expect(high.risk).toBe("high");
        expect(high.reasons).toContain("multi-step-task");
    });

    test("scores complexity and classifies user boundaries", () => {
        expect(routingTaskComplexity("diff --git a/a.ts b/b.ts").score).toBeGreaterThanOrEqual(2);
        expect(classifyRoutingUserSignal("thanks")).toBe("complete");
        expect(classifyRoutingUserSignal("This is wrong, try again")).toBe("negative");
        expect(classifyRoutingUserSignal("also check tests")).toBe("continuation");
        expect(classifyRoutingUserSignal("implement the parser")).toBe("new-task");
    });
});

describe("routing failures", () => {
    const options = {
        failureThreshold: 1,
        stagnationThreshold: 2,
        recoveryTargetCount: 3,
    };

    test("classifies provider billing errors as billing across wording variants", () => {
        for (const errorMessage of [
            "402 Payment Required",
            "Insufficient credits on your account",
            "quota exceeded for this key",
            "Your credit balance is too low",
        ]) {
            expect(
                classifyRoutingFailure({
                    assistant: { stopReason: "error", errorMessage },
                    toolResults: [],
                }).kind,
            ).toBe("billing");
        }
    });

    test("keeps generic assistant errors from changing the model", () => {
        const failure = classifyRoutingFailure({
            assistant: { stopReason: "error", errorMessage: "boom" },
            toolResults: [],
        });
        expect(failure.kind).toBe("assistant");
        const state = initialRoutingState();
        expect(recordRoutingFailure(state, "base", failure, options)).toEqual(state);
    });

    test("escalates only on repeated tool calls, context limits, and stagnation", () => {
        const repeated = classifyRoutingFailure({
            assistant: { repeatedToolCalls: 3 },
            repeatedToolCallThreshold: 2,
            toolResults: [],
        });
        expect(
            recordRoutingFailure(initialRoutingState(), "base", repeated, options),
        ).toMatchObject({ recoveryIndex: 1 });

        const contextLimit = classifyRoutingFailure({
            assistant: { stopReason: "length" },
            toolResults: [],
        });
        expect(
            recordRoutingFailure(initialRoutingState(), "base", contextLimit, options),
        ).toMatchObject({ recoveryIndex: 1 });
    });

    test("ignores context-limit wording in successful tool output", () => {
        const quoted = classifyRoutingFailure({
            toolResults: [
                { toolName: "bash", isError: false, output: "error: context window exceeded" },
            ],
        });
        expect(quoted.kinds).not.toContain("context-limit");
        expect(recordRoutingFailure(initialRoutingState(), "base", quoted, options)).toMatchObject({
            recoveryIndex: 0,
        });
    });

    test("leaves billing to the adapter's exhaustion tracking", () => {
        const failure = classifyRoutingFailure({
            assistant: { stopReason: "error", errorMessage: "insufficient credits" },
            toolResults: [],
        });
        const state = initialRoutingState();
        expect(recordRoutingFailure(state, "escalated", failure, options)).toEqual(state);
    });
});
