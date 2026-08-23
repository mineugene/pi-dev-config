/**
 * Status line footer.
 *
 * Replaces pi's footer with one line that packs the things worth glancing at:
 *
 *   \ue0b6 provider \ue0b4 \ue0b6 model · thinking \ue0b4 <ctx>/<limit> (NN%) · ↑in ↓out ↺cache $cost \ue0b4      \ue0b6 sessions \ue0b6 name \ue0b4
 *
 * Adjoining segments share one Powerline transition wedge, as lualine does.
 * Backgrounds come from the active Pi theme. The used-context value turns yellow past 50k tokens and red past
 * 100k. Permission and Routing indicators use coloured text below. The Ponytail badge, Git branch, diff
 * counts, and project path are right-aligned on that line, Ponytail left of the branch badge.
 * An optional `statusline.command` from pidev.json is run after each turn and
 * shown as one of those status lines.
 * Adapted from pi-bites' footer.
 */

import { exec } from "node:child_process";
import { promisify } from "node:util";
import type {
    ExtensionAPI,
    ExtensionContext,
    Theme,
    ThemeColor,
} from "@earendil-works/pi-coding-agent";
import { type Component, truncateToWidth, visibleWidth } from "@earendil-works/pi-tui";
import { formatTokens } from "../../../shared/domain/format.ts";
import { finiteNumberOrZero } from "../../../shared/domain/number.ts";
import { isRecord } from "../../../shared/domain/record.ts";
import { ROUTING_MODEL_ENTRY } from "../../../shared/domain/routing.ts";
import type { PiDevConfig } from "../../../shared/infra/config.ts";

const execAsync = promisify(exec);
const PILL_LEFT = "\ue0b6";
const PILL_RIGHT = "\ue0b4";
const PILL_OVERHEAD = 4;
const PATH_ELLIPSIS_ICON = "\u2026";
const BRANCH_ICON = "\uf418";
const SESSION_ATTENTION_ICON = "\uf28b";
const SESSION_WORKING_ICON = "\uf192";
const SESSION_IDLE_ICON = "\uf058";
const STATS_FOREGROUND: ThemeColor = "toolOutput";
const ICON_GAP: Record<string, number> = {
    "\u{f0780}": 1,
    "\uf0e7": 1,
    "\uee15": 1,
    "\ued63": 1,
    "\uf418": 1,
};
const PROFILE_BACKGROUND: PaletteColour = {
    rgb: [187, 154, 247],
    ansi256: 183,
};
const PROFILE_FOREGROUND: PaletteColour = {
    rgb: [26, 27, 38],
    ansi256: 235,
};
const TOKYO_NIGHT_SESSION_BACKGROUND: PaletteColour = {
    rgb: [115, 218, 202],
    ansi256: 80,
};
const PRIORITY_BREAK = {
    importantOnly: 54,
    minimal: 86,
    less: 118,
} as const;
const RESET_FOREGROUND = "\x1b[39m";
const RESET_BACKGROUND = "\x1b[49m";

type ThemeBg = Parameters<Theme["getBgAnsi"]>[0];

interface PaletteColour {
    rgb: readonly [red: number, green: number, blue: number];
    ansi256: number;
}

type PillBackground = ThemeBg | PaletteColour;
type PillForeground = ThemeColor | PaletteColour;

interface StatuslinePalette {
    outer: PillBackground;
    inner: PillBackground;
}

interface TextSegment {
    foreground: PillForeground;
    text: string;
}

interface PillSegment extends TextSegment {
    background: PillBackground;
}

interface StatusModule {
    foreground: ThemeColor;
    text: string;
    icon?: string;
}

const OVERLAY_BACKGROUND: ThemeBg = "customMessageBg";
const SURFACE_BACKGROUND: ThemeBg = "selectedBg";

type FooterData = {
    getGitBranch(): string | null;
    getExtensionStatuses(): ReadonlyMap<string, string>;
    onBranchChange(callback: () => void): () => void;
};

