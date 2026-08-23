import { describe, expect, it } from "vitest";

import {
    buildSessionGrant,
    canBypassApproval,
    PermissionSession,
    violatesDenyPolicy,
} from "./permission-policy.ts";
import {
    type PermissionEffect,
    type PermissionOperation,
    resolvePermissionPolicy,
} from "./permissions.ts";

function operation(effects: readonly PermissionEffect[], resource?: string): PermissionOperation {
    return { tool: "read", effects: new Set(effects), ...(resource ? { resource } : {}) };
}

describe("permission policy helpers", () => {
    it("records and matches session grants per scope", () => {
        const session = new PermissionSession();
        const op = operation(["write"]);
        const grant = buildSessionGrant(op);
        session.recordGrant("main", grant);
        const policy = resolvePermissionPolicy({ mode: "guarded" });
        expect(
            session.finalDecision({
                operation: op,
                policy,
                scope: "main",
                bashDecision: "allow",
                commitGate: false,
                similarPermissionIds: [],
            }),
        ).toBe("allow");
        expect(
            session.finalDecision({
                operation: op,
                policy,
                scope: "subagent:other",
                bashDecision: "allow",
                commitGate: false,
                similarPermissionIds: [],
            }),
        ).toBe("ask");
    });

    it("allows similar unknown Bash families only in the recorded scope", () => {
        const session = new PermissionSession();
        const op: PermissionOperation = {
            tool: "bash",
            effects: new Set(["process"]),
            command: "acme deploy preview",
            unknown: true,
        };
        session.recordSimilarGrants("main", ["command.unknown:acme:deploy"]);
        expect(
            session.finalDecision({
                operation: op,
                policy: resolvePermissionPolicy({}),
                scope: "main",
                bashDecision: "ask",
                commitGate: false,
                similarPermissionIds: ["command.unknown:acme:deploy"],
            }),
        ).toBe("allow");
        expect(
            session.finalDecision({
                operation: op,
                policy: resolvePermissionPolicy({}),
                scope: "subagent:x",
                bashDecision: "ask",
                commitGate: false,
                similarPermissionIds: ["command.unknown:acme:deploy"],
            }),
        ).toBe("ask");
    });

    it("keeps subagent deny policy and approval bypass decisions aligned", () => {
        const op = operation(["write"]);
        expect(violatesDenyPolicy(op)).toBe(true);
        expect(canBypassApproval(op, resolvePermissionPolicy({}), "allow", "deny")).toBe(false);
        expect(
            canBypassApproval(operation(["read"]), resolvePermissionPolicy({}), "allow", "deny"),
        ).toBe(true);
    });

    it("bounds external read grants to their directory", () => {
        const grant = buildSessionGrant(
            operation(["read", "external-path"], "/repo/a/file.ts"),
            false,
        );
        expect(grant.matcher.directory).toBe("/repo/a");
        expect(grant.matcher.resource).toBeUndefined();
    });
});
