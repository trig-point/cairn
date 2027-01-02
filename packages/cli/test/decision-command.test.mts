import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test, { type TestContext } from "node:test";
import type { DesignDecisionRequestMessage, DesignDecisionResultMessage, ServerMessage } from "@cairn/contract";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { DECISION_USAGE, runDecisionCommand } from "../src/decision-command.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as timeout } from "./support/backup-hang-ceiling.mts";
import { startFakePlane } from "./support/setup-plane.mts";

const entry = { id: "abcdef11-1111-4111-8111-111111111111", words: "Say \"yes\"\nthen stop", saidAt: "2027-01-15T18:30:00.000Z",
  receipt: { kind: "ask" as const, id: "abcdef22-2222-4222-8222-222222222222" }, covers: "Covers it", proof: "Proves it",
  tickets: [{ key: "CAI-1", state: "done" as const }], check: { result: "not-checked" as const }, nobodyBuilds: false,
  node: "m1", writtenAt: "2027-01-15T18:31:00.000Z" };
const words = entry.words;
const receipt = ["--ask", entry.receipt.id];
const add = ["add", "--words-file", "-", "--said", "2027-01-15T13:30:00-05:00", "--covers", "Covers it", "--proof", "Proves it"];

async function member(context: TestContext, result: DesignDecisionResultMessage["result"], failure?: ServerMessage, transientConnectFailures = 0) {
  const home = await mkdtemp(join(tmpdir(), "decision-command-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const environment: NodeJS.ProcessEnv = { HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_STATE_HOME: join(home, "state"), HERDR_PANE_ID: "pane-lane" };
  const requests: DesignDecisionRequestMessage[] = [];
  const plane = await startFakePlane({ statuses: [], path: "/lane", transientConnectFailures, decisionReplies: message => {
    requests.push(message);
    if (failure !== undefined) return [{ ...failure, requestId: message.requestId }];
    const { requestId } = message;
    const type = ["design-decision", "result"].join(".") as DesignDecisionResultMessage["type"];
    return [{ type, requestId, result } satisfies ServerMessage];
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
    const code = await runDecisionCommand(args, { environment: over, directory: home, checkPane: () => Promise.resolve(undefined),
      readInput: () => Promise.resolve(`${words}\n`), print: line => { printed.push(line); }, warn: line => { warned.push(line); } });
    return { code, printed: printed.join("\n"), warned: warned.join("\n") };
  };
  return { run, requests, environment };
}

void test("add sends the words from standard input whole and shows the entry it saved", { timeout }, async context => {
  const { run, requests } = await member(context, { kind: "saved", decision: entry });
  const added = await run([...add, ...receipt, "--ticket", "cai-1"]);
  assert.equal(added.code, 0, added.warned);
  assert.partialDeepStrictEqual(requests[0], { action: "add", paneId: "pane-lane", words, ask: entry.receipt.id, tickets: ["cai-1"] });
  for (const part of [entry.id, JSON.stringify(words), "not checked yet", "CAI-1 done, not checked against the decision"]) {
    assert.ok(added.printed.includes(part), part);
  }
});

void test("add says what is missing before it contacts the host, and no option sends a check's result", { timeout }, async context => {
  const { run, requests } = await member(context, { kind: "saved", decision: entry });
  assert.match((await run(add)).warned, /Name one receipt/u);
  const forged = await run([...add, ...receipt, "--result", "found"]);
  assert.deepEqual([forged.code, requests.length], [1, 0]);
  assert.match(forged.warned, /--result/u);
});

void test("list reads without a pane and prints a page as JSON, and build names the decision and its tickets", { timeout }, async context => {
  const { run, requests, environment } = await member(context, { kind: "list", decisions: [entry], total: 1 });
  const listed = await run(["list", "--json"], { ...environment, HERDR_PANE_ID: undefined });
  assert.equal(listed.code, 0, listed.warned);
  assert.deepEqual(JSON.parse(listed.printed), { decisions: [entry], total: 1, nextOffset: null });
  await run(["build", entry.id.toUpperCase(), "cai-2"]);
  assert.partialDeepStrictEqual(requests, [{ action: "list", offset: 0 }, { action: "build", id: entry.id, tickets: ["CAI-2"] }]);
});

void test("pivot sends its four parts and the new entry, or that the decision ends, and refuses a missing part itself", { timeout }, async context => {
  const { run, requests } = await member(context, { kind: "asked", askId: entry.id, outcome: "Asked the operator" });
  const parts = ["--tried", "one", "--showed", "two", "--evidence", "https://evidence/log"];
  assert.match((await run(["pivot", entry.id, ...parts, "--end"])).warned, /\(instead\)/u);
  assert.equal(requests.length, 0);
  const sent = await run(["pivot", entry.id.toUpperCase(), ...parts, "--instead", "three", "--end"]);
  assert.deepEqual([sent.code, sent.printed], [0, "Asked the operator"], sent.warned);
  assert.partialDeepStrictEqual(requests, [{ action: "pivot", paneId: "pane-lane", id: entry.id, tried: "one", instead: "three", end: true }]);
});

void test("help says that no agent can change an entry, and no command removes or edits one", { timeout }, async context => {
  const { run, requests } = await member(context, { kind: "list", decisions: [], total: 0 });
  assert.match((await run(["--help"])).printed, /An agent cannot change or remove an entry/u);
  for (const action of ["remove", "delete", "edit", "change", "end"]) {
    assert.equal((await run([action, entry.id])).warned, `cairn decision: usage:\n${DECISION_USAGE}`);
  }
  assert.equal(requests.length, 0);
});

void test("a lost answer says to run the same add again, and for a different entry to wait and read the list", { timeout }, async context => {
  const { run } = await member(context, { kind: "saved", decision: entry }, { type: "error", code: "internal", message: "broke" });
  assert.equal((await run([...add, ...receipt])).warned, "cairn decision: The host did not confirm; the same command is safe to run again");
  assert.equal((await run([...add, ...receipt, "--different"])).warned,
    "cairn decision: The host did not confirm; wait ten seconds, then read cairn decision list before you add it again");
});

void test("decision list retries on a transient plane upgrade failure and succeeds", { timeout }, async context => {
  const { run, requests } = await member(context, { kind: "list", decisions: [entry], total: 1 }, undefined, 1);
  const listed = await run(["list", "--json"]);
  assert.equal(listed.code, 0, listed.warned);
  assert.deepEqual(JSON.parse(listed.printed), { decisions: [entry], total: 1, nextOffset: null });
  assert.equal(requests.length, 1);
});
