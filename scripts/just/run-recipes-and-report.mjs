#!/usr/bin/env node
import { spawnSync } from "node:child_process";

/** @returns {never} */
function printUsageAndExit() {
    console.error("Usage: run-recipes-and-report.mjs <label> <success-message> <step> [step...]");
    process.exit(2);
}

const [label, successMessage, ...rawSteps] = process.argv.slice(2);
if (!label || successMessage === undefined || rawSteps.length === 0) {
    printUsageAndExit();
}

/**
 * @typedef {{ label: string, description: string, recipe: string, mode: string }} Step
 */

/** @param {string} value */
function parseStep(value) {
    const [stepLabel, description, recipe, mode = "capture"] = value.split(":");
    if (!stepLabel || !description || !recipe) printUsageAndExit();
    return {
        label: stepLabel,
        description: description.replaceAll("-", " "),
        recipe,
        mode,
    };
}

/** @type {Step[]} */
const steps = rawSteps.map(parseStep);
const isTTY = Boolean(process.stdout.isTTY);

/**
 * @param {Step} step
 * @param {number} offset
 * @param {string} detail
 * @param {boolean} newline
 */
function writeStepLine(step, offset, detail, newline) {
    const line = `[${offset + 1}/${steps.length}] ${step.label}: ${step.description} ${detail}`;
    if (isTTY) {
        process.stdout.write(`\r\x1b[K${line}${newline ? "\n" : ""}`);
    } else {
        process.stdout.write(`${line}\n`);
    }
}

/** @param {string | Buffer | null | undefined} value */
function writeOutput(value) {
    if (!value) {
        return;
    }
    const text = value.toString();
    process.stdout.write(text.endsWith("\n") ? text : `${text}\n`);
}

/** @type {string[]} */
const failed = [];

for (const [offset, step] of steps.entries()) {
    if (step.mode === "raw") {
        const result = spawnSync("just", [step.recipe], { stdio: "inherit" });
        if ((result.status ?? 1) !== 0) {
            failed.push(step.label);
            if (step.recipe === "_install_deps") {
                break;
            }
        }
        continue;
    }

    writeStepLine(step, offset, "working...", false);
    const result = spawnSync("just", [step.recipe], {
        encoding: "utf8",
        maxBuffer: 10 * 1024 * 1024,
        stdio: ["inherit", "pipe", "pipe"],
    });
    const status = result.status ?? 1;

    if (status === 0) {
        const skipped = (result.stdout ?? "").trim() === "Skipped";
        writeStepLine(step, offset, skipped ? "skipped" : "ok", false);
        continue;
    }

    writeStepLine(step, offset, "FAIL", isTTY);
    writeOutput(result.stdout);
    if (result.stderr) {
        process.stderr.write(result.stderr);
    }
    failed.push(step.label);
    if (step.recipe === "_install_deps") {
        break;
    }
}

if (failed.length === 0) {
    if (successMessage) {
        if (isTTY) {
            process.stdout.write(`\r\x1b[K${successMessage}\n`);
        } else {
            process.stdout.write(`${successMessage}\n`);
        }
    }
    process.exit(0);
}

const displayLabel = label === "ci" ? "CI" : `${label.charAt(0).toUpperCase()}${label.slice(1)}`;
if (isTTY) {
    process.stdout.write("\r\x1b[K");
}
process.stdout.write(`${displayLabel} failed: ${failed.join(", ")}\n`);
process.exit(1);
