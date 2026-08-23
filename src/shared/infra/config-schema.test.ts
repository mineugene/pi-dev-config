import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

import { EXTENSION_NAMES } from "../../features/registry.ts";
import { PiDevConfigSchema } from "./config-schema.ts";

describe("pidev.json schema", () => {
    it("lists every registered feature in disable order", () => {
        const path = fileURLToPath(new URL("../../../pidev.schema.json", import.meta.url));
        const schema = JSON.parse(readFileSync(path, "utf8")) as {
            properties: { disable: { items: { enum: string[] } } };
        };

        expect(schema.properties.disable.items.enum).toEqual([...EXTENSION_NAMES]);
        expect(PiDevConfigSchema.properties).toHaveProperty("disable");
    });
});
