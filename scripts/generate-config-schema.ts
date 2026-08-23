#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { PiDevConfigSchema } from "../src/shared/infra/config-schema.ts";

const path = fileURLToPath(new URL("../pidev.schema.json", import.meta.url));

function strictObjects(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(strictObjects);
    if (typeof value !== "object" || value === null) return value;
    const record = Object.fromEntries(
        Object.entries(value).map(([key, child]) => [key, strictObjects(child)]),
    );
    if (
        record.type === "object" &&
        "properties" in record &&
        !("patternProperties" in record) &&
        !("additionalProperties" in record)
    ) {
        return { ...record, additionalProperties: false };
    }
    return record;
}

const schema = {
    ...(strictObjects(PiDevConfigSchema) as Record<string, unknown>),
    $schema: "https://json-schema.org/draft/2020-12/schema",
    title: "pi-dev-config settings",
    description:
        "Global ~/.pi/agent/pidev.json or project-local .pi/pidev.json. Project values override global values; disable lists and list-valued fields are unioned. All settings are optional.",
    $comment:
        "Generated from src/shared/infra/config-schema.ts by npm run schema:generate. Do not edit directly.",
    patternProperties: {
        "^//": {
            description: "Comment-only metadata key ignored by the runtime loader.",
        },
    },
    additionalProperties: false,
};

const raw = `${JSON.stringify(schema, null, 4)}\n`;
const formatted = spawnSync(
    join(import.meta.dirname, "../node_modules/.bin/biome"),
    ["format", "--stdin-file-path", "pidev.schema.json"],
    { input: raw, encoding: "utf8" },
);
if (formatted.error) throw formatted.error;
if (formatted.status !== 0) {
    throw new Error(`Schema formatting failed: ${formatted.stderr || formatted.stdout}`);
}
const code = formatted.stdout;

if (process.argv.includes("--check")) {
    if (!existsSync(path) || readFileSync(path, "utf8") !== code) {
        console.error(
            "pidev.schema.json is stale. Run npm run schema:generate and commit the result.",
        );
        process.exitCode = 1;
    }
} else {
    writeFileSync(path, code);
}
