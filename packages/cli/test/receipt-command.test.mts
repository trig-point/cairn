import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { ReceiptCheckResultMessage, ServerMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { RECEIPT_USAGE, runReceiptCommand } from "../src/receipt-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as timeout } from "./support/backup-hang-ceiling.mts";
import { startFakePlane } from "./support/setup-plane.mts";

const check = ["check", "--words", "Yes", "--message", "5107de0a5286403ceab58c3f143e1296"];

async function member(context: TestContext, transientConnectFailures = 0) {
  const home = await mkdtemp(join(tmpdir(), "receipt-command-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state") };
  const world: { result: ReceiptCheckResultMessage["result"] } = { result: { kind: "checked", check: { result: "found", how: "said" } } };
  const plane = await startFakePlane({ statuses: [], path: "/lane", transientConnectFailures, receiptReplies: ({ requestId }) => {
    const type = ["receipt-check", "result"].join(".") as ReceiptCheckResultMessage["type"];
    return [{ type, requestId, result: world.result } satisfies ServerMessage];
  } });
  context.after(plane.close);
  const config = buildInstallConfig({ role: "member", nodeId: "member", environment, uplinkUrl: plane.endpoint.url });
  const configPath = resolveConfigFilePath(environment);
  const credentialPath = config.connector!.uplink.credentialPath;
  await mkdir(dirname(configPath), { recursive: true });
  await mkdir(dirname(credentialPath), { recursive: true });
  await writeFile(configPath, JSON.stringify(config));
  await writeFile(credentialPath, JSON.stringify({ nodeId: "member", secret: randomBytes(32).toString("base64url") }), { mode: 0o600 });
  const run = async (args: readonly string[], over: NodeJS.ProcessEnv = environment) => {
    const printed: string[] = [];
    const warned: string[] = [];
    const code = await runReceiptCommand(args, { environment: over, directory: home, print: line => { printed.push(line); }, warn: line => { warned.push(line); } });
    return { code, printed: printed.join("\n"), warned: warned.join("\n") };
  };
  return { run, world, plane, home };
}

void test("check ends with one exit code for each result and for a refusal, and prints the result", { timeout }, async context => {
  const { run, world } = await member(context);
  const codes: number[] = [];
  for (const result of ["found", "not-in-words", "not-from-operator", "unreadable", "not-checked"] as const) {
    world.result = { kind: "checked", check: { result } };
    codes.push((await run(check)).code);
  }
  world.result = { kind: "error", code: "refused", detail: "This is an answer. Name the question's ID." };
  const refused = await run(check);
  assert.deepEqual([...codes, refused.code], [0, 1, 3, 4, 5, 6]);
  assert.match(refused.warned, /Name the question's ID/u);
  world.result = { kind: "checked", check: { result: "unreadable", reason: "key" } };
  assert.deepEqual(JSON.parse((await run([...check, "--json"])).printed), { result: "unreadable", reason: "key" });
});

void test("wrong use ends with 2, help lists the exit codes, and a host that is off ends with 7", { timeout }, async context => {
  const { run, plane, home } = await member(context);
  for (const args of [["check", "--words", "Yes"], [...check, "--ask", "one"], ["--words", "Yes"]]) assert.equal((await run(args)).code, 2, args.join(" "));
  const help = await run(["--help"]);
  assert.deepEqual([help.code, help.printed], [0, RECEIPT_USAGE]);
  assert.match(RECEIPT_USAGE, /0 found.*1 words not in it.*2 wrong use[\s\S]*7 host not reachable/u);
  await plane.close();
  const off = await run(check);
  assert.equal(off.code, 7, off.warned);
  assert.match(off.warned, /not reachable/u);
  assert.equal((await run(check, { HOME: join(home, "empty") })).code, 7);
});

void test("receipt check retries on a transient plane upgrade failure and succeeds", { timeout }, async context => {
  const { run } = await member(context, 1);
  const answer = await run(check);
  assert.equal(answer.code, 0, answer.warned);
});
