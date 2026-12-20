#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";

export function runGuardrails(files: string[], run: (file: string) => boolean): boolean {
  if (files.length === 0) throw new Error("No repository guardrails found");
  let passed = true;
  for (const file of files) {
    if (!run(file)) passed = false;
  }
  return passed;
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  const directory = join(dirname(fileURLToPath(import.meta.url)), "guardrails");
  const files = readdirSync(directory).filter((file) => file.endsWith(".mts") && !file.endsWith(".test.mts")).sort();
  const passed = runGuardrails(files, (file) => {
    const result = spawnSync(process.execPath, [join(directory, file)], { stdio: "inherit", windowsHide: true });
    if (result.error || result.signal || result.status !== 0) { process.stderr.write(`Guardrail failed: ${file}\n`); return false; }
    return true;
  });
  if (!passed) process.exitCode = 1;
  await emitHelperRun("run-guardrails.mts", started, Number(process.exitCode ?? 0), process.env);
}
