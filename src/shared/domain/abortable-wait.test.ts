import { describe, expect, test } from "vitest";

import { waitForOperation } from "./abortable-wait.ts";

describe("waitForOperation", () => {
    test("rejects promptly when the signal aborts even if the operation never settles", async () => {
        const controller = new AbortController();
        const operation = new Promise<string>(() => {});
        const waiting = waitForOperation(operation, controller.signal);

        controller.abort(new Error("cancelled"));

        await expect(waiting).rejects.toThrow("cancelled");
    });

    test("resolves with the operation result when not aborted", async () => {
        await expect(
            waitForOperation(Promise.resolve("done"), new AbortController().signal),
        ).resolves.toBe("done");
    });
});
