#!/usr/bin/env node
import { appendFile, writeFile } from "node:fs/promises";
import { windowsEditionLabel } from "./windows-install-evidence.mts";
import { installResultLines, isInstallMachine, parseReceiptJson, readInstallBundle, reduceInstall, writeReceiptFile, type InstallMachine } from "../packages/journeys/support/install-stage-receipts.mts";

const { GITHUB_RUN_ID: run = "", GITHUB_RUN_ATTEMPT: attempt = "", GITHUB_SHA: harness = "", GITHUB_STEP_SUMMARY, GITHUB_OUTPUT,
  INSTALL_PLATFORM: platform, INSTALL_BUILD: build = "", INSTALL_MACHINE: identity = "", INSTALL_COMPLETED: completed, INSTALL_JOB_RESULT: job,
  INSTALL_RECEIPT_DOWNLOAD: download, INSTALL_WINDOWS_EDITION: editionObservation } = process.env;

if (platform !== "macos" && platform !== "windows") throw new Error("Invalid Install check platform");
const machine = parseReceiptJson(identity);
const selected = isInstallMachine(machine) && machine.platform === platform && machine.run === run && machine.attempt === attempt && machine.build === build;
const selection: InstallMachine = selected ? machine : { platform, run, attempt, build, image: "", instance: "" };
const directory = process.argv[2]!;
const bundle = selected && download === "success" ? await downloadedBundle(machine) : undefined;
async function downloadedBundle(machine: InstallMachine) {
  await writeReceiptFile(directory, "machine.json", machine);
  return readInstallBundle(directory, machine);
}
const complete = selected && completed === `${run}-${attempt}` && (job === "success" || job === "failure");
const editionPrefix = `${run}-${attempt}:`;
const editionCode = editionObservation?.startsWith(editionPrefix) ? editionObservation.slice(editionPrefix.length) : undefined;
const edition = platform === "windows" ? windowsEditionLabel(editionCode) ?? "edition unavailable" : undefined;
const result = reduceInstall(selection, bundle ? [bundle] : [], complete);

const lines = installResultLines(result, attempt, bundle?.receipts, edition === "edition unavailable" ? "Windows (edition unavailable)" : edition);
if (!build) lines.push("Install build selection is missing.");
if (download !== "success") lines.push("Install stage receipts could not be downloaded.");
const summary = lines.join("\n");
console.log(summary);
await appendFile(GITHUB_STEP_SUMMARY!, `${summary}\n`);
await writeFile(process.argv[3]!, JSON.stringify({ run, attempt, build, harness, ...result, edition }), { flag: "wx", mode: 0o600 });
await appendFile(GITHUB_OUTPUT!, "ready=true\n");
if (result.outcome !== "passed") process.exitCode = 1;
