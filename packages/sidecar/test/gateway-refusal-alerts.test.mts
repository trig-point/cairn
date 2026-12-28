import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { operatorAskRequestSchema, PROTOCOL_VERSION_MAX, type AskOperation, type ServerMessage } from "@cairn/contract";
import type { RoleHolder, RoleReport } from "@cairn/contract/fleet";
import { resolveMachineReportsPath } from "@cairn/contract/config";
import { resolveHostRecordPaths, type HostRecordEntry } from "@cairn/contract/host-record";
import { GatewayRefusalAlerts, judgeByHostRecord } from "../src/gateway-refusal-alerts.ts";
import { operatorAskDisposition, type StartupAskWords } from "../src/operator-asks.ts";
import { startRoleFaultAlerts } from "../src/role-fault-alerts.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";

const MINUTE = 60_000;
const OPERATOR = { operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER } };
const announced: RoleHolder = { machine: "new", number: 3 };
const greeting: RoleReport = { role: "gateways", machine: "old", number: 2 };
const followed: RoleReport = { role: "gateways", ...announced };
const refusing = (reason: NonNullable<RoleReport["refused"]>["reason"], known: RoleHolder = greeting): RoleReport =>
  ({ role: "gateways", ...known, refused: { ...announced, reason } });

async function host(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "gateway-refusal-"));
  const file = join(directory, "asks.sqlite");
  const clock = { now: 0, broken: false, storeCalls: 0 };
  const errors: Error[] = [];
  const owners = new Map([["member", "credential"], ["other", "other-credential"], ["third", "third-credential"]]);
  const names = new Map<string, string>();
  /** The machine that closes each machine's gateways; none unless a test names one. */
  const closing = new Map<string, string>();
  /** The host's write of machine reports; done unless a test still holds one. */
  const saves = { written: () => Promise.resolve() };
  let closedBy: ConstructorParameters<typeof GatewayRefusalAlerts>[0]["closedBy"] = (nodeId) => Promise.resolve(closing.get(nodeId));
  const fleet = { admission: (nodeId: string) => owners.has(nodeId) ? { owner: owners.get(nodeId)! } : null,
    nameOf: (nodeId: string) => names.get(nodeId) ?? `${nodeId} Mac`, onError: (error: Error) => { errors.push(error); } };
  function start() {
    const asks = operatorAskDisposition(file, "https://127.0.0.1", true);
    const endRoleFaults = (...ending: Parameters<typeof asks.endRoleFaults>) => {
      if (clock.broken) throw new Error("disk full");
      asks.endRoleFaults(...ending);
    };
    const store = new Proxy({ ...asks, endRoleFaults }, { get: (target, name) => { clock.storeCalls += 1; return target[name as keyof typeof target]; } });
    const alerts = new GatewayRefusalAlerts({ ...fleet, asks: store, announced: () => announced, now: () => clock.now,
      closedBy: (...asked) => closedBy(...asked), date: () => new Date("2027-01-15T18:30:00.000Z"), timeZone: "America/New_York" });
    return { asks, alerts };
  }
  let current = start();
  context.after(() => { current.asks.close(); return rm(directory, { recursive: true, force: true }); });
  return {
    clock, errors, owners, names, file, closing, saves,
    /** Judges by real record files instead: the given entries, and the host's own saved stop for `stopped`. */
    record: async (entries: readonly HostRecordEntry[], stopped?: string) => {
      const environment = { HOME: await realpath(directory) };
      const { recordPath, gatewayFaultPath } = resolveHostRecordPaths(environment);
      await mkdir(join(environment.HOME, ".local", "state", "cairn"), { recursive: true, mode: 0o700 });
      await writeFile(recordPath, JSON.stringify({ version: 1, entries }), { mode: 0o600 });
      if (stopped !== undefined) await writeFile(gatewayFaultPath, JSON.stringify({ version: 1, machine: stopped, number: 9, at: "2027-01-15T18:30:00.000Z" }), { mode: 0o600 });
      closedBy = judgeByHostRecord(join(environment.HOME, ".local", "state", "cairn", "fleet-state.json"), environment, () => saves.written());
    },
    /** Writes what the host saved of one machine: the newest entry that machine knows. */
    saved: (nodeId: string, number: number, machine: string) => realpath(directory).then((home) => writeFile(
      resolveMachineReportsPath(join(home, ".local", "state", "cairn", "fleet-state.json")),
      JSON.stringify({ machines: [{ nodeId, credentialGeneration: 1, build: "made-up", roles: [{ role: "gateways", number, machine }] }] }), { mode: 0o600 })),
    /** Hears one report and waits until it is judged. */
    judge: async (sender: string, runs?: RoleReport["runs"], number?: number) => {
      current.alerts.hear(sender, [{ role: "gateways", machine: "new", ...(number === undefined ? {} : { number }), ...(runs === undefined ? {} : { runs }) }]);
      await current.alerts.judged();
    },
    keepAdmitted: () => {
      startRoleFaultAlerts({ nodeId: "host", number: 5, since: "2026-01-15T18:30:00.000Z" }, { ...fleet, asks: current.asks });
      current.alerts.keepAdmitted();
    },
    /** Fills the list of open asks up to its limit of 256, and returns the ID of one that was added. */
    fill: () => {
      let id = "";
      for (let open = current.asks.openAskIds().length; open < 256; open += 1) {
        id = randomUUID();
        assert.equal(current.asks.postRoleFaultAsk({ id, role: "host", machine: "filler", owner: "filler", hostNumber: 5, title: "Filler", body: "Filler" }), undefined);
      }
      return id;
    },
    hear: (sender: string, report: RoleReport) => { current.alerts.hear(sender, [report]); },
    open: () => current.asks.readStartupAskWords()!,
    asks: () => current.asks,
    restart: () => { current.asks.close(); current = start(); },
    answer: async ({ id, createdAt }: StartupAskWords) => {
      const replies: ServerMessage[] = [];
      const operation: AskOperation = { action: "answer", id, answer: "Seen", updatedAt: createdAt };
      await current.asks.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "answer", operation },
        { nodeIdDefault: "new", version: PROTOCOL_VERSION_MAX, ...OPERATOR, send: (message: ServerMessage) => replies.push(message) } as unknown as RouterHandlerContext);
      assert.partialDeepStrictEqual(replies, [{ result: { kind: "detail", ask: { status: "answered" } } }]);
    },
  };
}

