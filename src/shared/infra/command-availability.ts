import { spawnSync } from "node:child_process";

export function hasCommand(name: string): boolean {
    const result = spawnSync(name, ["--version"], { stdio: "ignore", timeout: 1_000 });
    return !result.error && result.status === 0;
}
