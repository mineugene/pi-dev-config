import { randomUUID } from "node:crypto";

const CONTEXT_START = '\n\n<pidev-inline-context id="';
const CONTEXT_END = "\n</pidev-inline-context>";
const CONTEXT_PATTERN =
    /(?:^|\n\n)<pidev-inline-context id="([0-9a-f-]{36})">\n[\s\S]*?\n<\/pidev-inline-context>\n<!-- pidev-inline-context:\1 -->/gu;

export function stripInlineContext(text: string): string {
    return text.replace(CONTEXT_PATTERN, "");
}

export function appendInlineContext(text: string, content: string): string {
    // The random id prevents user text or referenced files from matching our closing marker.
    const id = randomUUID();
    return `${text}${CONTEXT_START}${id}">\n${content}${CONTEXT_END}\n<!-- pidev-inline-context:${id} -->`;
}
