import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { describe, expect, test } from "vitest";

import { subagentBashGatePolicy } from "./subagent.ts";

describe("subagentBashGatePolicy", () => {
    test("reads prompt policy and fails invalid or missing policy closed", () => {
        const entry = (data: unknown): SessionEntry => ({
            type: "custom",
            id: "id",
            parentId: null,
            timestamp: "now",
            customType: "pi-pidev:subagent",
            data,
        });

        const metadata = { type: "Explore", title: "Explore" };
        expect(subagentBashGatePolicy([entry({ ...metadata, bashGatePolicy: "prompt" })])).toBe(
            "prompt",
        );
        expect(subagentBashGatePolicy([entry({ ...metadata, bashGatePolicy: "wat" })])).toBe(
            "deny",
        );
        expect(subagentBashGatePolicy([entry(metadata)])).toBe("deny");
    });
});
