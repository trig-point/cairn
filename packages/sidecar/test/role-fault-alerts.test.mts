import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { roleFaultSender } from "@cairn/connector";
import { operatorAskRequestSchema, PROTOCOL_VERSION_MAX, type AskOperation, type ServerMessage } from "@cairn/contract";
import type { RoleFaultReport } from "@cairn/contract/fleet";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import { operatorAskDisposition, type StartupAskWords } from "../src/operator-asks.ts";
import { RoleFaultAlerts } from "../src/role-fault-alerts.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { startUplink } from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const OPERATOR = { operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER } };
const report: RoleFaultReport = { state: "stopped", role: "host", machine: "new", number: 3, at: "2027-01-16T09:00:00.000Z" };

async function host(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "role-fault-"));
  const owners = new Map([["old", "first-credential"], ["other", "other-credential"]]);
  const errors: Error[] = [];
  function start() {
    const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true);
    const alerts = new RoleFaultAlerts({ host: { nodeId: "new", number: 4, since: "2027-01-15T18:30:00.000Z" }, asks, timeZone: "America/New_York",
      owner: (nodeId) => owners.get(nodeId), nameOf: (nodeId) => ({ old: "Old Mac", new: "New Mac" })[nodeId] ?? nodeId, onError: (error) => errors.push(error) });
    return { asks, alerts };
  }
  let current = start();
  context.after(() => { current.asks.close(); return rm(directory, { recursive: true, force: true }); });
  return {
    owners, errors,
    alerts: () => current.alerts,
    open: () => current.asks.readStartupAskWords()!,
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

void test("one case is one ask through repeats, a restart and the operator closing it, and a new case is a new one", async (context) => {
  const { alerts, open, restart, answer } = await host(context);
  assert.deepEqual(alerts().take("old", report), { taken: true });
  const [ask] = open();
  assert.partialDeepStrictEqual(ask, { title: "Old Mac stopped as host", machine: "old", body: "New Mac is host since Jan 15, 2027, 1:30 PM EST (number 4)." });
  restart();
  alerts().keepAdmitted();
  assert.deepEqual(alerts().take("old", report), { taken: true });
  assert.deepEqual(open(), [ask]);

  await answer(ask!);
  assert.deepEqual(open(), []);
  assert.deepEqual(alerts().take("old", report), { taken: true });
  assert.deepEqual(open(), []);

  alerts().take("old", { ...report, at: "2027-01-17T09:00:00.000Z" });
  const [earlier] = open();
  alerts().take("old", { ...report, at: "2027-01-18T09:00:00.000Z" });
  const [latest] = open();
  assert.equal(open().length, 1, "a later stop replaces the earlier ask");
  assert.notEqual(latest!.id, earlier!.id);
  alerts().take("old", report);
  assert.deepEqual(open(), [latest], "a late repeat of an old case closes nothing");
});

void test("a report this host can't answer for raises nothing", async (context) => {
  const { alerts, open } = await host(context);
  for (const [change, reason] of [
    [{ machine: "third" }, "not-host"],
    [{ number: 5 }, "older-record"],
    [{ role: "gateways" }, "role-not-handled"],
  ] as const) assert.deepEqual(alerts().take("old", { ...report, ...change }), { taken: false, reason });
  assert.deepEqual(open(), []);
});

void test("an ask goes when its machine reports the end, or when that machine's credential is replaced or removed", async (context) => {
  const { alerts, open, owners, errors } = await host(context);
  alerts().take("other", report);
  for (const [name, at, end] of [
    ["reported", "2027-02-01T09:00:00.000Z", () => alerts().take("old", { ...report, at: "2027-02-01T09:00:00.000Z", state: "ended" })],
    ["replaced", "2027-02-02T09:00:00.000Z", () => { owners.set("old", "second-credential"); alerts().keepAdmitted(); }],
    ["removed", "2027-02-03T09:00:00.000Z", () => { owners.delete("old"); alerts().keepAdmitted(); }],
  ] as const) {
    alerts().take("old", { ...report, at });
    assert.deepEqual(open().map(({ machine }) => machine), ["other", "old"], name);
    end();
    assert.deepEqual(open().map(({ machine }) => machine), ["other"], name);
  }
  assert.deepEqual(errors, []);
});

void test("the uplink takes a report only with a machine credential, and names the sender by it", async () => {
  const heard: [string, RoleFaultReport][] = [];
  await withBoundedUplinkFixture(
    async (register) => await startUplink(register, { bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000,
      verifier: new StaticMachineRegistry([{ nodeId: "old", secret: "old-machine-secret-value" }]),
      onRoleFault: (nodeId, received) => { heard.push([nodeId, received]); return received.number === 9 ? { taken: false, reason: "older-record" } : { taken: true }; } }),
    async (server) => {
      const send = (secret: string, sent = report) => roleFaultSender(`ws://127.0.0.1:${String(server.address().port)}`, { nodeId: "someone-else", secret })(sent, new AbortController().signal);
      assert.equal(await send("not-a-known-machine-secret"), "the host doesn't accept this machine's credential");
      assert.deepEqual(heard, []);
      assert.equal(await send("old-machine-secret-value"), undefined);
      assert.equal(await send("old-machine-secret-value", { ...report, number: 9 }), "older-record");
    },
  );
  assert.deepEqual(heard, [["old", report], ["old", { ...report, number: 9 }]]);
});
