/**
 * TypeBox schema for the `pidev.json` settings shape.
 *
 * The static types are derived from this schema so the generated editor schema
 * cannot drift from the loader's contract.
 */

import { type Static, Type } from "typebox";

import { BASH_GATE_REDIRECT_RULES, BASH_SHELL_CONSTRUCTS } from "../domain/bash.ts";
import { PERMISSION_EFFECTS, PERMISSION_MODES } from "../domain/permissions.ts";

export const NOTIFICATION_MODES = ["off", "bell", "desktop", "both"] as const;
export type NotificationMode = (typeof NOTIFICATION_MODES)[number];

export const ROUTING_THINKING_LEVELS = [
    "off",
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const;
export type RoutingThinkingLevel = (typeof ROUTING_THINKING_LEVELS)[number];

export const AUTO_MODE_THINKING_LEVELS = [
    "minimal",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
] as const;
export type AutoModeThinkingLevel = (typeof AUTO_MODE_THINKING_LEVELS)[number];

const ROUTING_ROLES = ["fast", "base", "escalated", "deep", "draft"] as const;
export type RoutingRole = (typeof ROUTING_ROLES)[number];

const SCHEMA_EXTENSION_NAMES = [
    "secretGuard",
    "read",
    "edit",
    "search",
    "web",
    "prGuard",
    "shellPreference",
    "toolPreference",
    "autoMode",
    "permissions",
    "rtk",
    "graphify",
    "promptSlim",
    "todo",
    "routing",
    "autoCompact",
    "caveman",
    "ponytail",
    "help",
    "commitSign",
    "checkpoints",
    "promptNormalization",
    "atMentionContext",
    "inlineReferences",
    "sessionTracker",
    "subagents",
    "question",
    "timer",
    "workingIndicator",
    "notifications",
    "tokenCount",
    "bashClock",
    "turnUsage",
    "usageDashboard",
    "fileMention",
    "markdownViewer",
    "statusline",
    "paste",
    "vim",
    "tmuxFocusCursor",
    "lazyTools",
    "contextAudit",
] as const;

const NotificationModeSchema = Type.Enum(NOTIFICATION_MODES);
const AutoModeThinkingSchema = Type.Enum(AUTO_MODE_THINKING_LEVELS);
const RoutingThinkingSchema = Type.Enum(ROUTING_THINKING_LEVELS);
const PermissionDecisionSchema = Type.Union([
    Type.Literal("allow"),
    Type.Literal("ask"),
    Type.Literal("deny"),
]);
const PermissionEffectSchema = Type.Enum(PERMISSION_EFFECTS);

const OneOrManyStringSchema = Type.Union([Type.String(), Type.Array(Type.String())]);
const StringArraySchema = Type.Array(Type.String());

const BashGateRuleSchema = Type.Object({
    id: Type.Optional(Type.String({ description: "Internal authorization identifier." })),
    cmd: Type.Optional(OneOrManyStringSchema),
    subcommands: Type.Optional(OneOrManyStringSchema),
    args: Type.Optional(StringArraySchema),
    flagAny: Type.Optional(OneOrManyStringSchema),
    clusteredShortFlags: Type.Optional(Type.Boolean()),
    redirects: Type.Optional(Type.Enum(BASH_GATE_REDIRECT_RULES)),
    constructAny: Type.Optional(
        Type.Union([
            Type.Enum(BASH_SHELL_CONSTRUCTS),
            Type.Array(Type.Enum(BASH_SHELL_CONSTRUCTS)),
        ]),
    ),
    sessionScope: Type.Optional(
        Type.Enum(["rule", "command", "command-names", "expression"] as const),
    ),
    reason: Type.Optional(Type.String()),
    effects: Type.Optional(Type.Array(PermissionEffectSchema)),
    ambiguous: Type.Optional(Type.Boolean()),
});

const BashGateSchema = Type.Object({
    rules: Type.Optional(
        Type.Array(BashGateRuleSchema, {
            description:
                "Extra protected rules added to built-in destructive-command protections. Project values may only make policy stricter.",
        }),
    ),
    allowRules: Type.Optional(
        Type.Array(BashGateRuleSchema, {
            description: "Extra routine commands trusted by global configuration.",
        }),
    ),
});

const PermissionEffectsSchema = Type.Object(
    Object.fromEntries(
        PERMISSION_EFFECTS.map((effect) => [effect, Type.Optional(PermissionDecisionSchema)]),
    ),
    { description: "Per-effect decision overrides." },
);

const PermissionSchema = Type.Object({
    mode: Type.Optional(Type.Enum(PERMISSION_MODES)),
    effects: Type.Optional(PermissionEffectsSchema),
    allowedDomains: Type.Optional(
        Type.Array(Type.String(), {
            description:
                "Global web_read allowlist. Exact hosts or leading wildcards such as *.example.com for the apex and subdomains. Project values are ignored.",
        }),
    ),
    mcp: Type.Optional(
        Type.Record(
            Type.String(),
            Type.Record(Type.String(), Type.Enum(["read", "write"] as const)),
            {
                description:
                    "Global MCP tool classification by server and tool name. Unclassified tools are denied. Project values are ignored.",
            },
        ),
    ),
});

const RoutingModelConfigSchema = Type.Object({
    model: Type.String({ minLength: 1, description: "Existing models.json id, or provider/id." }),
    thinkingLevel: Type.Optional(RoutingThinkingSchema),
});

const RoutingModelSettingSchema = Type.Union([Type.String(), RoutingModelConfigSchema]);
const RoutingModelPoolSchema = Type.Union([
    RoutingModelSettingSchema,
    Type.Array(RoutingModelSettingSchema),
]);

const RoutingPresetSchema = Type.Object({
    fast: Type.Optional(RoutingModelPoolSchema),
    base: Type.Optional(RoutingModelPoolSchema),
    escalated: Type.Optional(RoutingModelPoolSchema),
    deep: Type.Optional(RoutingModelPoolSchema),
    draft: Type.Optional(RoutingModelPoolSchema),
});

const RoutingSchema = Type.Object({
    defaultPreset: Type.Optional(Type.String()),
    presets: Type.Optional(
        Type.Record(Type.String(), RoutingPresetSchema, {
            description: "Named model sets available through /routing-preset.",
        }),
    ),
});

const AutoModeSchema = Type.Object({
    model: Type.Optional(
        Type.String({
            description: "Reviewer model as provider/id or model id. Defaults to the active model.",
        }),
    ),
    thinking: Type.Optional(AutoModeThinkingSchema),
    policy: Type.Optional(Type.String()),
});

const ChannelSchema = Type.Integer({ minimum: 0, maximum: 255 });
const PaletteColourSchema = Type.Object({
    rgb: Type.Tuple([ChannelSchema, ChannelSchema, ChannelSchema]),
    ansi256: ChannelSchema,
});

const StatuslinePaletteSchema = Type.Object({
    outer: Type.Optional(PaletteColourSchema),
    inner: Type.Optional(PaletteColourSchema),
});

export const PiDevConfigSchema = Type.Object({
    $schema: Type.Optional(
        Type.String({
            description: "Editor JSON Schema location. Does not affect runtime settings.",
        }),
    ),
    disable: Type.Optional(
        Type.Array(Type.Enum(SCHEMA_EXTENSION_NAMES), {
            description:
                "Extension names to skip. Global and project lists are unioned; see features/registry.ts.",
        }),
    ),
    vim: Type.Optional(
        Type.Object({
            enabled: Type.Optional(
                Type.Boolean({ description: "Modal vim editor (normal/insert). Off by default." }),
            ),
        }),
    ),
    tmuxFocusCursor: Type.Optional(
        Type.Object({
            enabled: Type.Optional(
                Type.Boolean({
                    description: "Hide the editor cursor while its tmux pane is unfocused.",
                }),
            ),
        }),
    ),
    promptSlim: Type.Optional(
        Type.Object({
            enabled: Type.Optional(
                Type.Boolean({
                    description:
                        "Omit generic Pi documentation guidance except during explicit Pi-help turns.",
                }),
            ),
        }),
    ),
    statusline: Type.Optional(
        Type.Object({
            command: Type.Optional(
                Type.String({
                    description:
                        "Optional shell command whose stdout is appended as an extra status-line row.",
                }),
            ),
            palettes: Type.Optional(
                Type.Record(Type.String(), StatuslinePaletteSchema, {
                    description:
                        "Per-Pi-theme pill backgrounds. Unknown or malformed palettes fall back to theme tokens.",
                }),
            ),
        }),
    ),
    sessionTracker: Type.Optional(
        Type.Object({
            needsInputModel: Type.Optional(
                Type.String({
                    description:
                        "Small model used to classify required input. Defaults to the default preset's draft model.",
                }),
            ),
        }),
    ),
    timer: Type.Optional(
        Type.Object({
            enabled: Type.Optional(Type.Boolean({ description: "On by default." })),
            workingVerbs: Type.Optional(
                Type.Union([
                    Type.Array(Type.String(), {
                        description:
                            "Non-empty array replaces the built-in 200-verb rotation; false keeps plain Working text.",
                    }),
                    Type.Literal(false),
                ]),
            ),
        }),
    ),
    web: Type.Optional(
        Type.Object({
            search: Type.Optional(
                Type.Object({
                    limit: Type.Optional(Type.Integer({ minimum: 1 })),
                }),
            ),
            read: Type.Optional(
                Type.Object({
                    maxTokens: Type.Optional(Type.Integer({ minimum: 1 })),
                    maxResponseBytes: Type.Optional(Type.Integer({ minimum: 1 })),
                    timeoutMs: Type.Optional(Type.Integer({ minimum: 1 })),
                }),
            ),
        }),
    ),
    read: Type.Optional(
        Type.Object({
            grepGateKb: Type.Optional(
                Type.Integer({
                    minimum: 0,
                    description:
                        "Redirect an unbounded read larger than this many KB to grep first. 0 disables.",
                }),
            ),
            grepGateBypass: Type.Optional(
                Type.Array(Type.String(), {
                    description: "File extensions that skip the grep gate.",
                }),
            ),
        }),
    ),
    commitSign: Type.Optional(
        Type.Object({
            mode: Type.Optional(
                Type.Union([Type.Literal("warn"), Type.Literal("confirm"), Type.Literal("block")]),
            ),
            minTimeoutSec: Type.Optional(Type.Number({ minimum: 0 })),
        }),
    ),
    bashGate: Type.Optional(BashGateSchema),
    permissions: Type.Optional(PermissionSchema),
    autoMode: Type.Optional(AutoModeSchema),
    graphify: Type.Optional(
        Type.Object({
            enabled: Type.Optional(Type.Boolean()),
        }),
    ),
    notifications: Type.Optional(
        Type.Object({
            mode: Type.Optional(NotificationModeSchema),
        }),
    ),
    checkpoints: Type.Optional(
        Type.Object({
            enabled: Type.Optional(Type.Boolean()),
        }),
    ),
    subagents: Type.Optional(
        Type.Record(
            Type.String(),
            Type.Object({
                model: Type.Optional(Type.String()),
            }),
        ),
    ),
    routing: Type.Optional(RoutingSchema),
    autoCompact: Type.Optional(
        Type.Object({
            enabled: Type.Optional(Type.Boolean()),
            minTokens: Type.Optional(Type.Number({ minimum: 0 })),
            softPercent: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
            softCeilingTokens: Type.Optional(Type.Number({ minimum: 0 })),
            hardPercent: Type.Optional(Type.Number({ minimum: 0, maximum: 1 })),
            hardCeilingTokens: Type.Optional(Type.Number({ minimum: 0 })),
            minTurnsSinceCompaction: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
    ),
    secretGuard: Type.Optional(
        Type.Object({
            mode: Type.Optional(
                Type.Union([Type.Literal("off"), Type.Literal("warn"), Type.Literal("block")]),
            ),
            paths: Type.Optional(Type.Array(Type.String())),
            scrubFrom: Type.Optional(Type.Array(Type.String())),
            runSecretsDir: Type.Optional(Type.String()),
            minSecretLen: Type.Optional(Type.Integer({ minimum: 1 })),
        }),
    ),
});

export type PiDevConfig = Static<typeof PiDevConfigSchema>;
export type AutoModeConfig = NonNullable<PiDevConfig["autoMode"]>;
export type RoutingConfig = NonNullable<PiDevConfig["routing"]>;
export type RoutingPreset = NonNullable<NonNullable<PiDevConfig["routing"]>["presets"]>[string];
export type RoutingModelConfig = Static<typeof RoutingModelConfigSchema>;
export type RoutingModelSetting = Static<typeof RoutingModelSettingSchema>;
export type RoutingModelPool = Static<typeof RoutingModelPoolSchema>;