interface UsageTotals {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    cost: number;
}

/** Sum token/cost usage across the session's assistant messages. */
function sessionUsage(ctx: ExtensionContext): UsageTotals {
    const totals: UsageTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0 };
    for (const entry of ctx.sessionManager.getEntries()) {
        if (entry.type !== "message" || entry.message.role !== "assistant") continue;
        const usage = entry.message.usage;
        if (!isRecord(usage)) continue;
        totals.input += finiteNumberOrZero(usage.input);
        totals.output += finiteNumberOrZero(usage.output);
        totals.cacheRead += finiteNumberOrZero(usage.cacheRead);
        totals.cacheWrite += finiteNumberOrZero(usage.cacheWrite);
        totals.cost += finiteNumberOrZero(isRecord(usage.cost) ? usage.cost.total : usage.cost);
    }
    return totals;
}

function formatUsage(usage: UsageTotals): string {
    return [
        `↑${formatTokens(usage.input)}`,
        `↓${formatTokens(usage.output)}`,
        `↺${formatTokens(usage.cacheRead)}`,
        `$${usage.cost.toFixed(3)}`,
    ].join(" ");
}

interface RoutedResponse {
    provider: string;
    model: string;
    thinkingLevel?: string;
}

function routedResponse(ctx: ExtensionContext): RoutedResponse | undefined {
    if (ctx.model?.api !== "pi-virtual") return undefined;
    for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
        if (entry.type === "message" && entry.message.role === "assistant") {
            const message = entry.message;
            if (message.stopReason === "error" || message.stopReason === "aborted") continue;
            if (!message.provider || !message.model) continue;
            return {
                provider: message.provider,
                model: message.model,
                ...(message.thinkingLevel ? { thinkingLevel: message.thinkingLevel } : {}),
            };
        }
        if (entry.type === "custom" && entry.customType === ROUTING_MODEL_ENTRY) {
            const data = entry.data as
                | { provider?: unknown; model?: unknown; thinkingLevel?: unknown }
                | undefined;
            if (typeof data?.provider !== "string" || typeof data.model !== "string") continue;
            return {
                provider: data.provider,
                model: data.model,
                ...(typeof data.thinkingLevel === "string"
                    ? { thinkingLevel: data.thinkingLevel }
                    : {}),
            };
        }
    }
    return undefined;
}

function thinkingLevel(ctx: ExtensionContext, routed = routedResponse(ctx)): string {
    if (routed?.thinkingLevel) return routed.thinkingLevel;
    for (const entry of [...ctx.sessionManager.getBranch()].reverse()) {
        if (entry.type === "thinking_level_change") return entry.thinkingLevel;
    }
    return "off";
}

function paletteAnsi(
    theme: Theme,
    colour: PaletteColour,
    layer: "foreground" | "background",
): string {
    const code = layer === "foreground" ? 38 : 48;
    if (theme.getColorMode() === "256color") return `\x1b[${code};5;${colour.ansi256}m`;
    const [red, green, blue] = colour.rgb;
    return `\x1b[${code};2;${red};${green};${blue}m`;
}

function backgroundAnsi(theme: Theme, background: PillBackground): string {
    return typeof background === "string"
        ? theme.getBgAnsi(background)
        : paletteAnsi(theme, background, "background");
}

function backgroundForegroundAnsi(theme: Theme, background: PillBackground): string {
    return typeof background === "string"
        ? theme.getBgAnsi(background).replace("[48;", "[38;")
        : paletteAnsi(theme, background, "foreground");
}

function isPaletteColour(value: unknown): value is PaletteColour {
    if (!isRecord(value) || !Array.isArray(value.rgb) || value.rgb.length !== 3) return false;
    return [...value.rgb, value.ansi256].every(
        (part) => typeof part === "number" && Number.isInteger(part) && part >= 0 && part <= 255,
    );
}

