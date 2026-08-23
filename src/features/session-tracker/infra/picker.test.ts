import { describe, expect, test } from "vitest";

import type { AgentPaneRecord } from "../domain/session-tracker.ts";
import { buildPickerRows, parseTmuxPanes, previewPane } from "./picker.ts";

const record = (overrides: Partial<AgentPaneRecord> = {}): AgentPaneRecord => ({
    paneId: "%1",
    runtimeId: "run-a",
    cwd: "/repo",
    state: "idle",
    seq: 1,
    heartbeatAt: 1,
    ...overrides,
});

describe("session picker", () => {
    test("builds attention-sorted rows only for live panes", () => {
        const panes = parseTmuxPanes("%1\ts0:@0.%1\tdev:1:work.0\n%2\ts0:@1.%2\tdev:2:api.1\n");
        const rows = buildPickerRows(
            [
                record({ paneId: "%2", state: "needs-input", title: "API" }),
                record({ paneId: "%1", state: "idle" }),
                record({ paneId: "%9", state: "working" }),
            ],
            panes,
        );
        expect(rows).toHaveLength(2);
        expect(rows[0]).toContain("%2\ts0:@1.%2\tneeds-input");
        expect(rows[0]).toContain("API · /repo");
        expect(rows[1]).toContain("%1\ts0:@0.%1\tidle");
    });

    test("renders the session tree and falls back to the pane capture", () => {
        const session = [
            JSON.stringify({ type: "session", version: 3, id: "s1", cwd: "/repo" }),
            JSON.stringify({
                type: "message",
                id: "u1",
                parentId: null,
                timestamp: "2026-01-01T00:00:00Z",
                message: { role: "user", content: "Hello" },
            }),
        ].join("\n");

        expect(
            previewPane("%1", {
                readSession: () => session,
                capturePane: () => "fallback",
            }),
        ).toContain("user: Hello");
        expect(
            previewPane("%1", {
                readSession: () => undefined,
                capturePane: () => "pane output",
            }),
        ).toBe("pane output");
        expect(
            previewPane("%1", {
                readSession: () => "corrupt\nsession",
                capturePane: () => "pane output",
            }),
        ).toBe("pane output");
    });
});
