#!/usr/bin/env node
import assert from "node:assert/strict";
import { lstat, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { pinnedNodeStep, runSetupSteps, type SetupStep } from "../src/setup-runner.ts";
import { emitHelperRun } from "../src/command-telemetry.ts";
import { createDashboardBrowser } from "../src/dashboard-browser.ts";

const profileOnly = process.argv.includes("--windows-home");
if (profileOnly) assert.equal(process.platform, "win32");
else if (process.stdin.isTTY !== true || process.stdout.isTTY !== true) throw new Error("Run this check on a TTY.");
const repositoryRoot = process.argv[2];
if (repositoryRoot === undefined) throw new Error("Pass the repository root.");
const scratch = await mkdtemp(join(tmpdir(), "cairn-setup-smoke-"));
const started = process.hrtime.bigint();
const environment: NodeJS.ProcessEnv = { ...process.env, XDG_CONFIG_HOME: join(scratch, "config"), XDG_STATE_HOME: scratch };
if (profileOnly) delete environment.HOME;
async function inventory() {
  return Promise.all([".config/cairn", ".local/state/cairn", ".local/share/cairn", "cairn"].map(async (name) => {
    try { const entry = await lstat(join(homedir(), name)); return { name, state: "present", mode: entry.mode }; }
    catch (error) { if (error instanceof Error && "code" in error && error.code === "ENOENT") return { name, state: "absent" }; throw error; }
  }));
}
try {
  const before = await inventory();
  process.stdout.write(`Before: ${JSON.stringify(before)}\n`);
  process.stdout.write(`TTY: ${process.stdin.isTTY === true ? "yes" : "no"}\nNode: ${process.versions.node}\n`);
  const context = { answers: {}, platform: process.platform, environment, repositoryRoot: resolve(repositoryRoot) };
  const first = await runSetupSteps([pinnedNodeStep()], context);
  const rerun = await runSetupSteps([pinnedNodeStep()], context);
  process.stdout.write(`Check exit: ${first.exitCode}\nRerun exit: ${rerun.exitCode}\n`);
  process.exitCode = first.exitCode || rerun.exitCode;
  if (process.argv.includes("--handoffs")) {
    assert.equal(process.platform, "darwin");
    const page = process.argv[process.argv.indexOf("--handoffs") + 1];
    if (page === undefined) throw new Error("Pass a public smoke page after --handoffs.");
    let accepted = false;
    let opened = false;
    let consumed: Buffer | undefined;
    const steps: SetupStep[] = [
      { id: "hidden-input", applies: () => true, check: () => Promise.resolve({ state: accepted ? "done-and-ours" : "absent" }), action: (_context, handoffs) => handoffs.secret("Dummy input", (value) => { assert.equal(value.toString(), "setup-smoke-dummy"); consumed = value; accepted = true; return Promise.resolve(); }) },
      { id: "browser-open", applies: () => true, check: () => Promise.resolve({ state: opened ? "done-and-ours" : "absent" }), action: async (_context, handoffs) => { await handoffs.human("Open documentation.", () => Promise.resolve({ state: "done-and-ours" }), page); opened = true; } },
    ];
    const lines: string[] = [];
    const browser = createDashboardBrowser({ platform: process.platform, environment: process.env, isTerminal: true });
    const result = await runSetupSteps(steps, context, { browser, print: (line) => { lines.push(line); process.stderr.write(`${line}\n`); } });
    assert.equal(result.exitCode, 0);
    assert.ok(lines.includes(`Opened in your browser: ${new URL(page).href}`), "the shared opener must confirm the page opened");
    assert.equal(consumed?.every((byte) => byte === 0), true);
    assert.equal(process.stdin.isRaw, false);
    process.stdout.write("Dummy input accepted, buffer wiped, terminal restored. Browser opener exited 0.\n");
  }
  if (profileOnly) { assert.equal(environment.HOME, environment.USERPROFILE); process.stdout.write("HOME settled from USERPROFILE.\n"); }
  assert.deepEqual(await inventory(), before);
} finally {
  await rm(scratch, { recursive: true, force: true });
  process.stdout.write("Smoke state removed.\n");
  process.stdout.write(`After: ${JSON.stringify(await inventory())}\n`);
  await emitHelperRun("setup-runner.mts", started, typeof process.exitCode === "number" ? process.exitCode : 1, environment);
}
