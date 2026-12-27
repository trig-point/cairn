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
import { startRoleFaultAlerts } from "../src/role-fault-alerts.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import { startUplink } from "./connector-uplink-harness.mts";
import { withBoundedUplinkFixture } from "./connector-uplink-test-deadline.mts";

const OPERATOR = { operatorAccess: { email: "operator@example.invalid", assertion: "verified", expiresAt: Number.MAX_SAFE_INTEGER } };
const report: RoleFaultReport = { role: "host", machine: "new", number: 3, at: "2027-01-16T09:00:00.000Z" };

const HOST = { nodeId: "new", number: 4, since: "2026-01-15T18:30:00.000Z" };

async function host(context: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "role-fault-"));
  const owners = new Map<string, { owner: string } | null | undefined>([["old", { owner: "first-credential" }], ["other", { owner: "other-credential" }]]);
  const errors: Error[] = [];
  function start(self = HOST) {
    const asks = operatorAskDisposition(join(directory, "asks.sqlite"), "https://127.0.0.1", true);
    const alerts = startRoleFaultAlerts(self, { asks, timeZone: "America/New_York",
      admission: (nodeId) => owners.get(nodeId), nameOf: (nodeId) => ({ old: "Old Mac", new: "New Mac" })[nodeId] ?? nodeId, onError: (error) => errors.push(error) })!;
    return { asks, alerts };
  }
  let current = start();
  context.after(() => { current.asks.close(); return rm(directory, { recursive: true, force: true }); });
  return {
    owners, errors,
    alerts: () => current.alerts,
    open: () => current.asks.readStartupAskWords()!,
    restart: (self = HOST) => { current.asks.close(); current = start(self); },
    answer: async ({ id, createdAt }: StartupAskWords) => {
      const replies: ServerMessage[] = [];
      const operation: AskOperation = { action: "answer", id, answer: "Seen", updatedAt: createdAt };
      await current.asks.handle({ type: operatorAskRequestSchema.shape.type.value, requestId: "answer", operation },
        { nodeIdDefault: "new", version: PROTOCOL_VERSION_MAX, ...OPERATOR, send: (message: ServerMessage) => replies.push(message) } as unknown as RouterHandlerContext);
      assert.partialDeepStrictEqual(replies, [{ result: { kind: "detail", ask: { status: "answered" } } }]);
    },
  };
}

const TAKEN = { taken: true, machine: "new" };

void test("one case is one ask through repeats, a restart and the operator closing it, and a new stop replaces it", async (context) => {
  const { alerts, open, restart, answer } = await host(context);
  assert.deepEqual(alerts().take("old", report), TAKEN);
  const [ask] = open();
  assert.partialDeepStrictEqual(ask, { title: "Old Mac stopped as host", machine: "old", body: "New Mac is host since Jan 15, 2026, 1:30 PM EST (number 4)." });
  restart();
  assert.deepEqual(alerts().take("old", report), TAKEN);
  assert.deepEqual(open(), [ask]);

  const again = { ...report, at: "2027-01-17T09:00:00.000Z" };
  assert.deepEqual(alerts().take("old", again), TAKEN);
  const [latest] = open();
  assert.equal(open().length, 1);
  assert.notEqual(latest!.id, ask!.id);
  assert.deepEqual(alerts().take("old", report), TAKEN);
  assert.deepEqual(open(), [latest], "a restored disk that reports the earlier stop closes nothing");

  await answer(latest!);
  assert.deepEqual(alerts().take("old", again), TAKEN);
  assert.deepEqual(open(), []);
});

void test("a new host drops the asks of the one before it, whatever the clocks say, and a machine that is still stopped raises its own there", async (context) => {
  const { alerts, open, restart } = await host(context);
  alerts().take("old", report);
  const [before] = open();
  restart({ ...HOST, since: "2100-01-15T18:30:00.000Z" });
  assert.deepEqual(open(), [before], "a time typed wrong into the record drops nothing");
  restart({ nodeId: "newer", number: 5, since: "2026-01-15T18:30:00.000Z" });
  assert.deepEqual(open(), []);
  assert.deepEqual(alerts().take("old", report), { taken: true, machine: "newer" });
  const [after] = open();
  assert.notEqual(after!.id, before!.id);
  assert.match(after!.body, /^newer is host since /u);
});

void test("a report this host can't answer for raises nothing", async (context) => {
  const { alerts, open, owners } = await host(context);
  for (const [change, reason] of [
    [{ machine: "third", number: 4 }, "not-host"],
    [{ number: 5 }, "older-record"],
    [{ role: "gateways" }, "role-not-handled"],
  ] as const) assert.deepEqual(alerts().take("old", { ...report, ...change }), { taken: false, reason });
  owners.set("old", undefined);
  assert.deepEqual(alerts().take("old", report), { taken: false, reason: "not-saved" });
  assert.deepEqual(open(), []);
});

void test("an ask goes only when the fleet says that its machine is gone or has another credential", async (context) => {
  const { alerts, open, owners, errors, restart } = await host(context);
  const machines = () => open().map(({ machine }) => machine);
  alerts().take("other", report);
  for (const [name, admission, left] of [
    ["unknown", undefined, ["other", "old"]],
    ["replaced", { owner: "second-credential" }, ["other"]],
    ["removed", null, ["other"]],
  ] as const) {
    owners.set("old", { owner: "first-credential" });
    alerts().take("old", { ...report, at: name === "removed" ? "2027-02-01T09:00:00.000Z" : report.at });
    owners.set("old", admission);
    alerts().keepAdmitted();
    assert.deepEqual(machines(), left, name);
    restart();
    assert.deepEqual(machines(), left, `${name}, after a restart`);
  }
  assert.deepEqual(errors, []);
});

void test("the uplink takes a report only with a machine credential, and names the sender by it", async () => {
  const heard: [string, RoleFaultReport][] = [];
  await withBoundedUplinkFixture(
    async (register) => await startUplink(register, { bindHost: "127.0.0.1", port: 0, helloTimeoutMs: 2_000,
      verifier: new StaticMachineRegistry([{ nodeId: "old", secret: "old-machine-secret-value" }]),
      onRoleFault: (nodeId, received) => { heard.push([nodeId, received]); return received.number === 9 ? { taken: false, reason: "older-record" } : { taken: true, machine: "new" }; } }),
    async (server) => {
      const send = (secret: string, sent = report) => roleFaultSender(`ws://127.0.0.1:${String(server.address().port)}`, { nodeId: "someone-else", secret })(sent, new AbortController().signal);
      assert.deepEqual(await send("not-a-known-machine-secret"), { problem: "the host doesn't accept this machine's credential" });
      assert.deepEqual(heard, []);
      assert.deepEqual(await send("old-machine-secret-value"), { takenBy: "new" });
      assert.deepEqual(await send("old-machine-secret-value", { ...report, number: 9 }), { problem: "older-record" });
    },
  );
  assert.deepEqual(heard, [["old", report], ["old", { ...report, number: 9 }]]);
});
