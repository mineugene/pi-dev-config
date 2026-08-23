import type { Theme } from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";

import { stampFinishedAt } from "./bash-clock.ts";

const theme = {
    fg: (_colour: string, text: string) => text,
} as unknown as Theme;

function bashRow(timerText: string): Container {
    const row = new Container();
    row.addChild(new Text("\noutput line", 0, 0));
    row.addChild(new Text(`\n${timerText}`, 0, 0));
    return row;
}

describe("stampFinishedAt", () => {
    it("appends the finish time to the duration line", () => {
        const row = bashRow("Took 1.2s");
        const state: { finishedAt?: string } = {};

        stampFinishedAt(row, theme, state);

        expect(state.finishedAt).toMatch(/^\d{2}:\d{2}:\d{2}$/);
        expect(row.render(80).at(-1)?.trimEnd()).toBe(
            `Took 1.2s · Finished at ${state.finishedAt}`,
        );
    });

    it("keeps the first stamp across redraws", () => {
        const state: { finishedAt?: string } = { finishedAt: "12:34:56" };
        const row = bashRow("Took 1.2s");

        stampFinishedAt(row, theme, state);
        stampFinishedAt(row, theme, state);

        expect(row.render(80).at(-1)?.trimEnd()).toBe("Took 1.2s · Finished at 12:34:56");
    });

    it("leaves rows without a duration line untouched", () => {
        const row = bashRow("just output");

        stampFinishedAt(row, theme, {});

        expect(row.render(80).at(-1)?.trimEnd()).toBe("just output");
    });

    it("places the reviewer before the finish time on the duration line", () => {
        const row = bashRow("Took 1.2s");

        stampFinishedAt(row, theme, { finishedAt: "12:34:56" }, "openrouter/x");

        expect(row.render(80).at(-1)?.trimEnd()).toBe(
            "Took 1.2s · Reviewed by openrouter/x · Finished at 12:34:56",
        );
    });
});