void test("a machine that did not follow the gateways raises one ask that says why, until it names what is announced", async (context) => {
  const { hear, open, restart, errors, clock } = await host(context);
  /** An hour later, so a repeat that is only put off would show. */
  const hearAgain = (report: RoleReport) => {
    const { storeCalls } = clock;
    assert.ok(storeCalls > 0);
    clock.now += 60 * MINUTE;
    hear("member", report);
    assert.equal(clock.storeCalls, storeCalls, "nothing new to save");
  };
  for (const [reason, known, body] of [
    ["older", { machine: "newer", number: 4 }, "It already follows newer Mac (number 4), newer than new Mac (number 3)."],
    ["same-number", { machine: "old", number: 3 }, "It follows old Mac (number 3), which has the same number."],
    ["relay-address", greeting, "The relay address changed. Rerun its install."],
    ["not-saved", greeting, "It couldn't save the change. Its connector log says why."],
  ] as const) {
    const said = refusing(reason, known);
    hear("member", said);
    const [ask] = open();
    assert.partialDeepStrictEqual(ask, { title: "member Mac didn't follow the gateways to new Mac", machine: "member", body });
    hearAgain(said);
    hear("member", { role: "gateways", ...known });
    restart();
    hear("member", { role: "gateways", ...known });
    hear("member", said);
    assert.deepEqual(open(), [ask], reason);
    hear("member", followed);
    assert.deepEqual(open(), [], reason);
    hearAgain(followed);
    hearAgain({ ...followed, refused: { ...announced, reason: "not-saved" } });
  }
  hear("stranger", refusing("older"));
  assert.deepEqual(open(), []);
  assert.deepEqual(errors, []);
});

