import { describe, expect, test } from "vitest";

import { normalizeLineEndings, planEdit } from "./edit-plan.ts";

describe("edit planning", () => {
    test("uses exact matching before fuzzy tiers", () => {
        const plan = planEdit('"x"\n“x”\n', '"x"', '"y"', false, "file.ts");
        expect(plan.matchTier).toBe("exact");
        expect(plan.nextContent).toBe('"y"\n“x”\n');
    });

    test("normalizes trailing whitespace and common Unicode punctuation", () => {
        const plan = planEdit(
            "before  \nconst label = “old”;  \nafter\t\n",
            'const label = "old";',
            'const label = "new";',
            false,
            "file.ts",
        );
        expect(plan.matchTier).toBe("whitespace-unicode");
        expect(plan.nextContent).toBe('before  \nconst label = "new";  \nafter\t\n');
    });

    test("replaces every match at the first matching tier", () => {
        const plan = planEdit(
            "first  \nsecond\nfirst\t\nsecond\n",
            "first\nsecond",
            "done",
            true,
            "f",
        );
        expect(plan.matchTier).toBe("whitespace-unicode");
        expect(plan.replacementCount).toBe(2);
        expect(plan.nextContent).toBe("done\ndone\n");
    });

    test("falls back to per-line indentation tolerance", () => {
        const plan = planEdit(
            "  first\n\tsecond\nkeep\n",
            "first\nsecond",
            "changed\nblock",
            false,
            "f",
        );
        expect(plan.matchTier).toBe("indentation");
        expect(plan.nextContent).toBe("changed\nblock\nkeep\n");
    });

    test("rejects ambiguous fuzzy matches", () => {
        expect(() => planEdit("“x”\n”x”\n", '"x"', '"y"', false, "f")).toThrow("Found 2 matches");
    });

    test("rejects missing, empty, and no-op replacements", () => {
        expect(() => planEdit("same\n", "missing", "new", false, "f")).toThrow("Could not find");
        expect(() => planEdit("same\n", "", "new", false, "f")).toThrow("must not be empty");
        expect(() => planEdit("same\n", "same", "same", false, "f")).toThrow("No changes made");
    });

    test("does not invent indentation matches at end of file", () => {
        expect(() => planEdit("foo", "foo\n", "bar", false, "f")).toThrow("Could not find");
        expect(() => planEdit("abc\n", " ", "x", false, "f")).toThrow("Could not find");
    });

    test("normalizes CRLF input", () => {
        expect(normalizeLineEndings("one\r\ntwo\rthree\n")).toBe("one\ntwo\nthree\n");
    });
});
