/**
 * pi-dev-config settings loader.
 *
 * Reads `pidev.json` from two places and merges them. Project values normally
 * override global values; permissions compose restrictively:
 *
 *   - Global:  $PI_CODING_AGENT_DIR/pidev.json  (default ~/.pi/agent/pidev.json)
 *   - Project: <cwd>/<CONFIG_DIR_NAME>/pidev.json  (default <cwd>/.pi/pidev.json)
 *
 * Every field is optional; a missing or malformed file is treated as empty so a
 * typo never takes the harness down. Most fields use the generic merge below;
 * security-sensitive permissions receive restrictive post-processing.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";

import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

import { mergePermissionConfigs, normalizePermissionConfig } from "../domain/permissions.ts";

import type {
    AutoModeConfig,
    AutoModeThinkingLevel,
    NotificationMode,
    PiDevConfig,
    RoutingConfig,
    RoutingModelConfig,
    RoutingModelPool,
    RoutingModelSetting,
    RoutingPreset,
    RoutingRole,
    RoutingThinkingLevel,
} from "./config-schema.ts";

export { NOTIFICATION_MODES } from "./config-schema.ts";
export type {
    AutoModeConfig,
    AutoModeThinkingLevel,
    NotificationMode,
    PiDevConfig,
    RoutingConfig,
    RoutingModelConfig,
    RoutingModelPool,
    RoutingModelSetting,
    RoutingPreset,
    RoutingRole,
    RoutingThinkingLevel,
};

export function defaultRoutingPresetName(
    config: RoutingConfig | undefined,
    activePresetName?: string,
): string | undefined {
    const active = activePresetName?.trim();
    if (active) return active;
    const configured = config?.defaultPreset?.trim();
    if (configured) return configured;
    return config?.presets?.default ? "default" : undefined;
}

export function defaultRoutingTargetSetting(
    config: RoutingConfig | undefined,
    role: RoutingRole,
    activePresetName?: string,
): RoutingModelPool | undefined {
    const name = defaultRoutingPresetName(config, activePresetName);
    const preset = name ? config?.presets?.[name] : undefined;
    if (!preset) return undefined;
    if (role === "base") return preset.base ?? preset.draft;
    if (role === "draft") return preset.draft ?? preset.base;
    return preset[role];
}

/** Extract the first configured model id from a setting or ordered pool. */
export function routingModelId(setting: RoutingModelPool | undefined): string | undefined {
    const first = Array.isArray(setting) ? setting[0] : setting;
    const model = typeof first === "string" ? first : first?.model;
    const trimmed = model?.trim();
    return trimmed || undefined;
}

/** The precise shape `JSON.parse` yields; the working type while merging config. */
type JsonValue = string | number | boolean | null | JsonValue[] | JsonObject;
interface JsonObject {
    readonly [key: string]: JsonValue;
}

function isJsonObject(value: JsonValue | undefined): value is JsonObject {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse a pidev.json to an object, or {} on a missing file, bad JSON, or non-object. */
function readJsonObject(path: string): JsonObject {
    try {
        const parsed = JSON.parse(readFileSync(path, "utf8")) as JsonValue;
        return isJsonObject(parsed) ? parsed : {};
    } catch {
        // Missing file or bad JSON: fall back to defaults.
        return {};
    }
}

/** Concatenate two lists, dropping values (by JSON identity) already present. */
function unionArrays(base: readonly JsonValue[], override: readonly JsonValue[]): JsonValue[] {
    const seen = new Set<string>();
    const merged: JsonValue[] = [];
    for (const item of [...base, ...override]) {
        const identity = JSON.stringify(item);
        if (seen.has(identity)) continue;
        seen.add(identity);
        merged.push(item);
    }
    return merged;
}

function mergeValues(base: JsonValue, override: JsonValue): JsonValue {
    if (Array.isArray(base) && Array.isArray(override)) return unionArrays(base, override);
    if (isJsonObject(base) && isJsonObject(override)) return mergeObjects(base, override);
    return override;
}

/**
 * Deep-merge two config objects with one feature-agnostic policy so new fields
 * need no bespoke merge code: nested objects merge key by key, arrays union (so a
 * globally set constraint stays set in every project), and scalars take the
 * override (project) value.
 */
function mergeObjects(base: JsonObject, override: JsonObject): JsonObject {
    const merged: { [key: string]: JsonValue } = { ...base };
    for (const key of Object.keys(override)) {
        const overrideValue = override[key];
        if (overrideValue === undefined) continue;
        const baseValue = base[key];
        merged[key] =
            baseValue === undefined ? overrideValue : mergeValues(baseValue, overrideValue);
    }
    return merged;
}

export function loadConfig(cwd: string): PiDevConfig {
    const global = readJsonObject(join(getAgentDir(), "pidev.json"));
    const project = readJsonObject(join(cwd, CONFIG_DIR_NAME, "pidev.json"));
    const permissions = mergePermissionConfigs(
        normalizePermissionConfig(global.permissions),
        normalizePermissionConfig(project.permissions, {
            allowDomains: false,
            allowMcp: false,
        }),
    );

    // Positive Bash rules weaken the unknown-command boundary, so only global
    // user configuration may define them. Project configuration stays restrictive.
    const projectBashGate = isJsonObject(project.bashGate) ? project.bashGate : undefined;
    const trustedProject = projectBashGate
        ? {
              ...project,
              bashGate: Object.fromEntries(
                  Object.entries(projectBashGate).filter(([key]) => key !== "allowRules"),
              ) as JsonObject,
          }
        : project;
    const merged = mergeObjects(global, trustedProject);
    const { permissions: _untrustedPermissions, ...rest } = merged;

    // Trust boundary: the merged tree is JSON in the pidev.json shape (all fields optional).
    return (permissions === undefined ? rest : { ...rest, permissions }) as PiDevConfig;
}
