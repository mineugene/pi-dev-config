const SUBAGENT_ENV = "PIDEV_SUBAGENT";

let tierQueue: Promise<void> = Promise.resolve();

export function isSubagentProcess(): boolean {
    return process.env[SUBAGENT_ENV] != null;
}

export async function withSubagentTier<T>(type: string, operation: () => Promise<T>): Promise<T> {
    const run = async (): Promise<T> => {
        const previous = process.env[SUBAGENT_ENV];
        process.env[SUBAGENT_ENV] = type;
        try {
            return await operation();
        } finally {
            if (previous === undefined) delete process.env[SUBAGENT_ENV];
            else process.env[SUBAGENT_ENV] = previous;
        }
    };
    const next = tierQueue.then(run, run);
    tierQueue = next.then(
        () => undefined,
        () => undefined,
    );
    return next;
}