function statuslinePalette(config: PiDevConfig, theme: Theme): StatuslinePalette {
    const palette = theme.name ? config.statusline?.palettes?.[theme.name] : undefined;
    return {
        outer: isPaletteColour(palette?.outer) ? palette.outer : OVERLAY_BACKGROUND,
        inner: isPaletteColour(palette?.inner) ? palette.inner : SURFACE_BACKGROUND,
    };
}

function foregroundAnsi(theme: Theme, foreground: PillForeground): string {
    return typeof foreground === "string"
        ? theme.getFgAnsi(foreground)
        : paletteAnsi(theme, foreground, "foreground");
}

function shortSessionName(name: string): string {
    const characters = [...name];
    return characters.length >= 50 ? `${characters.slice(0, 47).join("")}…` : name;
}

function sessionNameForeground(theme: Theme): PillForeground {
    return theme.name === "tokyo-night" ? TOKYO_NIGHT_SESSION_BACKGROUND : "userMessageText";
}

function pillChain(
    theme: Theme,
    segments: readonly PillSegment[],
    transition = PILL_RIGHT,
): string {
    const first = segments[0];
    if (!first) return "";

    let output = `${RESET_BACKGROUND}${backgroundForegroundAnsi(theme, first.background)}${PILL_LEFT}`;
    for (const [index, segment] of segments.entries()) {
        const foreground = foregroundAnsi(theme, segment.foreground);
        output += `${backgroundAnsi(theme, segment.background)}${foreground} ${segment.text}${foreground} `;
        const next = segments[index + 1];
        if (next) {
            const [owner, behind] = transition === PILL_LEFT ? [next, segment] : [segment, next];
            output += `${backgroundAnsi(theme, behind.background)}${backgroundForegroundAnsi(theme, owner.background)}${transition}`;
        } else {
            output += `${RESET_BACKGROUND}${backgroundForegroundAnsi(theme, segment.background)}${PILL_RIGHT}${RESET_FOREGROUND}`;
        }
    }
    return output;
}

function iconGap(icon: string): number {
    return ICON_GAP[icon] ?? 0;
}

/** Render space-joined modules: each is 1-space padded, modules separated by 1 space, edges padded to 2. */
function renderStatusGroup(
    theme: Theme,
    modules: readonly StatusModule[],
    leadingEdge: boolean,
): string {
    if (modules.length === 0) return "";
    const parts = modules.map((module) => {
        const body = module.icon
            ? `${module.icon}${" ".repeat(iconGap(module.icon))}${module.text}`
            : module.text;
        return `${foregroundAnsi(theme, module.foreground)} ${body} `;
    });
    return `${RESET_BACKGROUND}${leadingEdge ? " " : ""}${parts.join(" ")} ${RESET_FOREGROUND}`;
}

function contextColour(tokens: number | null | undefined): ThemeColor {
    if (typeof tokens === "number" && tokens >= 100_000) return "error";
    if (typeof tokens === "number" && tokens >= 50_000) return "warning";
    return "dim";
}

function routingText(status: string | undefined, profile: string | undefined): string | undefined {
    if (!status) return undefined;
    const route = /^routing:\s*(.+)$/u.exec(status)?.[1];
    if (!route || !profile) return route;
    const separator = route.indexOf(" · ");
    return separator < 0
        ? `${route}(${profile})`
        : `${route.slice(0, separator)}(${profile})${route.slice(separator)}`;
}

function modelLabel(ctx: ExtensionContext, routed = routedResponse(ctx)): string {
    return routed?.model ?? ctx.model?.id ?? "no-model";
}

function projectRoot(cwd: string): string {
    const parts = cwd.split(/[\\/]/u).filter(Boolean);
    return parts.at(-1) ?? cwd;
}

