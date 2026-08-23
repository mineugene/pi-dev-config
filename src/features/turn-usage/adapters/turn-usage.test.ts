import { describe, expect, test, vi } from "vitest";
import registerTurnUsage, { formatTurnUsage, turnUsageFromMessage } from "./turn-usage.ts";

describe("turn usage card", () => {
    test("reads usage from an assistant message and skips turns without usage", () => {
        expect(
            turnUsageFromMessage({
                role: "assistant",
                usage: {
                    input: 1200,
                    output: 340,
                    cacheRead: 9000,
                    cacheWrite: 0,
                    totalTokens: 10540,
                    cost: { total: 0.0123 },
                },
            }),
        ).toEqual({
            input: 1200,
            output: 340,
            cacheRead: 9000,
            cacheWrite: 0,
            cost: 0.0123,
        });
        expect(turnUsageFromMessage({ role: "user" })).toBeUndefined();
        expect(
            turnUsageFromMessage({
                role: "assistant",
                usage: { totalTokens: 0, cost: { total: 0 } },
            }),
        ).toBeUndefined();
    });

    test("formats tokens and cost on one line", () => {
        expect(
            formatTurnUsage({
                input: 1200,
                output: 340,
                cacheRead: 9000,
                cacheWrite: 0,
                cost: 0.0123,
            }),
        ).toBe("↑1.2k  ↓340  ↺9.0k  $0.0123");
    });

    test("appends one summed card per run, before it settles", () => {
        const handlers = new Map<string, (event: unknown) => void>();
        const appendEntry = vi.fn();
        const pi = {
            on: (name: string, handler: (event: unknown) => void) => handlers.set(name, handler),
            appendEntry,
            registerEntryRenderer: vi.fn(),
        };
        registerTurnUsage(pi as unknown as Parameters<typeof registerTurnUsage>[0]);

        handlers.get("agent_start")?.({});
        handlers.get("turn_end")?.({ message: { role: "user" } });
        handlers.get("turn_end")?.({
            message: { role: "assistant", usage: { input: 5, totalTokens: 5 } },
        });
        handlers.get("turn_end")?.({
            message: {
                role: "assistant",
                usage: { input: 7, output: 2, totalTokens: 9, cost: { total: 0.5 } },
            },
        });
        expect(appendEntry).not.toHaveBeenCalled();

        handlers.get("agent_before_settle")?.({});
        expect(appendEntry).toHaveBeenCalledTimes(1);
        expect(appendEntry).toHaveBeenCalledWith(
            "pidev-turn-usage",
            expect.objectContaining({ input: 12, output: 2, cost: 0.5 }),
        );

        handlers.get("agent_before_settle")?.({});
        expect(appendEntry).toHaveBeenCalledTimes(1);
    });

    test("renders the card with the configured output padding", () => {
        let renderer:
            | ((
                  entry: unknown,
                  options: unknown,
                  theme: unknown,
              ) => { render(w: number): string[] } | undefined)
            | undefined;
        const pi = {
            on: vi.fn(),
            appendEntry: vi.fn(),
            getSettings: () => ({ outputPad: 0 }),
            registerEntryRenderer: vi.fn((_type: string, fn: typeof renderer) => {
                renderer = fn;
            }),
        };
        registerTurnUsage(pi as unknown as Parameters<typeof registerTurnUsage>[0]);
        const theme = { fg: (_colour: string, text: string) => text };
        const data = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cost: 0 };
        const unpadded = renderer?.({ data }, {}, theme)?.render(40) ?? [];
        expect(unpadded[0]?.startsWith("↑1")).toBe(true);

        pi.getSettings = () => ({ outputPad: 1 });
        const padded = renderer?.({ data }, {}, theme)?.render(40) ?? [];
        expect(padded[0]?.startsWith(" ↑1")).toBe(true);
    });
});
