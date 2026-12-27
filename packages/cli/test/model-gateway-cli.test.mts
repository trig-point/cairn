import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import { recordMoveOutcome, recordOpenMove, resolveHostRecordPaths } from "@cairn/contract/host-record";
import { runModelGatewayCli } from "../src/model-gateway-cli.ts";

const CHANGING = [["login"], ["login", "gemini"], ["open", "gemini"], ["close", "gemini"], ["update", "--yes"], ["start"],
  ["remove", "gemini", "0123456789ab", "--yes"], ["replace", "gemini", "0123456789ab"],
  ["endpoint", "add", "one", "--base-url", "not-a-url", "--model", "m"], ["endpoint", "change", "one", "--model", "m"],
  ["endpoint", "key", "one"], ["endpoint", "on", "one"], ["endpoint", "off", "one"], ["endpoint", "remove", "one"], ["a-new-subcommand"]];
const GOING = [["usage", "gemini"], ["endpoint", "list"], ["stop", "--yes"]];
const MOVE = { role: "gateways", number: 1, machine: "new", previousMachine: "old", by: "operator", how: "button" } as const;
const MOVING = "Gateways are moving to new. See: cairn role-move status";

/** A throwaway machine. Each run says how often a Docker adapter was made and what was warned. */
async function machine(context: TestContext) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-gateway-command-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root };
  const run = async (command: readonly string[]) => {
    let adapters = 0;
    const warnings: string[] = [];
    const code = await runModelGatewayCli(["model-gateway", ...command], new AbortController().signal, {
      environment, createAdapter: () => { adapters += 1; return {} as never; }, warn: (line) => { warnings.push(line); },
    });
    return { code, adapters, warnings };
  };
  return { environment, run };
}

async function assertRefused(run: Awaited<ReturnType<typeof machine>>["run"], line: string | RegExp) {
  for (const command of CHANGING) {
    const { code, adapters, warnings } = await run(command);
    assert.deepEqual({ code, adapters }, { code: 1, adapters: 0 }, command.join(" "));
    assert.equal(warnings.length, 1, command.join(" "));
    if (typeof line === "string") assert.equal(warnings[0], line);
    else assert.match(warnings[0]!, line);
  }
}

async function assertPassed(run: Awaited<ReturnType<typeof machine>>["run"], commands: readonly (readonly string[])[]) {
  for (const command of commands) {
    const { code, adapters, warnings } = await run(command);
    // The stand-in adapter answers nothing, so a command that is let through ends 1 on its own, or 2 for one it doesn't know.
    assert.deepEqual({ code, adapters, warnings }, { code: ["a-new-subcommand", "remove", "replace"].includes(command[0]!) ? 2 : 1, adapters: 1, warnings: [] }, command.join(" "));
  }
}

void test("an open or started gateway move refuses every changing model-gateway command before Docker, while reading and stop go on", async (context) => {
  const { environment, run } = await machine(context);
  await recordOpenMove(MOVE, environment);
  await assertRefused(run, MOVING);
  await assertPassed(run, GOING);
  await recordMoveOutcome(MOVE, "started", environment);
  await assertRefused(run, MOVING);
});

void test("model-gateway commands work again after a move is done or went back, and during a move of the host", async (context) => {
  const { environment, run } = await machine(context);
  await recordOpenMove(MOVE, environment);
  await recordMoveOutcome(MOVE, "went-back", environment);
  await assertPassed(run, CHANGING);
  const second = { ...MOVE, number: 2 };
  await recordOpenMove(second, environment);
  await recordMoveOutcome(second, "started", environment);
  await recordMoveOutcome(second, "done", environment);
  await assertPassed(run, CHANGING);
  await recordOpenMove({ ...MOVE, role: "host" }, environment);
  await assertPassed(run, CHANGING);
});

void test("an unreadable host record refuses a changing model-gateway command and names the file", async (context) => {
  const { environment, run } = await machine(context);
  const { recordPath } = resolveHostRecordPaths(environment);
  await mkdir(dirname(recordPath), { recursive: true, mode: 0o700 });
  await writeFile(recordPath, "{", { mode: 0o600 });
  await assertRefused(run, /^Can't read .*host-record\.json: /u);
  await assertPassed(run, GOING);
});