void test("a missing certificate raises an ask only when it is still missing after 10 minutes", async (context) => {
  const { hear, open, clock } = await host(context);
  const missing = refusing("no-certificate");
  hear("member", missing);
  clock.now = 10 * MINUTE - 1;
  hear("member", greeting);
  hear("member", missing);
  assert.deepEqual(open(), []);
  hear("member", followed);

  clock.now = 20 * MINUTE;
  hear("member", missing);
  assert.deepEqual(open(), [], "the wait starts again after it was over");
  clock.now = 30 * MINUTE;
  hear("member", missing);
  assert.deepEqual(open().map(({ body }) => body), ["The new gateway's certificate is still missing after 10 minutes."]);
});

void test("the same refusal after it was over is a new ask, another reason replaces it, and it and a host stop leave each other alone", async (context) => {
  const { hear, open, asks } = await host(context);
  assert.equal(asks().postRoleFaultAsk({ id: "00000000-0000-4000-8000-000000000001", role: "host", machine: "member", owner: "credential", hostNumber: 4, title: "Stopped", body: "Stopped." }), undefined);
  hear("member", refusing("not-saved"));
  const [stopped, first] = open();
  hear("member", followed);
  assert.deepEqual(open(), [stopped]);
  hear("member", refusing("not-saved"));
  const [, second] = open();
  assert.equal(second!.body, first!.body);
  assert.notEqual(second!.id, first!.id);
  hear("member", refusing("relay-address"));
  const [, refused] = open();
  assert.deepEqual(open(), [stopped, { ...refused, body: "The relay address changed. Rerun its install." }]);

  // The host changes, and the same machine reports its stop there.
  const stops = startRoleFaultAlerts({ nodeId: "host", number: 5, since: "2026-01-15T18:30:00.000Z" },
    { asks: asks(), admission: () => ({ owner: "credential" }), nameOf: (nodeId) => nodeId, onError: (error) => { throw error; } })!;
  assert.deepEqual(open(), [refused]);
  stops.take("member", { role: "host", machine: "host", number: 5, at: "2027-01-16T09:00:00.000Z" });
  assert.deepEqual(open().map(({ title }) => title), [refused!.title, "member stopped as host"]);
});

void test("an ask the operator closed stays closed while the refusal stands, and the same refusal after it was over asks again", async (context) => {
  const { hear, open, answer, restart } = await host(context);
  hear("member", refusing("not-saved"));
  const [first] = open();
  await answer(first!);
  restart();
  hear("member", refusing("not-saved"));
  hear("member", greeting);
  hear("member", refusing("not-saved"));
  assert.deepEqual(open(), []);

  hear("member", followed);
  restart();
  hear("member", refusing("not-saved"));
  assert.deepEqual(open().map(({ body }) => body), [first!.body]);
});

void test("a refusal counts only for what is announced now, and only from a machine that does not follow it yet", async (context) => {
  const { hear, open } = await host(context);
  const certificate: RoleReport = { ...followed, refused: { ...announced, reason: "not-saved" } };
  hear("member", certificate);
  hear("member", followed);
  hear("member", certificate);
  assert.deepEqual(open(), [], "it follows, and only a new certificate is missing");

  hear("member", { ...greeting, refused: { machine: "earlier", number: 2, reason: "older" } });
  assert.deepEqual(open(), [], "nobody announces that one any more");
  hear("member", refusing("relay-address"));
  const [ask] = open();
  hear("member", { ...greeting, refused: { ...announced, number: 2, reason: "older" } });
  hear("member", { ...followed, number: 2 });
  assert.deepEqual(open(), [ask]);
  assert.ok(ask);
});

