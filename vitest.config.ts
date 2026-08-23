import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Tests load assets from this checkout's Pi dependency, not the launching Pi install.
delete process.env.PI_PACKAGE_DIR;

// Keep test sessions, settings, and tracker metadata away from the real agent dir.
const testAgentDir = mkdtempSync(join(tmpdir(), "pidev-vitest-"));
process.env.PI_CODING_AGENT_DIR = testAgentDir;
process.once("exit", () => rmSync(testAgentDir, { recursive: true, force: true }));

export default {};