function rightAlign(left: string, right: string, width: number): string {
    if (!right) return left;
    if (!left) return " ".repeat(Math.max(0, width - visibleWidth(right))) + right;
    const leftWidth = visibleWidth(left);
    const rightWidth = visibleWidth(right);
    if (leftWidth + 2 + rightWidth <= width) {
        return left + " ".repeat(width - leftWidth - rightWidth) + right;
    }
    return `${left}  ${right}`;
}

function buildFooterLine(
    ctx: ExtensionContext,
    footerData: FooterData,
    sessionName: string | undefined,
    width: number,
    theme: Theme,
    config: PiDevConfig,
): string {
    const usage = ctx.getContextUsage();
    const tokens = usage?.tokens;

    const contextTokens = tokens === null || tokens === undefined ? "?" : formatTokens(tokens);
    const limit = formatTokens(usage?.contextWindow ?? ctx.model?.contextWindow ?? 0);
    const percent = typeof usage?.percent === "number" ? `${usage.percent.toFixed(0)}%` : "?%";
    const palette = statuslinePalette(config, theme);
    const colouredContext = `${theme.getFgAnsi(contextColour(tokens))}${contextTokens}${theme.getFgAnsi(STATS_FOREGROUND)}/${limit} (${percent})`;
    const statuses = footerData.getExtensionStatuses();
    const routed = routedResponse(ctx);
    const identity = routed?.provider ?? ctx.model?.provider ?? "";
    const modelAndRoute = `${modelLabel(ctx, routed)} · ${thinkingLevel(ctx, routed)}`;
    const modelSegments: PillSegment[] = [
        { background: palette.outer, foreground: "accent", text: modelAndRoute },
    ];
    if (width >= PRIORITY_BREAK.less) {
        modelSegments.push({
            background: palette.inner,
            foreground: STATS_FOREGROUND,
            text: `${colouredContext} · ${formatUsage(sessionUsage(ctx))}`,
        });
    }
    const left = pillChain(theme, [
        ...(identity
            ? [{ background: PROFILE_BACKGROUND, foreground: PROFILE_FOREGROUND, text: identity }]
            : []),
        ...modelSegments,
    ]);

    const sessionStatus = statuses.get("session-tracker");
    const sessionCounts = sessionStatus ? compactSessionStatus(sessionStatus) : undefined;
    const cleanSessionName = sessionName?.replace(/[\r\n\t]+/gu, " ").trim();
    const rightSegments: PillSegment[] = [];
    if (sessionCounts) {
        rightSegments.push({
            background: palette.inner,
            foreground: STATS_FOREGROUND,
            text: sessionCountText(theme, sessionCounts),
        });
    }
    if (cleanSessionName) {
        rightSegments.push({
            background: palette.outer,
            foreground: sessionNameForeground(theme),
            text: shortSessionName(cleanSessionName),
        });
    }
    const right =
        width >= PRIORITY_BREAK.importantOnly && rightSegments.length > 0
            ? pillChain(theme, rightSegments, PILL_LEFT)
            : "";

    if (!right) return truncateToWidth(left, width, "…");
    const aligned = rightAlign(left, right, width);
    if (visibleWidth(aligned) <= width) return aligned;
    if (visibleWidth(left) + PILL_OVERHEAD + 2 < width) {
        const contentWidth = width - visibleWidth(left) - PILL_OVERHEAD - 2;
        const truncatedRight = truncateToWidth(right, contentWidth, "…");
        return rightAlign(left, truncatedRight, width);
    }
    return truncateToWidth(left, width, "…");
}

type SessionCountState = "attention" | "working" | "idle";

interface SessionCounts {
    state: SessionCountState;
    attention: number;
    working: number;
    total: number;
}

const SESSION_STATE_STYLES: Record<
    SessionCountState,
    { foreground: ThemeColor; icon: string; label: string }
> = {
    attention: { foreground: "error", icon: SESSION_ATTENTION_ICON, label: "attn" },
    working: { foreground: "accent", icon: SESSION_WORKING_ICON, label: "working" },
    idle: { foreground: "toolOutput", icon: SESSION_IDLE_ICON, label: "ready" },
};

