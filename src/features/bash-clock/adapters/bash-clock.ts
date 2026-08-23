/**
 * Wall-clock finish time beside pi's shell duration line.
 *
 * Pi builds the `Took 1.2s` line inside its own bash renderer and exposes no
 * configuration for it, so the tool is re-registered with the built-in
 * definition kept intact and only the finished row amended afterwards.
 */

import {
    type AgentToolResult,
    type BashToolDetails,
    createBashToolDefinition,
    type ExtensionAPI,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import { Container, Text } from "@earendil-works/pi-tui";

import { formatClockTime } from "../../../shared/domain/format.ts";
import { getAutoModeController } from "../../automode/adapters/index.ts";

const FINISHED_LABEL = "Finished at";

/** Row-local cache so redraws keep the time the call actually finished. */
type ClockState = { finishedAt?: string };

/** `Text` keeps its content private in pi-tui's types; the renderer's own string is the only handle. */
function asRenderedText(component: Text): string {
    return (component as unknown as { text: string }).text;
}

/**
 * Append the reviewer and finish time to a rendered bash row. Leaves rows without
 * a duration line alone.
 */
export function stampFinishedAt(
    component: unknown,
    theme: Theme,
    state: ClockState,
    reviewer?: string,
): void {
    if (!(component instanceof Container)) return;
    const last = component.children.at(-1);
    if (!(last instanceof Text)) return;
    const timer = asRenderedText(last);
    if (!timer.includes("Took ") || timer.includes(FINISHED_LABEL)) return;
    state.finishedAt ??= formatClockTime(new Date());
    const reviewed =
        reviewer === undefined ? "" : ` · ${theme.fg("muted", `Reviewed by ${reviewer}`)}`;
    last.setText(
        `${timer}${reviewed} · ${theme.fg("muted", `${FINISHED_LABEL} ${state.finishedAt}`)}`,
    );
}

export default function registerBashClock(pi: ExtensionAPI): void {
    const bash = createBashToolDefinition(process.cwd());
    const renderBashResult = bash.renderResult;
    if (!renderBashResult) throw new Error("Built-in bash renderer unavailable");

    pi.registerTool({
        ...bash,
        renderResult(result, options, theme, context) {
            const component = renderBashResult(
                result as AgentToolResult<BashToolDetails | undefined>,
                options,
                theme,
                context,
            );
            if (!options.isPartial)
                stampFinishedAt(
                    component,
                    theme,
                    context.state as unknown as ClockState,
                    getAutoModeController(pi)?.reviewerFor(context.toolCallId),
                );
            return component;
        },
    });
}
