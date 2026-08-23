import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, test, vi } from "vitest";

const spawnMock = vi.hoisted(() =>
    vi.fn((_command: string, _args?: string[], _options?: Record<string, unknown>) => ({
        on: vi.fn(),
    })),
);

vi.mock("node:child_process", () => ({ spawn: spawnMock }));

import type { PiDevConfig } from "../../../shared/infra/config.ts";
import registerNotifications, { hasGraphicalSession, notifyWithMode } from "./notifications.ts";

type Handler = (event: Record<string, unknown>, ctx: Record<string, unknown>) => unknown;
type EventHandler = (event: Record<string, unknown>) => unknown;

function harness(config: PiDevConfig = {}) {
    const handlers = new Map<string, Handler>();
    const events = new Map<string, EventHandler>();
    const pi = {
        on: (event: string, handler: Handler) => handlers.set(event, handler),
        events: {
            on: (event: string, handler: EventHandler) => {
                events.set(event, handler);
                return () => {};
            },
        },
    } as unknown as ExtensionAPI;
    const configRef = { current: config };
    registerNotifications(pi, configRef);
    return { configRef, events, handlers };
}

afterEach(() => {
    vi.restoreAllMocks();
    spawnMock.mockClear();
    delete process.env.DISPLAY;
    delete process.env.WAYLAND_DISPLAY;
});

describe("notifications", () => {
    test("detects graphical sessions only from display environment on Linux", () => {
        if (process.platform === "darwin") return;
        expect(hasGraphicalSession({})).toBe(false);
        expect(hasGraphicalSession({ DISPLAY: ":0" })).toBe(true);
        expect(hasGraphicalSession({ WAYLAND_DISPLAY: "wayland-0" })).toBe(true);
    });

    test("off mode emits neither bell nor desktop notification", () => {
        const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
        notifyWithMode("off", { cwd: "/repo", message: "done" });

        expect(write).not.toHaveBeenCalled();
        expect(spawnMock).not.toHaveBeenCalled();
    });

    test("bell writes BEL and desktop writes a notification only with a graphical session", () => {
        const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);

        notifyWithMode("bell", { cwd: "/repo", message: "done" });
        expect(write).toHaveBeenCalledWith("\u0007");
        expect(spawnMock).not.toHaveBeenCalled();

        process.env.DISPLAY = ":0";
        notifyWithMode("desktop", { cwd: "/repo", message: "done" });
        expect(write).toHaveBeenCalledTimes(1);
        expect(spawnMock).toHaveBeenCalledOnce();
        expect(spawnMock.mock.calls[0]?.[1]).toEqual(["pi — /repo", "done"]);
    });

    test("agent_end uses the last assistant text or a fallback and reads mode live", async () => {
        const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
        const { configRef, handlers } = harness({ notifications: { mode: "bell" } });

        await handlers.get("agent_end")?.(
            {
                messages: [
                    { role: "assistant", content: [{ type: "text", text: "Finished work." }] },
                ],
            },
            { cwd: "/repo" },
        );
        expect(write).toHaveBeenLastCalledWith("\u0007");

        configRef.current = { notifications: { mode: "off" } };
        await handlers.get("agent_end")?.({ messages: [] }, { cwd: "/repo" });

        expect(write).toHaveBeenCalledTimes(1);
    });

    test("bash gate attention events include the pending command", async () => {
        process.env.DISPLAY = ":0";
        const { events } = harness({ notifications: { mode: "desktop" } });

        await events.get("pidev:bash_gate")?.({ cwd: "/repo", command: "rm -rf build" });

        expect(spawnMock).toHaveBeenCalledWith(
            "notify-send",
            ["pi — /repo", "Waiting for bash approval: rm -rf build"],
            { stdio: "ignore" },
        );
    });
});
