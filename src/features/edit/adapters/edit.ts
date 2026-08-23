/**
 * Fuzzy `edit` tool override.
 *
 * Exposes the single old_string/new_string replacement contract and matches
 * exact text first, then tolerates trailing whitespace and common Unicode
 * punctuation, then per-line indentation differences. The built-in edit tool
 * still performs the final mutation queue, stale-content check, diff, and write.
 */

import { constants } from "node:fs";
import { access, readFile, realpath, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
    createEditTool,
    createEditToolDefinition,
    type EditToolDetails,
    type EditToolInput,
    type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { type Static, Type } from "typebox";

import { normalizeLineEndings, planEdit } from "../domain/edit-plan.ts";

const EDIT_DESCRIPTION = [
    "Edit one exact string in an existing file.",
    "By default old_string must identify exactly one match; set replace_all only to replace every match intentionally.",
    "Matching is exact first, then tolerates trailing whitespace and common Unicode punctuation, then per-line indentation differences.",
    "Read the file first and copy its text without line-number prefixes, preserving whitespace and indentation.",
].join(" ");

const EDIT_PROMPT_SNIPPET =
    "Replace one exact string in an existing file, with optional intentional replace_all";

const EDIT_PROMPT_GUIDELINES = [
    "Read a target file before using edit, and copy old_string from the current file without line-number prefixes.",
    "Use edit for narrow changes to existing files; use write only for new files or complete rewrites.",
    "Preserve exact whitespace and indentation in old_string and new_string, including tabs versus spaces.",
    "Use edit replace_all only when every occurrence should change; otherwise include enough context for one unique match.",
];

const editParameters = Type.Object({
    path: Type.String({ description: "Path to the existing file (relative or absolute)" }),
    old_string: Type.String({
        description: "Text to replace; must be unique unless replace_all is true",
    }),
    new_string: Type.String({ description: "Replacement text" }),
    replace_all: Type.Optional(
        Type.Boolean({
            default: false,
            description: "Replace every match at the first successful matching tier",
        }),
    ),
});

type EditInput = Static<typeof editParameters>;
type EditRenderAdapterState = {
    adapterArgs?: EditToolInput | undefined;
    adapterKey?: string | undefined;
    adapterPending?: boolean | undefined;
};

const editQueues = new Map<string, Promise<void>>();

async function serializeEdit<T>(path: string, task: () => Promise<T>): Promise<T> {
    const previous = editQueues.get(path) ?? Promise.resolve();
    let release = () => {};
    const gate = new Promise<void>((resolveGate) => {
        release = resolveGate;
    });
    const queued = previous.then(() => gate);
    editQueues.set(path, queued);
    await previous;
    try {
        return await task();
    } finally {
        release();
        if (editQueues.get(path) === queued) editQueues.delete(path);
    }
}

function withoutAtSign(path: string): string {
    return path.startsWith("@") ? path.slice(1) : path;
}

async function prepareEdit(cwd: string, input: EditInput, writable: boolean) {
    const filePath = withoutAtSign(input.path);
    const absolutePath = resolve(cwd, filePath);
    try {
        await access(absolutePath, writable ? constants.R_OK | constants.W_OK : constants.R_OK);
        const raw = (await readFile(absolutePath)).toString("utf8");
        const content = normalizeLineEndings(raw.startsWith("\uFEFF") ? raw.slice(1) : raw);
        return {
            filePath,
            absolutePath,
            plan: planEdit(
                content,
                normalizeLineEndings(input.old_string),
                normalizeLineEndings(input.new_string),
                input.replace_all ?? false,
                input.path,
            ),
        };
    } catch (error) {
        if (error instanceof Error && !Reflect.has(error, "code")) throw error;
        const code =
            error instanceof Error && Reflect.has(error, "code")
                ? ` Error code: ${Reflect.get(error, "code")}.`
                : "";
        throw new Error(`Could not edit file: ${input.path}.${code}`);
    }
}

export default function registerEdit(pi: ExtensionAPI): void {
    const cwd = process.cwd();
    const originalEdit = createEditTool(cwd);
    const { prepareArguments: _builtInPrepareArguments, ...editToolBase } = originalEdit;
    void _builtInPrepareArguments;
    const originalEditDef = createEditToolDefinition(cwd);
    const renderEditCall = originalEditDef.renderCall;
    const renderEditResult = originalEditDef.renderResult;
    if (!renderEditCall || !renderEditResult) {
        throw new Error("Built-in edit renderers unavailable");
    }

    pi.registerTool({
        ...editToolBase,
        description: EDIT_DESCRIPTION,
        promptSnippet: EDIT_PROMPT_SNIPPET,
        promptGuidelines: EDIT_PROMPT_GUIDELINES,
        parameters: editParameters,
        renderShell: originalEditDef.renderShell ?? "self",

        renderCall(args, theme, context) {
            const state = context.state as EditRenderAdapterState;
            const adapterKey = JSON.stringify([context.cwd, args]);
            const invalidate = context.invalidate;
            if (state.adapterKey !== adapterKey) {
                state.adapterKey = adapterKey;
                state.adapterArgs = undefined;
                state.adapterPending = false;
            }

            if (context.argsComplete && !state.adapterArgs && !state.adapterPending) {
                state.adapterPending = true;
                void prepareEdit(context.cwd, args, false)
                    .then(({ filePath, plan }) => {
                        if (state.adapterKey === adapterKey) {
                            state.adapterArgs = {
                                path: filePath,
                                edits: [{ oldText: plan.content, newText: plan.nextContent }],
                            };
                        }
                    })
                    .catch(() => {
                        if (state.adapterKey === adapterKey) {
                            state.adapterArgs = {
                                path: args.path,
                                edits: [{ oldText: args.old_string, newText: args.new_string }],
                            };
                        }
                    })
                    .finally(() => {
                        if (state.adapterKey === adapterKey) {
                            state.adapterPending = false;
                            invalidate();
                        }
                    });
            }

            const rendererArgs = state.adapterArgs ?? { path: args.path };
            return renderEditCall(rendererArgs as Parameters<typeof renderEditCall>[0], theme, {
                ...context,
                args: rendererArgs,
            } as Parameters<typeof renderEditCall>[2]);
        },

        renderResult(result, options, theme, context) {
            return renderEditResult(
                result as Parameters<typeof renderEditResult>[0],
                options,
                theme,
                context as unknown as Parameters<typeof renderEditResult>[3],
            );
        },

        async execute(toolCallId, params, signal, onUpdate, ctx) {
            const executionContext = { ...ctx };
            const sessionCwd = executionContext.cwd;
            const unresolvedPath = resolve(sessionCwd, withoutAtSign(params.path));
            const queuePath = await realpath(unresolvedPath).catch(() => unresolvedPath);

            return serializeEdit(queuePath, async () => {
                const { filePath, plan } = await prepareEdit(sessionCwd, params, true);
                const guardedEdit = createEditToolDefinition(sessionCwd, {
                    operations: {
                        access: (path) => access(path, constants.R_OK | constants.W_OK),
                        async readFile(path) {
                            const buffer = await readFile(path);
                            const raw = buffer.toString("utf8");
                            const current = normalizeLineEndings(
                                raw.startsWith("\uFEFF") ? raw.slice(1) : raw,
                            );
                            if (current !== plan.content) {
                                throw new Error(
                                    `Could not edit ${params.path}: the file changed; reread it and try again.`,
                                );
                            }
                            return buffer;
                        },
                        writeFile: (path, content) => writeFile(path, content, "utf8"),
                    },
                });
                const result = await guardedEdit.execute(
                    toolCallId,
                    {
                        path: filePath,
                        edits: [{ oldText: plan.content, newText: plan.nextContent }],
                    },
                    signal,
                    onUpdate,
                    executionContext,
                );
                const fuzzyNotice =
                    plan.matchTier === "exact" ? "" : ` Used ${plan.matchTier} matching.`;
                const details = result.details as EditToolDetails | undefined;
                return {
                    ...result,
                    content: [
                        {
                            type: "text",
                            text: `Successfully replaced ${plan.replacementCount} occurrence(s) in ${params.path}.${fuzzyNotice}`,
                        },
                    ],
                    details: details && { ...details, matchTier: plan.matchTier },
                };
            });
        },
    });
}
