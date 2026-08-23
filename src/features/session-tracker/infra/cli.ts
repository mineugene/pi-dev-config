#!/usr/bin/env node
import { TrackerClient } from "./client.ts";
import { pickPane, previewPane } from "./picker.ts";

const [command, ...args] = process.argv.slice(2);
const [first, second] = args;
const client = new TrackerClient();

const usage =
    "Usage: session-tracker <focus-next|focus-pane|pick|preview|snapshot|shutdown> [args]\n";

function pickClient(): { client?: string } | undefined {
    let targetClient: string | undefined;
    for (let index = 0; index < args.length; index += 1) {
        const arg = args[index];
        if (arg === "--client") {
            const value = args[index + 1];
            if (!value) return undefined;
            targetClient = value;
            index += 1;
        } else {
            return undefined;
        }
    }
    return targetClient === undefined ? {} : { client: targetClient };
}

async function main(): Promise<number> {
    switch (command) {
        case "focus-next": {
            const response = await client.focusNext(first || undefined, second || undefined);
            if (response?.ok) return 0;
            process.stderr.write(`${response?.error ?? "Session tracker is unavailable."}\n`);
            return 1;
        }
        case "focus-pane": {
            if (!first) {
                process.stderr.write("Usage: session-tracker focus-pane <pane-id> [client]\n");
                return 2;
            }
            const response = await client.focusPane(first, second || undefined);
            if (response?.ok) return 0;
            process.stderr.write(`${response?.error ?? "Session tracker is unavailable."}\n`);
            return 1;
        }
        case "pick": {
            const parsed = pickClient();
            if (!parsed) {
                process.stderr.write("Usage: session-tracker pick [--client <client>]\n");
                return 2;
            }
            const records = await client.snapshot();
            if (!records) {
                process.stderr.write("Session tracker is unavailable.\n");
                return 1;
            }
            if (records.length === 0) {
                process.stderr.write("No tracked Pi panes.\n");
                return 0;
            }
            pickPane(records, parsed.client);
            return 0;
        }
        case "preview": {
            if (!first) {
                process.stderr.write("Usage: session-tracker preview <pane-id>\n");
                return 2;
            }
            process.stdout.write(`${previewPane(first)}\n`);
            return 0;
        }
        case "snapshot": {
            const records = await client.snapshot();
            if (!records) return 1;
            process.stdout.write(`${JSON.stringify(records)}\n`);
            return 0;
        }
        case "shutdown":
            return (await client.shutdown()) ? 0 : 1;
        default:
            process.stderr.write(usage);
            return 2;
    }
}

process.exitCode = await main();