function compactSessionStatus(status: string): SessionCounts | undefined {
    const match = /^π total (\d+) · !(\d+) · \?(\d+) · ▶(\d+)$/u.exec(status);
    if (!match) return undefined;
    const [, totalText, permissionText, inputText, workingText] = match;
    const attention = Number(permissionText) + Number(inputText);
    const working = Number(workingText);
    return {
        state: attention > 0 ? "attention" : working > 0 ? "working" : "idle",
        attention,
        working,
        // Idle sessions are counted only in the total, so parts need not sum to it.
        total: Number(totalText),
    };
}

function sessionCountText(theme: Theme, counts: SessionCounts): string {
    const style = SESSION_STATE_STYLES[counts.state];
    const attentionText = counts.attention > 0 ? `(${counts.attention}) ` : "";
    // Nerd Font icons draw wider than their single-cell width, so pad with an extra space.
    return `${theme.getFgAnsi(style.foreground)}${style.icon}  ${theme.getFgAnsi(STATS_FOREGROUND)}${attentionText}${counts.working}${theme.getFgAnsi("dim")}/${counts.total} ${theme.getFgAnsi(style.foreground)}${style.label}`;
}

function iconModule(foreground: ThemeColor, status: string): StatusModule {
    const [icon, ...rest] = status.split(/\s+/u).filter(Boolean);
    return { foreground, icon: icon ?? "", text: rest.join(" ") };
}

function permissionModule(status: string): StatusModule {
    const module = iconModule("borderAccent", status);
    const mode = module.text.replace(/\bbypass$/u, "yolo");
    return {
        ...module,
        foreground: mode === "yolo" ? "error" : mode === "auto" ? "warning" : "borderAccent",
        text: `permission mode: ${mode}`,
    };
}

function gitModules(ctx: ExtensionContext, footerData: FooterData, width: number): StatusModule[] {
    const statuses = footerData.getExtensionStatuses();
    const branch = footerData.getGitBranch();
    const gitStatus = statuses.get("statusline-git");
    const ponytail = statuses.get("ponytail")?.replace(/mode:\s*/u, "");
    const modules: StatusModule[] = [];
    if (ponytail && width >= PRIORITY_BREAK.less) {
        modules.push(iconModule("mdHeading", ponytail));
    }
    if (branch && width >= PRIORITY_BREAK.minimal) {
        modules.push({
            foreground: "toolOutput",
            icon: BRANCH_ICON,
            text: gitStatus ? `${branch} ${gitStatus}` : branch,
        });
    }
    if (width >= PRIORITY_BREAK.importantOnly) {
        modules.push({
            foreground: "toolOutput",
            icon: PATH_ELLIPSIS_ICON,
            text: `/${projectRoot(ctx.cwd)}`,
        });
    }
    return modules;
}

export function formatGitStatus(output: string): string | undefined {
    let added = 0;
    let modified = 0;
    let removed = 0;
    for (const line of output.split("\n")) {
        const status = line.slice(0, 2);
        if (!status.trim()) continue;
        if (status === "??" || status.includes("A")) added++;
        else if (status.includes("D")) removed++;
        else modified++;
    }
    const parts = [
        ...(added > 0 ? [`+${added}`] : []),
        ...(modified > 0 ? [`\u{f0992}${modified}`] : []),
        ...(removed > 0 ? [`-${removed}`] : []),
    ];
    return parts.length > 0 ? parts.join(" ") : undefined;
}

