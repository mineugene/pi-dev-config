import type { Api, Model } from "@earendil-works/pi-ai";
import { describe, expect, test } from "vitest";

import {
    type ModelEntry,
    type ModelRegistry,
    modelKey,
    resolveExactModel,
    resolveModel,
} from "./model-resolver.ts";

function model(id: string, provider = "anthropic", name = id): Model<Api> {
    return { id, provider, name } as Model<Api>;
}

function registry(
    available: ModelEntry[],
    unavailable: ModelEntry[] = [],
): ModelRegistry & { found: string[] } {
    const all = [...available, ...unavailable];
    const found: string[] = [];
    return {
        found,
        getAvailable: () => available as Model<Api>[],
        getAll: () => all as Model<Api>[],
        find: (provider: string, id: string) => {
            found.push(`${provider}/${id}`);
            return [...available, ...unavailable].find(
                (candidate) => candidate.provider === provider && candidate.id === id,
            ) as Model<Api> | undefined;
        },
    };
}

describe("modelKey", () => {
    test("uses canonical lowercase provider/id identity", () => {
        expect(modelKey(model("Claude-Opus", "Anthropic"))).toBe("anthropic/claude-opus");
    });
});

describe("resolveModel", () => {
    test("resolves an available exact provider/model before fuzzy matching", () => {
        const claude = model("claude-opus-4-6");
        const reg = registry([claude, model("claude-opus-4-5")]);

        expect(resolveModel("anthropic/claude-opus-4-6", reg)).toBe(claude);
    });

    test("fuzzy matches punctuation and date-pinned model names", () => {
        const haiku = model("claude-haiku-4-5", "anthropic", "Claude Haiku 4.5");
        const reg = registry([haiku]);

        expect(resolveModel("claude-haiku-4.5", reg)).toBe(haiku);
        expect(resolveModel("claude-haiku-4-5-20251001", reg)).toBe(haiku);
    });

    test("ignores unavailable models and lists only available names on failure", () => {
        const available = model("gemma", "google", "Gemma");
        const unavailable = model("secret-model", "openai", "Secret Model");
        const reg = registry([available], [unavailable]);

        const result = resolveModel("secret-model", reg);

        expect(typeof result).toBe("string");
        expect(result).toContain("Model not found");
        expect(result).toContain("google/gemma");
        expect(result).not.toContain("openai/secret-model");
    });

    test("falls back to the same model under another provider", () => {
        const shared = model("shared-model", "openai");
        const reg = registry([shared]);

        expect(resolveModel("anthropic/shared-model", reg)).toBe(shared);
    });

    test("uses errorModels for the failure list when provided", () => {
        const reg = registry([model("available", "google")]);
        const result = resolveModel("missing", reg, [model("catalog-model", "openai")]);

        expect(result).toContain("openai/catalog-model");
        expect(result).not.toContain("google/available");
    });
});

describe("resolveExactModel", () => {
    test("accepts qualified ids and unique bare ids without fuzzy matching", () => {
        const opus = model("claude-opus-4-6", "anthropic");
        const reg = registry([opus]);

        expect(resolveExactModel("anthropic/claude-opus-4-6", reg)).toBe(opus);
        expect(resolveExactModel("claude-opus-4-6", reg)).toBe(opus);
        expect(resolveExactModel("claude-opus-4.6", reg)).toContain("Model not found");
        expect(resolveExactModel("CLAUDE-OPUS-4-6", reg)).toContain("Model not found");
    });

    test("reports ambiguous bare ids with only their matching providers", () => {
        const first = model("shared", "anthropic");
        const second = model("shared", "openai");
        const reg = registry([first, second]);

        const result = resolveExactModel("shared", reg);

        expect(result).toContain('Ambiguous model: "shared"');
        expect(result).toContain("anthropic/shared");
        expect(result).toContain("openai/shared");
    });
});
