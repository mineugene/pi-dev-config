/**
 * Prefer dedicated tools for source edits and workspace search.
 *
 * Bash heredocs, inline Python, and shell search commands are model habits, not
 * a repo requirement. These guidelines steer models toward the edit/write and
 * fff find/grep tools while keeping Bash for shell work and pipelines. Disable
 * with `"disable": ["toolPreference"]` in pidev.json.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const TOOL_PREFERENCE_GUIDELINES = [
    "Use the edit and write tools for file changes; use Bash and Python for shell work, data inspection, and bulk transformations.",
    "Use the `find` tool for locating files by path or name and the `grep` tool for searching file contents; use Bash search commands only when a shell pipeline is needed.",
] as const;

export default function registerToolPreference(pi: ExtensionAPI): void {
    pi.on("before_agent_start", (event) => {
        const guidelines = event.systemPromptOptions.promptGuidelines;
        for (const guideline of TOOL_PREFERENCE_GUIDELINES) {
            if (!guidelines.includes(guideline)) guidelines.push(guideline);
        }
    });
}