function extensionStatusLines(
    ctx: ExtensionContext,
    footerData: FooterData,
    width: number,
    theme: Theme,
): string[] {
    const statuses = footerData.getExtensionStatuses();
    const entries = Array.from(statuses.entries())
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, text]) => ({ key, text: text.replace(/[\r\n\t]+/g, " ").trim() }))
        .filter(({ text }) => Boolean(text));
    const statusOrder = [
        "session-tracker",
        "routing",
        "routing-profile",
        "statusline-git",
        "bash-gate-permissions",
        "ponytail",
        "graphify",
    ] as const;
    const profile = entries.find(({ key }) => key === "routing-profile")?.text;
    const routing = routingText(entries.find(({ key }) => key === "routing")?.text, profile);
    const permissions = entries
        .find(({ key }) => key === "bash-gate-permissions")
        ?.text.replace(/permissions:\s*/u, "");
    const indicators: StatusModule[] = [];
    if (permissions) indicators.push(permissionModule(permissions));
    if (routing && width >= PRIORITY_BREAK.importantOnly) {
        indicators.push({ foreground: "toolOutput", text: routing });
    }
    const indicatorLine = renderStatusGroup(theme, indicators, true);
    const gitLine = renderStatusGroup(theme, gitModules(ctx, footerData, width), false);
    const lines = [
        ...(indicatorLine || gitLine ? [rightAlign(indicatorLine, gitLine, width)] : []),
    ];
    lines.push(
        ...entries
            .filter(({ key }) => !statusOrder.includes(key as (typeof statusOrder)[number]))
            .map(({ text }) => text),
    );
    return lines.map((text) => truncateToWidth(text, width, "…"));
}

class StatusFooter implements Component {
    private unsubscribe: () => void;
    private ctx: ExtensionContext;
    private theme: Theme;
    private footerData: FooterData;
    private configRef: { current: PiDevConfig };

    constructor(
        ctx: ExtensionContext,
        theme: Theme,
        footerData: FooterData,
        configRef: { current: PiDevConfig },
        requestRender: () => void,
    ) {
        this.ctx = ctx;
        this.theme = theme;
        this.footerData = footerData;
        this.configRef = configRef;
        this.unsubscribe = footerData.onBranchChange(requestRender);
    }

    invalidate(): void {}

    dispose(): void {
        this.unsubscribe();
    }

    render(width: number): string[] {
        const config = this.configRef.current;
        const footer = buildFooterLine(
            this.ctx,
            this.footerData,
            this.ctx.sessionManager.getSessionName(),
            width,
            this.theme,
            config,
        );
        return [footer, ...extensionStatusLines(this.ctx, this.footerData, width, this.theme)];
    }
}

export default function registerStatusline(
    pi: ExtensionAPI,
    configRef: { current: PiDevConfig },
): void {
    async function refreshGitStatus(ctx: ExtensionContext): Promise<void> {
        try {
            const { stdout } = await execAsync("git status --porcelain=v1", { cwd: ctx.cwd });
            ctx.ui.setStatus("statusline-git", formatGitStatus(stdout));
        } catch {
            ctx.ui.setStatus("statusline-git", undefined);
        }
    }

    async function runStatusCommand(ctx: ExtensionContext): Promise<void> {
        const command = configRef.current.statusline?.command;
        if (!command) return;
        try {
            const { stdout } = await execAsync(command, { cwd: ctx.cwd });
            const output = stdout.trim();
            ctx.ui.setStatus(
                "pidev-statusline",
                output ? ctx.ui.theme.fg("dim", output) : undefined,
            );
        } catch (error) {
            const message =
                error instanceof Error ? (error.message.split("\n")[0] ?? "error") : "error";
            ctx.ui.setStatus("pidev-statusline", ctx.ui.theme.fg("error", message));
        }
    }

    pi.on("session_start", async (_event, ctx) => {
        ctx.ui.setFooter(
            (tui, theme, footerData) =>
                new StatusFooter(ctx, theme, footerData, configRef, () => tui.requestRender()),
        );
        await Promise.all([runStatusCommand(ctx), refreshGitStatus(ctx)]);
    });

    pi.on("agent_end", async (_event, ctx) => {
        await Promise.all([runStatusCommand(ctx), refreshGitStatus(ctx)]);
    });
}
