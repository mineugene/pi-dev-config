import { describe, expect, test, vi } from "vitest";

import {
    isShellAuthorizationEntry,
    SHELL_AUTHORIZATION_ENTRY,
    ShellAuthorizationTransactions,
} from "./shell-authorization.ts";

describe("shell authorization transactions", () => {
    test("records decisions and blocks when the owning session changes", () => {
        const appendEntry = vi.fn();
        const transactions = new ShellAuthorizationTransactions({ appendEntry });
        const request = {
            version: 1 as const,
            toolCallId: "bash-1",
            toolName: "bash" as const,
            command: "rm file",
        };

        const first = transactions.begin(request);
        expect(
            first.complete({ outcome: "allow", authorization: "human-approved" }),
        ).toBeUndefined();
        expect(appendEntry).toHaveBeenCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            ...request,
            status: "human-approved",
        });

        const second = transactions.begin({ ...request, toolCallId: "bash-2" });
        transactions.sessionStarted();
        expect(second.complete({ outcome: "allow", authorization: "human-approved" })).toEqual({
            block: true,
            reason: "Permissions: session changed before authorization completed.",
        });
        expect(appendEntry).toHaveBeenLastCalledWith(SHELL_AUTHORIZATION_ENTRY, {
            ...request,
            toolCallId: "bash-2",
            status: "blocked",
        });
    });

    test("validates authored entries", () => {
        expect(
            isShellAuthorizationEntry({
                version: 1,
                toolName: "bash",
                command: "rm file",
                status: "blocked",
            }),
        ).toBe(true);
        expect(
            isShellAuthorizationEntry({
                version: 1,
                toolName: "bash",
                command: "rm file",
                status: "allowed",
            }),
        ).toBe(false);
    });
});
