/**
 * /usage - Usage statistics dashboard
 *
 * Adapted from @tmustier/pi-usage-extension (MIT).
 *
 * MIT License
 * Copyright (c) 2026 Thomas Mustier
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 *
 * Shows an inline view with usage stats grouped by provider.
 * - Tab cycles through Today, This Week, Last Week, and All Time
 * - Arrow keys navigate providers
 * - Enter expands/collapses to show models
 */

import {
    DynamicBorder,
    type ExtensionAPI,
    type ExtensionCommandContext,
    type Theme,
} from "@earendil-works/pi-coding-agent";
import {
    CancellableLoader,
    Container,
    matchesKey,
    Spacer,
    truncateToWidth,
    visibleWidth,
    wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import {
    formatCacheHitPercent,
    formatUsageCost as formatCost,
    formatInsightPercent,
    formatUsageNumber as formatNumber,
    formatUsageTokens as formatTokens,
} from "../domain/usage-format.ts";
import type { BaseStats, UsageData, UsageTab } from "../domain/usage-stats.ts";
import { collectUsageData } from "../infra/usage-stats.ts";

// =============================================================================
// Types
// =============================================================================

type TabName = UsageTab;
type ViewMode = "table" | "insights";

// =============================================================================
// Column Configuration
// =============================================================================

interface DataColumn {
    label: string;
    width: number;
    dimmed?: boolean;
    getValue: (stats: BaseStats & { sessions: Set<string> | number }) => string;
}

interface TableLayoutCandidate {
    columns: DataColumn[];
    minNameWidth: number;
    compact?: boolean;
}

interface TableLayout {
    columns: DataColumn[];
    nameWidth: number;
    tableWidth: number;
    compact: boolean;
}

const MAX_NAME_COL_WIDTH = 26;

const SESSIONS_COLUMN: DataColumn = {
    label: "Sessions",
    width: 9,
    getValue: (s) => formatNumber(typeof s.sessions === "number" ? s.sessions : s.sessions.size),
};

const MSGS_COLUMN: DataColumn = {
    label: "Msgs",
    width: 9,
    getValue: (s) => formatNumber(s.messages),
};

const COST_COLUMN: DataColumn = {
    label: "Cost",
    width: 9,
    getValue: (s) => formatCost(s.cost),
};

const TOKENS_COLUMN: DataColumn = {
    label: "Tokens",
    width: 9,
    getValue: (s) => formatTokens(s.tokens.total),
};

const INPUT_COLUMN: DataColumn = {
    label: "↑In",
    width: 8,
    dimmed: true,
    // Include cacheWrite so this reflects fresh input tokens sent this turn,
    // even for providers like Anthropic that split cached prompt creation out
    // from the regular input token count.
    getValue: (s) => formatTokens(s.tokens.input + s.tokens.cacheWrite),
};

const OUTPUT_COLUMN: DataColumn = {
    label: "↓Out",
    width: 8,
    dimmed: true,
    getValue: (s) => formatTokens(s.tokens.output),
};

const CACHE_COLUMN: DataColumn = {
    label: "Cache",
    width: 8,
    dimmed: true,
    getValue: (s) => formatTokens(s.tokens.cacheRead + s.tokens.cacheWrite),
};

const CACHE_HIT_COLUMN: DataColumn = {
    label: "Hit%",
    width: 7,
    dimmed: true,
    getValue: (s) => formatCacheHitPercent(s.tokens),
};

const FULL_DATA_COLUMNS: DataColumn[] = [
    SESSIONS_COLUMN,
    MSGS_COLUMN,
    COST_COLUMN,
    TOKENS_COLUMN,
    INPUT_COLUMN,
    OUTPUT_COLUMN,
    CACHE_COLUMN,
    CACHE_HIT_COLUMN,
];

const TABLE_LAYOUTS: TableLayoutCandidate[] = [
    { columns: FULL_DATA_COLUMNS, minNameWidth: MAX_NAME_COL_WIDTH },
    {
        columns: [SESSIONS_COLUMN, MSGS_COLUMN, COST_COLUMN, TOKENS_COLUMN],
        minNameWidth: 14,
        compact: true,
    },
    { columns: [SESSIONS_COLUMN, COST_COLUMN, TOKENS_COLUMN], minNameWidth: 12, compact: true },
    { columns: [COST_COLUMN, TOKENS_COLUMN], minNameWidth: 10, compact: true },
    { columns: [COST_COLUMN], minNameWidth: 8, compact: true },
];

function padLeft(s: string, len: number): string {
    const vis = visibleWidth(s);
    if (vis >= len) return s;
    return " ".repeat(len - vis) + s;
}

function padRight(s: string, len: number): string {
    const vis = visibleWidth(s);
    if (vis >= len) return s;
    return s + " ".repeat(len - vis);
}

function sumColumnWidths(columns: DataColumn[]): number {
    return columns.reduce((sum, col) => sum + col.width, 0);
}

function fitCell(s: string, len: number, align: "left" | "right" = "left"): string {
    if (len <= 0) return "";
    const truncated = truncateToWidth(s, len);
    return align === "right" ? padLeft(truncated, len) : padRight(truncated, len);
}

function clampLines(lines: readonly string[], width: number): string[] {
    return lines.map((line) => truncateToWidth(line, Math.max(width, 0)));
}

function pickFittingText(width: number, variants: string[]): string {
    for (const variant of variants) {
        if (visibleWidth(variant) <= width) return variant;
    }
    return variants[variants.length - 1] || "";
}

function getTableLayout(width: number): TableLayout {
    const safeWidth = Math.max(width, 0);

    for (const candidate of TABLE_LAYOUTS) {
        const columnsWidth = sumColumnWidths(candidate.columns);
        const nameWidth = Math.min(MAX_NAME_COL_WIDTH, Math.max(safeWidth - columnsWidth, 0));
        if (nameWidth >= candidate.minNameWidth) {
            return {
                columns: candidate.columns,
                nameWidth,
                tableWidth: nameWidth + columnsWidth,
                compact: candidate.compact ?? false,
            };
        }
    }

    const fallback = TABLE_LAYOUTS.at(-1);
    if (!fallback) throw new Error("At least one table layout is required");
    const fallbackColumnsWidth = sumColumnWidths(fallback.columns);
    const fallbackNameWidth = Math.min(
        MAX_NAME_COL_WIDTH,
        Math.max(safeWidth - fallbackColumnsWidth, 0),
    );
    return {
        columns: fallback.columns,
        nameWidth: fallbackNameWidth,
        tableWidth: fallbackNameWidth + fallbackColumnsWidth,
        compact: fallback.compact ?? false,
    };
}

// =============================================================================
// Component
// =============================================================================

const EXPANDED_ICON = "\uf107"; // nf-fa-angle_down
const COLLAPSED_ICON = "\uf105"; // nf-fa-angle_right

const TAB_LABELS: Record<TabName, string> = {
    today: "Today",
    thisWeek: "This Week",
    lastWeek: "Last Week",
    allTime: "All Time",
};

const TAB_ORDER: TabName[] = ["today", "thisWeek", "lastWeek", "allTime"];

class UsageComponent {
    private activeTab: TabName = "allTime";
    private viewMode: ViewMode = "table";
    private data: UsageData;
    private selectedIndex = 0;
    private expanded = new Set<string>();
    private providerOrder: string[] = [];
    private theme: Theme;
    private requestRender: () => void;
    private done: () => void;

    constructor(theme: Theme, data: UsageData, requestRender: () => void, done: () => void) {
        this.theme = theme;
        this.requestRender = requestRender;
        this.done = done;
        this.data = data;
        this.updateProviderOrder();
    }

    private updateProviderOrder(): void {
        const stats = this.data[this.activeTab];
        this.providerOrder = Array.from(stats.providers.entries())
            .sort((a, b) => b[1].cost - a[1].cost)
            .map(([name]) => name);
        this.selectedIndex = Math.min(
            this.selectedIndex,
            Math.max(0, this.providerOrder.length - 1),
        );
    }

    handleInput(data: string): void {
        if (matchesKey(data, "escape") || matchesKey(data, "q")) {
            this.done();
            return;
        }

        if (matchesKey(data, "v")) {
            this.viewMode = this.viewMode === "table" ? "insights" : "table";
            this.requestRender();
            return;
        }

        if (matchesKey(data, "tab") || matchesKey(data, "right")) {
            const idx = TAB_ORDER.indexOf(this.activeTab);
            const nextTab = TAB_ORDER[(idx + 1) % TAB_ORDER.length];
            if (!nextTab) return;
            this.activeTab = nextTab;
            this.updateProviderOrder();
            this.requestRender();
        } else if (matchesKey(data, "shift+tab") || matchesKey(data, "left")) {
            const idx = TAB_ORDER.indexOf(this.activeTab);
            const nextTab = TAB_ORDER[(idx - 1 + TAB_ORDER.length) % TAB_ORDER.length];
            if (!nextTab) return;
            this.activeTab = nextTab;
            this.updateProviderOrder();
            this.requestRender();
        } else if (this.viewMode === "table" && matchesKey(data, "up")) {
            if (this.selectedIndex > 0) {
                this.selectedIndex--;
                this.requestRender();
            }
        } else if (this.viewMode === "table" && matchesKey(data, "down")) {
            if (this.selectedIndex < this.providerOrder.length - 1) {
                this.selectedIndex++;
                this.requestRender();
            }
        } else if (
            this.viewMode === "table" &&
            (matchesKey(data, "enter") || matchesKey(data, "space"))
        ) {
            const provider = this.providerOrder[this.selectedIndex];
            if (provider) {
                if (this.expanded.has(provider)) {
                    this.expanded.delete(provider);
                } else {
                    this.expanded.add(provider);
                }
                this.requestRender();
            }
        }
    }

    // -------------------------------------------------------------------------
    // Render Methods
    // -------------------------------------------------------------------------

    render(width: number): string[] {
        if (this.viewMode === "insights") {
            return clampLines(
                [
                    ...this.renderTitle(),
                    ...this.renderTabs(width, getTableLayout(width)),
                    ...this.renderInsights(width),
                    ...this.renderHelp(width),
                ],
                width,
            );
        }

        const layout = getTableLayout(width);
        return clampLines(
            [
                ...this.renderTitle(),
                ...this.renderTabs(width, layout),
                ...this.renderHeader(layout),
                ...this.renderRows(layout),
                ...this.renderTotals(layout),
                ...this.renderFormulaNote(width),
                ...this.renderHelp(width),
            ],
            width,
        );
    }

    private renderTitle(): string[] {
        const th = this.theme;
        const label = this.viewMode === "insights" ? "Usage Insights" : "Usage Statistics";
        return [th.fg("accent", th.bold(label)), ""];
    }

    private renderInsights(width: number): string[] {
        const th = this.theme;
        const stats = this.data[this.activeTab];
        const { insights } = stats.insights;
        const hasMessages = stats.totals.messages > 0;
        const hasCost = stats.totals.cost > 0;
        const lines: string[] = [];

        lines.push("What's contributing to your cost?");
        lines.push(th.fg("dim", "Approximate, based on local sessions on this machine."));
        lines.push("");
        const note = `${TAB_LABELS[this.activeTab]} · weighted by cost (USD) · these overlap and can sum to >100%`;
        lines.push(th.fg("dim", note));
        lines.push("");

        if (!hasMessages) {
            lines.push(th.fg("dim", "  No usage recorded for this period."));
            lines.push("");
            return lines;
        }
        if (!hasCost) {
            lines.push(th.fg("dim", "  No cost data recorded for this period."));
            lines.push("");
            return lines;
        }
        if (insights.length === 0) {
            lines.push(th.fg("dim", "  No insights above 1% for this period."));
            lines.push("");
            return lines;
        }

        const indent = "     ";
        const adviceWidth = Math.max(width - indent.length, 30);

        for (const insight of insights) {
            const pct = th.fg("accent", th.bold(formatInsightPercent(insight.percent)));
            lines.push(`${pct} ${insight.headline}`);
            for (const wrapped of wrapTextWithAnsi(insight.advice, adviceWidth)) {
                lines.push(`${indent}${th.fg("dim", wrapped)}`);
            }
            lines.push("");
        }

        return lines;
    }

    private renderTabs(width: number, layout: TableLayout): string[] {
        const th = this.theme;
        const fullTabs = TAB_ORDER.map((tab) => {
            const label = TAB_LABELS[tab];
            return tab === this.activeTab
                ? th.fg("accent", `[${label}]`)
                : th.fg("dim", ` ${label} `);
        }).join("  ");

        const activeTabOnly = th.fg("accent", `[${TAB_LABELS[this.activeTab]}]`);
        const tabLine = pickFittingText(width, [
            fullTabs,
            `${activeTabOnly}  ${th.fg("dim", "[Tab/←→]")}`,
            activeTabOnly,
        ]);

        // Compact-note only applies to the table view — it's meaningless for insights.
        const infoLines =
            this.viewMode === "table" && layout.compact
                ? wrapTextWithAnsi(
                      th.fg("dim", "Compact view. Widen the terminal for more columns."),
                      Math.max(width, 1),
                  )
                : [];

        return [tabLine, ...infoLines, ""];
    }

    private renderHeader(layout: TableLayout): string[] {
        const th = this.theme;

        let headerLine = fitCell("Provider / Model", layout.nameWidth);
        for (const col of layout.columns) {
            const label = fitCell(col.label, col.width, "right");
            headerLine += col.dimmed ? th.fg("dim", label) : label;
        }

        return [th.fg("muted", headerLine), th.fg("border", "─".repeat(layout.tableWidth))];
    }

    private renderDataRow(
        name: string,
        stats: BaseStats & { sessions: Set<string> | number },
        layout: TableLayout,
        options: { indent?: number; selected?: boolean; dimAll?: boolean; prefix?: string } = {},
    ): string {
        const th = this.theme;
        const { indent = 0, selected = false, dimAll = false, prefix } = options;

        const rawPrefix = prefix ?? " ".repeat(indent);
        const safePrefix =
            layout.nameWidth > 0 ? truncateToWidth(rawPrefix, layout.nameWidth, "") : "";
        const prefixWidth = visibleWidth(safePrefix);
        const innerNameWidth = Math.max(layout.nameWidth - prefixWidth, 0);
        const truncName = innerNameWidth > 0 ? truncateToWidth(name, innerNameWidth) : "";
        const styledName = selected
            ? th.fg("accent", truncName)
            : dimAll
              ? th.fg("dim", truncName)
              : truncName;

        let row = safePrefix + (innerNameWidth > 0 ? padRight(styledName, innerNameWidth) : "");

        for (const col of layout.columns) {
            const value = fitCell(col.getValue(stats), col.width, "right");
            const shouldDim = col.dimmed || dimAll;
            row += shouldDim ? th.fg("dim", value) : value;
        }

        return row;
    }

    private renderRows(layout: TableLayout): string[] {
        const th = this.theme;
        const stats = this.data[this.activeTab];
        const lines: string[] = [];

        if (this.providerOrder.length === 0) {
            lines.push(th.fg("dim", "  No usage data for this period"));
            return lines;
        }

        for (const [i, providerName] of this.providerOrder.entries()) {
            const providerStats = stats.providers.get(providerName);
            if (!providerStats) continue;
            const isSelected = i === this.selectedIndex;
            const isExpanded = this.expanded.has(providerName);
            const arrow = isExpanded ? EXPANDED_ICON : COLLAPSED_ICON;
            const prefix = isSelected ? th.fg("accent", `${arrow}  `) : th.fg("dim", `${arrow}  `);

            lines.push(
                this.renderDataRow(providerName, providerStats, layout, {
                    selected: isSelected,
                    prefix,
                }),
            );

            if (isExpanded) {
                const models = Array.from(providerStats.models.entries()).sort(
                    (a, b) => b[1].cost - a[1].cost,
                );

                for (const [modelName, modelStats] of models) {
                    lines.push(
                        this.renderDataRow(modelName, modelStats, layout, {
                            indent: 4,
                            dimAll: true,
                        }),
                    );
                }
            }
        }

        return lines;
    }

    private renderTotals(layout: TableLayout): string[] {
        const th = this.theme;
        const stats = this.data[this.activeTab];

        let totalRow = fitCell(th.bold("Total"), layout.nameWidth);
        for (const col of layout.columns) {
            const value = fitCell(col.getValue(stats.totals), col.width, "right");
            totalRow += col.dimmed ? th.fg("dim", value) : value;
        }

        return [th.fg("border", "─".repeat(layout.tableWidth)), totalRow, ""];
    }

    private renderFormulaNote(width: number): string[] {
        const line = pickFittingText(width, [
            "Tokens = Input + Output + CacheWrite  ·  ↑In = Input + CacheWrite  (as of 0.2.0)",
            "Tokens = In + Out + CacheWrite  ·  ↑In = In + CacheWrite  (v0.2.0+)",
            "Tokens & ↑In include CacheWrite (v0.2.0+)",
            "Incl. CacheWrite (v0.2.0+)",
        ]);
        return [this.theme.fg("dim", line), ""];
    }

    private renderHelp(width: number): string[] {
        const variants =
            this.viewMode === "insights"
                ? [
                      "[Tab/←→] period  [v] table  [q] close",
                      "[Tab] period  [v] table  [q] close",
                      "[v] table  [q] close",
                      "[q] close",
                  ]
                : [
                      "[Tab/←→] period  [↑↓] select  [Enter] expand  [v] insights  [q] close",
                      "[Tab] period  [↑↓] select  [Enter] expand  [v] insights  [q] close",
                      "[↑↓] select  [Enter] expand  [v] insights  [q] close",
                      "[↑↓] select  [v] insights  [q] close",
                      "[↑↓] select  [q] close",
                      "[q] close",
                  ];
        const line = pickFittingText(width, variants);
        return [this.theme.fg("dim", line)];
    }

    invalidate(): void {}
    dispose(): void {}
}

// =============================================================================
// Extension Entry Point
// =============================================================================

export default function registerUsageDashboard(pi: ExtensionAPI): void {
    pi.registerCommand("usage", {
        description: "Show usage statistics dashboard",
        handler: async (_args: string, ctx: ExtensionCommandContext) => {
            if (!ctx.hasUI) {
                return;
            }

            const data = await ctx.ui.custom<UsageData | null>((tui, theme, _kb, done) => {
                const loader = new CancellableLoader(
                    tui,
                    (s: string) => theme.fg("accent", s),
                    (s: string) => theme.fg("muted", s),
                    "Loading Usage...",
                );
                let finished = false;
                const finish = (value: UsageData | null) => {
                    if (finished) return;
                    finished = true;
                    loader.dispose();
                    done(value);
                };

                loader.onAbort = () => finish(null);

                collectUsageData(loader.signal)
                    .then(finish)
                    .catch(() => finish(null));

                return loader;
            });

            if (!data) {
                return;
            }

            await ctx.ui.custom<void>((tui, theme, _kb, done) => {
                const container = new Container();

                // Top border
                container.addChild(new Spacer(1));
                container.addChild(new DynamicBorder((s: string) => theme.fg("border", s)));
                container.addChild(new Spacer(1));

                const usage = new UsageComponent(
                    theme,
                    data,
                    () => tui.requestRender(),
                    () => done(),
                );

                return {
                    render: (w: number) => {
                        const borderLines = clampLines(container.render(w), w);
                        const usageLines = usage.render(w);
                        const bottomBorder = theme.fg("border", "─".repeat(w));
                        return clampLines([...borderLines, ...usageLines, "", bottomBorder], w);
                    },
                    invalidate: () => container.invalidate(),
                    handleInput: (input: string) => usage.handleInput(input),
                    dispose: () => {},
                };
            });
        },
    });
}