void test("another reason ends the earlier ask whole, open or closed, and takes its place in a full list", async (context) => {
  const { hear, open, answer, fill, errors } = await host(context);
  hear("member", refusing("not-saved"));
  await answer(open()[0]!);
  hear("member", refusing("relay-address"));
  fill();
  hear("member", refusing("not-saved"));
  assert.deepEqual(open().filter(({ machine }) => machine === "member").map(({ body }) => body), ["It couldn't save the change. Its connector log says why."]);
  assert.deepEqual(errors, []);
});

void test("an ask that can't be saved or ended is tried again once a minute, and said once", async (context) => {
  const { hear, open, asks, clock, errors, fill } = await host(context);
  const ofMember = () => open().filter(({ machine }) => machine === "member").length;
  const filler = fill();
  hear("member", refusing("not-saved"));
  asks().withdrawCommandAsk(filler);
  clock.now = MINUTE - 1;
  hear("member", refusing("not-saved"));
  assert.equal(ofMember(), 0);
  clock.now = MINUTE;
  hear("member", refusing("not-saved"));
  assert.equal(ofMember(), 1);

  clock.broken = true;
  hear("member", followed);
  clock.now = 2 * MINUTE;
  hear("member", followed);
  clock.broken = false;
  clock.now = 3 * MINUTE - 1;
  hear("member", followed);
  assert.equal(ofMember(), 1);
  clock.now = 3 * MINUTE;
  hear("member", followed);
  assert.equal(ofMember(), 0);
  assert.deepEqual(errors.map(({ message }) => message), ["Gateway refusal ask not posted: Too many open asks", "Gateway refusal ask not ended: disk full"]);
});

void test("a machine that was removed asks again when it comes back, with the same credential or a new one", async (context) => {
  const { hear, open, owners, keepAdmitted } = await host(context);
  hear("member", refusing("not-saved"));
  const [first] = open();
  owners.delete("member");
  keepAdmitted();
  assert.deepEqual(open(), []);
  owners.set("member", "credential");
  hear("member", refusing("not-saved"));
  const [second] = open();
  assert.partialDeepStrictEqual(second, { title: first!.title, body: first!.body });

  owners.set("member", "new-credential");
  keepAdmitted();
  assert.deepEqual(open(), []);
  hear("member", refusing("not-saved"));
  assert.deepEqual(open().map(({ body }) => body), [first!.body]);
});

void test("a machine that follows ends only its own ask, and an ask saved without a role is a stopped host's", async (context) => {
  const { hear, open, asks, file } = await host(context);
  hear("member", refusing("not-saved"));
  hear("other", refusing("not-saved"));
  assert.equal(asks().postRoleFaultAsk({ id: randomUUID(), role: "host", machine: "member", owner: "credential", hostNumber: 5, title: "Stopped", body: "Stopped." }), undefined);
  const saved = new DatabaseSync(file);
  saved.exec("UPDATE asks SET record = json_remove(record, '$.roleFaultRole') WHERE json_extract(record, '$.roleFaultRole') = 'host'");
  saved.close();
  hear("member", followed);
  assert.deepEqual(open().map(({ title, machine }) => [title, machine]), [["other Mac didn't follow the gateways to new Mac", "other"], ["Stopped", "member"]]);
  assert.deepEqual(asks().openRoleFaultAsks().map(({ role }) => role), ["gateways", "host"]);
});

void test("two long machine names still fit an ask's title", async (context) => {
  const { hear, open, names } = await host(context);
  names.set("member", "m".repeat(64)).set("new", "n".repeat(64));
  hear("member", refusing("not-saved"));
  assert.deepEqual(open().map(({ title }) => title), [`${"m".repeat(43)}… didn't follow the gateways to ${"n".repeat(43)}…`]);
});

