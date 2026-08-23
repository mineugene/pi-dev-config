import { dirname } from "node:path";

import {
    authorize,
    authorizeWithSessionGrants,
    type PermissionDecision,
    type PermissionEffect,
    type PermissionMatcher,
    type PermissionOperation,
    type PermissionPolicy,
    type SessionGrant,
} from "./permissions.ts";

const SIMILAR_BASH_FORBIDDEN_EFFECTS = new Set<PermissionEffect>([
    "write",
    "delete",
    "network",
    "external-path",
    "credential",
    "privileged",
]);

const SUBAGENT_DENIED_EFFECTS = new Set<PermissionEffect>([
    "write",
    "delete",
    "external-path",
    "credential",
    "privileged",
]);

export function violatesDenyPolicy(operation: PermissionOperation): boolean {
    return (
        operation.unknown === true ||
        [...operation.effects].some((effect) => SUBAGENT_DENIED_EFFECTS.has(effect))
    );
}

export function similarBashPermissionIds(
    authorization:
        | {
              decision: "allow" | "prompt";
              source?: "builtin" | "configured" | "allowlist" | "protected" | "unknown";
              scope?: { ids: string[] };
          }
        | undefined,
    operation: PermissionOperation,
): string[] {
    if (
        authorization?.decision !== "prompt" ||
        authorization.source !== "unknown" ||
        !authorization.scope ||
        [...operation.effects].some((effect) => SIMILAR_BASH_FORBIDDEN_EFFECTS.has(effect))
    ) {
        return [];
    }
    const ids = authorization.scope.ids;
    return ids.length > 0 && ids.every((id) => /^command\.unknown:[^:]+(?::[^:]+)?$/u.test(id))
        ? ids
        : [];
}

export function bashFamilyLabel(permissionId: string): string {
    return `${permissionId.replace("command.unknown:", "").replaceAll(":", " ")} …`;
}

export function permissionRequestParts(
    operation: PermissionOperation,
    similarFamilies: readonly string[] = [],
): { target: string; details: string[] } {
    const target =
        operation.command ??
        `${operation.tool}${operation.resource ? `: ${operation.resource}` : ""}`;
    const effects = [...operation.effects].sort().join(", ") || "unknown";
    const families =
        similarFamilies.length === 0
            ? []
            : ["Similar commands:", ...similarFamilies.map((family) => `- ${family}`)];
    return { target, details: [`Effects: ${effects}.`, ...families] };
}

export function formatPermissionRequest({
    title,
    target,
    rationale,
    details,
}: {
    title: string;
    target: string;
    rationale?: string;
    details: string[];
}): string {
    const shownTarget = target
        .split("\n")
        .map((line, index) => (index === 0 ? `$ ${line}` : `  ${line}`))
        .join("\n");
    const reviewed = rationale === undefined ? [] : [rationale];
    return [title, shownTarget, ...reviewed, details.join("\n")].join("\n\n");
}

/**
 * External file reads grant their containing directory; directory reads grant
 * that directory itself. Unknown target types keep exact-resource grants.
 * Mutations remain exact, and directory grants never match writes or deletes.
 */
export function buildSessionGrant(
    operation: PermissionOperation,
    resourceIsDirectory?: boolean,
): SessionGrant {
    const externalRead =
        operation.resource !== undefined &&
        operation.effects.has("external-path") &&
        !operation.effects.has("write") &&
        !operation.effects.has("delete");
    let resourceMatcher: PermissionMatcher = {
        tool: operation.tool,
        ...(operation.resource === undefined ? {} : { resource: operation.resource }),
    };
    if (externalRead && operation.resource !== undefined && resourceIsDirectory !== undefined) {
        resourceMatcher = {
            directory: resourceIsDirectory ? operation.resource : dirname(operation.resource),
        };
    }
    return {
        decision: "allow",
        matcher: {
            effects: new Set(operation.effects),
            ...resourceMatcher,
            ...(operation.command === undefined ? {} : { command: operation.command }),
            unknown: operation.unknown === true,
        },
    };
}

export function canBypassApproval(
    operation: PermissionOperation,
    policy: PermissionPolicy,
    bashDecision: PermissionDecision,
    childPolicy: "deny" | "prompt" | undefined,
): boolean {
    const policyDecision = authorize(operation, policy);
    if (policyDecision === "deny" || bashDecision === "deny") return false;
    if (childPolicy === "deny" && violatesDenyPolicy(operation)) return false;
    return policy.mode === "bypass" || (policyDecision === "allow" && bashDecision === "allow");
}

interface ScopedSessionGrant {
    readonly scope: string;
    readonly grant: SessionGrant;
}

interface ScopedBashFamilyGrant {
    readonly scope: string;
    readonly permissionId: string;
}

export interface FinalDecisionInput {
    readonly operation: PermissionOperation;
    readonly policy: PermissionPolicy;
    readonly scope: string | undefined;
    readonly bashDecision: PermissionDecision;
    readonly commitGate: boolean;
    readonly similarPermissionIds: readonly string[];
}

export class PermissionSession {
    private grants: ScopedSessionGrant[] = [];
    private bashFamilyGrants: ScopedBashFamilyGrant[] = [];

    reset(): void {
        this.grants = [];
        this.bashFamilyGrants = [];
    }

    recordGrant(scope: string | undefined, grant: SessionGrant): void {
        if (scope !== undefined) this.grants.push({ scope, grant });
    }

    recordSimilarGrants(scope: string | undefined, permissionIds: readonly string[]): void {
        if (scope === undefined) return;
        this.bashFamilyGrants.push(
            ...permissionIds.map((permissionId) => ({ scope, permissionId })),
        );
    }

    finalDecision(input: FinalDecisionInput): PermissionDecision | "prompt" {
        const scopedGrants =
            input.scope === undefined
                ? []
                : this.grants
                      .filter((grant) => grant.scope === input.scope)
                      .map((grant) => grant.grant);
        const coveredSimilarFamilies =
            input.similarPermissionIds.length > 0 &&
            input.scope !== undefined &&
            input.similarPermissionIds.every((permissionId) =>
                this.bashFamilyGrants.some(
                    (grant) => grant.scope === input.scope && grant.permissionId === permissionId,
                ),
            );
        const effectiveOperation = coveredSimilarFamilies
            ? { ...input.operation, unknown: false }
            : input.operation;
        const effectiveBashDecision = coveredSimilarFamilies ? "allow" : input.bashDecision;
        return input.commitGate
            ? "prompt"
            : authorizeWithSessionGrants(effectiveOperation, input.policy, scopedGrants, [
                  effectiveBashDecision,
              ]);
    }
}
