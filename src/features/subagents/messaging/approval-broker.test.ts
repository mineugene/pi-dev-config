import { describe, expect, test, vi } from "vitest";

import type { ApprovalRequest } from "../approval/events.ts";
import { createSubagentApprovalHandler } from "./approval-broker.ts";

function request(
    overrides: Partial<Omit<ApprovalRequest, "agentId">> & { agentId?: string | undefined } = {},
): ApprovalRequest {
    const hasAgentId = Object.hasOwn(overrides, "agentId");
    const { agentId, ...rest } = overrides;
    const resolvedAgentId = hasAgentId ? agentId : "agent-1";
    return {
        requestId: "req-1",
        title: "explore",
        command: "rm -rf build",
        source: "unknown",
        permissionIds: [],
        reasons: ["destructive command"],
        ...(resolvedAgentId === undefined ? {} : { agentId: resolvedAgentId }),
        ...rest,
    };
}

function harness(
    choices: Array<string | undefined | Error>,
    options: { hasUI?: boolean; session?: boolean; select?: boolean } = {},
) {
    let index = 0;
    const select = vi.fn(
        async (_title: string, _options: string[]): Promise<string | undefined> => {
            const choice = choices[index++] ?? "Deny";
            if (choice instanceof Error) throw choice;
            return choice;
        },
    );
    const custom = vi.fn(async () => undefined);
    const setWaitingForBashApproval = vi.fn();
    const getRecord = vi.fn(() =>
        options.session === false ? undefined : { id: "agent-1", session: {} },
    );
    const handler = createSubagentApprovalHandler({
        getContext: () =>
            ({
                hasUI: options.hasUI ?? true,
                ui: { select, custom },
            }) as never,
        manager: { getRecord } as never,
        fleet: { setWaitingForBashApproval } as never,
        agentActivity: new Map(),
    });
    return { custom, getRecord, handler, select, setWaitingForBashApproval };
}

describe("subagent approval broker", () => {
    test("denies without prompting when there is no interactive UI", async () => {
        const { handler, select, setWaitingForBashApproval } = harness([], { hasUI: false });

        await expect(handler(request())).resolves.toBe("deny");
        expect(select).not.toHaveBeenCalled();
        expect(setWaitingForBashApproval).not.toHaveBeenCalled();
    });

    test("maps allow once and session choices while clearing the waiting marker", async () => {
        const once = harness(["Allow once"]);
        await expect(once.handler(request())).resolves.toBe("allow");
        expect(once.setWaitingForBashApproval.mock.calls).toEqual([
            ["agent-1", "req-1", "rm -rf build"],
            ["agent-1", "req-1"],
        ]);

        const session = harness(["Allow similar commands this session"]);
        await expect(session.handler(request())).resolves.toBe("allow-session");
    });

    test("fails closed on cancellation, unknown choices, or prompt errors", async () => {
        await expect(harness([undefined]).handler(request())).resolves.toBe("deny");
        await expect(harness(["unexpected"]).handler(request())).resolves.toBe("deny");
        await expect(harness([new Error("cancelled")]).handler(request())).resolves.toBe("deny");
    });

    test("can inspect the conversation and then return to the approval prompt", async () => {
        const h = harness(["View conversation", "Allow once"]);

        await expect(h.handler(request())).resolves.toBe("allow");
        expect(h.select).toHaveBeenCalledTimes(2);
        expect(h.select.mock.calls[0]?.[1]).toEqual([
            "Allow once",
            "Allow similar commands this session",
            "View conversation",
            "Deny",
        ]);
        expect(h.custom).toHaveBeenCalledOnce();
        expect(h.setWaitingForBashApproval).toHaveBeenLastCalledWith("agent-1", "req-1");
    });

    test("omits conversation viewing for non-agent or sessionless requests", async () => {
        const noAgent = harness(["Allow once"]);
        await noAgent.handler(request({ agentId: undefined }));
        expect(noAgent.select.mock.calls[0]?.[1]).not.toContain("View conversation");
        expect(noAgent.setWaitingForBashApproval).not.toHaveBeenCalled();

        const noSession = harness(["Allow once"], { session: false });
        await noSession.handler(request());
        expect(noSession.select.mock.calls[0]?.[1]).toEqual([
            "Allow once",
            "Allow similar commands this session",
            "Deny",
        ]);
    });
});