void test("a machine the record closes raises one ask for offering itself and one for its running containers, each until its own case ends", async (context) => {
  const { judge, hear, open, closing, restart, asks, errors, owners } = await host(context);
  closing.set("member", "new");
  const both = { gateway: true, containers: ["teamclaude", "codex-lb"] } as const;
  hear("member", refusing("not-saved"));
  await judge("member", { ...both, containers: [...both.containers] }, 3);
  const raised = open();
  assert.deepEqual(raised.map(({ title, body }) => [title, body]), [
    ["member Mac offers itself as the gateway machine", "The record names new Mac; seen since Jan 15, 2027, 1:30 PM EST."],
    ["An old gateway runs on member Mac", "teamclaude, codex-lb still run on member Mac: run cairn model-gateway stop there."],
  ], "following what is announced ended only the refusal");
  restart();
  await judge("member", { ...both, containers: [...both.containers] });
  await judge("member", { gateway: true });
  assert.deepEqual(open(), raised, "a report that says nothing of containers ends nothing");

  await judge("member", { gateway: true, containers: [] });
  assert.deepEqual(open(), [raised[0]]);
  await judge("member", { containers: ["teamclaude"] });
  assert.deepEqual(open().map(({ title }) => title), ["An old gateway runs on member Mac"]);
  const [again] = open();
  assert.notEqual(again!.id, raised[1]!.id);
  closing.delete("member");
  await judge("member", { containers: ["teamclaude"] });
  assert.deepEqual(open(), [], "the record names it again");
  closing.set("member", "new");
  await judge("member", { gateway: true, containers: ["teamclaude"] });
  await judge("member");
  assert.deepEqual(open(), [], "it holds nothing of the gateways any more");
  const removed = judge("member", { gateway: true });
  owners.set("member", "new-credential");
  await removed;
  assert.deepEqual(open(), [], "joined again while the record was read");
  assert.deepEqual(asks().openRoleFaultAsks(), []);
  assert.deepEqual(errors, []);
});

void test("a planned move raises no ask, even beside the host's saved stop, and neither does a fleet without an entry", { skip: process.platform === "win32" }, async (context) => {
  const { judge, open, record, errors } = await host(context);
  const running = { gateway: true, containers: ["teamclaude"] } as const;
  await record([], "new");
  await judge("old", { ...running, containers: [...running.containers] });
  assert.deepEqual(open(), [], "no entry");

  await record([{ role: "gateways", number: 3, machine: "member", previousMachine: "other", at: "2027-01-15T18:30:00.000Z",
    by: "operator", how: "button", outcome: "started" }], "new");
  await judge("other", { ...running, containers: [...running.containers] });
  await judge("member", { ...running, containers: [...running.containers] });
  assert.deepEqual(open(), [], "both machines of the move");
  assert.deepEqual(errors, []);
});

void test("a host restored from an old copy asks nothing and ends nothing while a machine knows a newer entry", { skip: process.platform === "win32" }, async (context) => {
  const { judge, open, record, saved, saves, errors } = await host(context);
  await record([{ role: "gateways", number: 5, machine: "studio", previousMachine: "other", at: "2027-01-15T18:30:00.000Z",
    by: "operator", how: "button", outcome: "done" }]);
  // Another machine's newer number is in the file only once its write has ended.
  saves.written = () => saved("third", 6, "third");
  await judge("member", { containers: ["teamclaude"] });
  assert.deepEqual(open(), [], "a number still being saved");
  saves.written = () => Promise.resolve();
  await saved("third", 5, "studio");
  await judge("member", { containers: ["teamclaude"] }, 5);
  assert.deepEqual(open(), [], "another machine under the same number");
  await judge("other", { containers: ["teamclaude"] });
  const [raised] = open();
  assert.equal(raised!.machine, "other");
  await judge("member", { gateway: true, containers: ["teamclaude"] }, 6);
  await judge("other", undefined, 6);
  await saved("member", 6, "member");
  await judge("other");
  await judge("third", { containers: ["teamclaude"] });
  assert.deepEqual(open(), [raised]);
  assert.deepEqual(errors, []);
});
