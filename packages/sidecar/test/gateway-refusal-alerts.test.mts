import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { operatorAskRequestSchema, PROTOCOL_VERSION_MAX, type AskOperation, type ServerMessage } from "@cairn/contract";
import type { RoleHolder, RoleReport } from "@cairn/contract/fleet";
import { GatewayRefusalAlerts } from "../src/gateway-refusal-alerts.ts";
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
  const owners = new Map([["member", "credential"], ["other", "other-credential"]]);
  const names = new Map<string, string>();
  const fleet = { admission: (nodeId: string) => owners.has(nodeId) ? { owner: owners.get(nodeId)! } : null,
    nameOf: (nodeId: string) => names.get(nodeId) ?? `${nodeId} Mac`, onError: (error: Error) => { errors.push(error); } };
  function start() {
    const asks = operatorAskDisposition(file, "https://127.0.0.1", true);
    const endRoleFaults = (role: RoleReport["role"], machine: string) => {
      if (clock.broken) throw new Error("disk full");
      asks.endRoleFaults(role, machine);
    };
    const store = new Proxy({ ...asks, endRoleFaults }, { get: (target, name) => { clock.storeCalls += 1; return target[name as keyof typeof target]; } });
    const alerts = new GatewayRefusalAlerts({ ...fleet, asks: store, announced: () => announced, now: () => clock.now });
    return { asks, alerts };
  }
  let current = start();
  context.after(() => { current.asks.close(); return rm(directory, { recursive: true, force: true }); });
  return {
    clock, errors, owners, names, file,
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
