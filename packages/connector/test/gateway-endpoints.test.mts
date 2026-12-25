import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderEndpointsRequest } from "@cairn/contract";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { CLIPROXY_HELPER_FAILURE, CliproxyReadError, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { installedGeminiManagement } from "../src/model-gateway/gemini-keys.ts";
import { createGatewayEndpoints } from "../src/uplink/gateway-endpoints.ts";
import { createGatewayPaidKeys, createGatewayProviderKeys } from "../src/uplink/gateway-provider-keys.ts";

const signal = new AbortController().signal;
type Entry = Record<string, unknown>;

/** Behaves like the balancer: the ETag is a hash of the whole config, so any write moves it. */
function gateway(entries: Entry[]) {
  const config = { gemini: 0, openai: entries, forced: true };
  const puts: string[] = [];
  const faults = { beforeWrite: undefined as (() => void) | undefined, lose: undefined as "applied" | "dropped" | undefined,
    loseFlag: false, flagUnreadable: false, readStatus: undefined as number | undefined };
  const etag = () => `"${createHash("sha256").update(JSON.stringify(config)).digest("hex")}"`;
  const answer = (request: Parameters<CliproxyManagement>[0]) => {
    if (request.method === "GET") {
      if (faults.readStatus !== undefined) return { status: faults.readStatus, body: "" };
      if (faults.flagUnreadable && puts.length > 0 && request.path === "/config/routing/force-model-prefix") throw new Error(CLIPROXY_HELPER_FAILURE);
      const body = request.path === "/config/routing/force-model-prefix" ? config.forced : { "openai-compatibility": config.openai };
      return { status: 200, etag: etag(), body: JSON.stringify(body) };
    }
    if (request.method !== "PUT") throw new Error("unexpected method");
    faults.beforeWrite?.();
    puts.push(request.path);
    if (request.ifMatch !== etag()) return { status: 412, body: "" };
    const flag = request.path === "/config/routing/force-model-prefix";
    if (flag && faults.loseFlag) throw new Error(CLIPROXY_HELPER_FAILURE);
    if (flag) config.forced = request.body as boolean;
    else if (faults.lose !== "dropped") config.openai = structuredClone(request.body) as Entry[];
    if (!flag && faults.lose !== undefined) throw new Error(CLIPROXY_HELPER_FAILURE);
    return { status: 200, etag: etag(), body: '{"status":"ok"}' };
  };
  const manage: CliproxyManagement = (request) => new Promise((resolve) => { resolve(answer(request)); });
  const messages: string[] = [];
  const port = createGatewayEndpoints({ open: () => Promise.resolve(manage), onDiagnostic: (message) => { messages.push(message); } });
  const list = async () => {
    const result = await port.list(signal);
    assert.equal(result.status, "available");
    return result.status === "available" ? result.endpoints : [];
  };
  return { config, puts, faults, port, list, messages };
}

const entry = (name: string, key: string): Entry => ({
  name, prefix: name, "base-url": "http://127.0.0.1:1234/v1", disabled: false, keys: [{ "api-key": key }], models: [{ name: "model-a" }],
});
const write = (fields: Record<string, unknown>) => ({ balancer: "endpoints", name: "local", ...fields }) as Exclude<ProviderEndpointsRequest, { op: "list" }>;

void test("an endpoint list and its log carry no key", async () => {
  const key = randomBytes(24).toString("base64url");
  const { port, messages } = gateway([entry("local", key)]);
  const result = await port.list(signal);
  assert.equal(`${JSON.stringify(result)}${messages.join()}`.includes(key), false);
  assert.deepEqual(messages, ["provider endpoints: list started", "provider endpoints: list ended: available"]);
});

void test("an operator renames, turns off, turns on and removes an endpoint", async () => {
  const { config, port, list } = gateway([entry("local", "k")]);
  const send = async (fields: Record<string, unknown>, name = "moved") =>
    assert.deepEqual(await port.write(write({ name, revision: (await list())[0]!.revision, ...fields }), signal), { status: "done" });
  await send({ op: "rename", newName: "moved" }, "local");
  await send({ op: "off" });
  assert.equal((await list())[0]?.enabled, false);
  await send({ op: "on" });
  assert.equal((await list())[0]?.enabled, true);
  await send({ op: "remove" });
  assert.deepEqual(config.openai.map((left) => left.name), ["cairn-auto-guard"]);
});

void test("a remove is refused after the same name was added again with a new key", async () => {
  const { config, puts, port, list } = gateway([entry("local", "first")]);
  const revision = (await list())[0]!.revision;
  config.openai = [entry("local", "second")];
  assert.deepEqual(await port.write(write({ op: "remove", revision }), signal), { status: "changed" });
  assert.deepEqual(puts, []);
});

void test("an unrelated config write is retried once and never after a lost reply", async () => {
  const { config, puts, faults, port, list } = gateway([entry("local", "k")]);
  const off = async () => port.write(write({ op: "off", revision: (await list())[0]!.revision }), signal);
  faults.beforeWrite = () => { faults.beforeWrite = undefined; config.gemini += 1; };
  assert.deepEqual(await off(), { status: "done" });
  assert.equal(puts.length, 2);
  faults.beforeWrite = () => { config.gemini += 1; };
  config.openai = [entry("local", "k")];
  assert.deepEqual(await off(), { status: "unavailable", reason: "conflict" });
  assert.equal(puts.length, 4);
  faults.beforeWrite = undefined;
  faults.lose = "applied";
  assert.deepEqual(await off(), { status: "done" });
  assert.equal(puts.length, 5);
});

void test("a write dropped with its reply says not saved and is sent once", async () => {
  const { puts, faults, port, list } = gateway([entry("local", "k")]);
  const revision = (await list())[0]!.revision;
  faults.lose = "dropped";
  assert.deepEqual(await port.write(write({ op: "off", revision }), signal), { status: "unavailable", reason: "not-saved" });
  assert.equal(puts.length, 1);
});

void test("an entry changed or a name taken between the two attempts is not written", async () => {
  for (const [fields, other, result] of [
    [{ op: "off" }, [entry("local", "replaced")], { status: "changed" }],
    [{ op: "rename", newName: "moved" }, [entry("local", "k"), entry("moved", "other")], { status: "unavailable", reason: "name-taken" }],
  ] as const) {
    const { config, puts, faults, port, list } = gateway([entry("local", "k")]);
    const revision = (await list())[0]!.revision;
    faults.beforeWrite = () => { faults.beforeWrite = undefined; config.openai = [...other]; };
    assert.deepEqual(await port.write(write({ ...fields, revision }), signal), result);
    assert.equal(puts.length, 1);
  }
});

void test("a prefix switch that cannot be read back is unconfirmed, and one not set is not saved", async () => {
  for (const [flagUnreadable, result] of [[true, { status: "unconfirmed" }], [false, { status: "unavailable", reason: "not-saved" }]] as const) {
    const { config, faults, port, list } = gateway([entry("local", "k")]);
    config.forced = false;
    const revision = (await list())[0]!.revision;
    Object.assign(faults, { loseFlag: true, flagUnreadable });
    assert.deepEqual(await port.write(write({ op: "off", revision }), signal), result);
  }
});

void test("a second change while one runs is busy and sends nothing", async () => {
  const { puts, port, list } = gateway([entry("local", "k")]);
  const revision = (await list())[0]!.revision;
  const change = () => port.write(write({ op: "off", revision }), signal);
  assert.deepEqual(await Promise.all([change(), change()]), [{ status: "done" }, { status: "unavailable", reason: "busy" }]);
  assert.equal(puts.length, 1);
});

void test("a change's log names the endpoint as JSON and a read failure by its fixed word", async () => {
  const { faults, port, list, messages } = gateway([entry("odd\nname", "k")]);
  const revision = (await list())[0]!.revision;
  faults.readStatus = 500;
  messages.length = 0;
  await port.write(write({ op: "off", name: "odd\nname", revision }), signal);
  assert.deepEqual(messages, [
    'provider endpoints: off "odd\\nname" started', 'provider endpoints: off "odd\\nname" ended: read-failed (unreachable)',
  ]);
});

void test("a gateway without the Gemini balancer is not configured, and nothing runs", async (context) => {
  const folder = mkdtempSync(join(tmpdir(), "cairn-endpoints-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  const record = join(folder, "install-record.json");
  // Deselected, with its container still recorded.
  writeFileSync(record, JSON.stringify({ version: 1, modelGateway: { balancers: ["codex"], resources: [{
    kind: "container", name: MODEL_GATEWAY_CONTAINER_NAMES.gemini, created: true, ports: [CLIPROXYAPI_HOST_PORT],
    image: MODEL_GATEWAY_IMAGES.gemini.repoDigest, containerId: "a".repeat(64), volume: "cliproxyapi-data",
  }] } }));
  const ran: unknown[] = [];
  const open = installedGeminiManagement((args) => { ran.push(args); return Promise.resolve({ exitCode: 1, stdout: "" }); }, record);
  const port = createGatewayEndpoints({ open, onDiagnostic: () => undefined });
  assert.deepEqual(await port.list(signal), { status: "unavailable", reason: "not-configured" });
  assert.deepEqual(ran, []);
});

const CANARY = ["AIzaSy", "Canary-Zq9vKx", "Wm4tRcJd2wXeHs8"].join("");
/** The canary as text and in the forms Node's stream debug prints bytes. */
const FORMS = [CANARY, Buffer.from(CANARY).toString("hex"), Buffer.from(CANARY).toString("hex").replace(/(..)(?=.)/gu, "$1 ")];
const found = (text: string) => FORMS.some((form) => text.includes(form));

/** The balancer's Gemini pool, with what a write can meet. */
function keyPool() {
  let entries: unknown[] = [];
  let version = 0;
  const puts: unknown[] = [];
  const flags: string[] = [];
  const faults = { put: undefined as number | undefined, lose: undefined as "applied" | "dropped" | undefined, stopped: false, account: false };
  const manage: CliproxyManagement = (request) => new Promise((resolve, reject) => {
    if (faults.stopped) return reject(new CliproxyReadError("CLIProxyAPI is stopped.", "container-stopped"));
    const etag = () => `"${String(version).padStart(64, "0")}"`;
    if (request.path === "/config/routing/force-model-prefix") {
      flags.push(request.method);
      return resolve({ status: 200, etag: etag(), body: "false" });
    }
    if (request.path === "/credentials") return resolve({ status: 200, body: JSON.stringify({ files: faults.account ? [{ provider: "antigravity", name: "fixture-account" }] : [] }) });
    if (request.method === "GET") return resolve({ status: 200, etag: etag(), body: JSON.stringify(entries) });
    if (request.method !== "PUT") throw new Error("unexpected method");
    puts.push(request.body);
    if (faults.put !== undefined) return resolve({ status: faults.put, body: `refused ${JSON.stringify(request.body)}` });
    if (faults.lose !== "dropped") { entries = structuredClone(request.body) as unknown[]; version += 1; }
    if (faults.lose !== undefined) return reject(new Error(CLIPROXY_HELPER_FAILURE));
    resolve({ status: 200, etag: etag(), body: '{"status":"ok"}' });
  });
  const logged: string[] = [];
  const port = createGatewayProviderKeys({ open: () => Promise.resolve(manage), onDiagnostic: (message) => { logged.push(message); } });
  return { puts, flags, faults, logged, port, manage };
}

void test("a pasted Gemini key is not written beside a Google account", async () => {
  const { puts, faults, port } = keyPool();
  faults.account = true;
  assert.deepEqual(await port.add(CANARY, signal), { status: "unavailable", reason: "google-account" });
  assert.equal(puts.length, 0);
});

void test("a pasted Gemini key is added once, listed by fingerprint, and appears in no reply or log", async () => {
  const { puts, flags, logged, port } = keyPool();
  assert.deepEqual(await port.list(signal), { status: "available", fingerprints: [] });
  const added = await port.add(CANARY, signal);
  assert.equal(added.status, "added");
  const again = await port.add(CANARY, signal);
  assert.deepEqual(again, { status: "unavailable", reason: "already-added" });
  const listed = await port.list(signal);
  assert.ok(listed.status === "available" && added.status === "added");
  assert.deepEqual(listed.fingerprints, [added.fingerprint]);
  assert.equal(puts.length, 1);
  // Read after the key is stored, and left as it was.
  assert.deepEqual(flags, ["GET"]);
  assert.ok(logged.includes("provider keys: force-model-prefix is off"));
  assert.equal(found(JSON.stringify([added, again, listed, logged])), false);
  // The search finds the key where it is, so its silence above means something.
  assert.equal(found(JSON.stringify(puts)), true);
  assert.equal(found(FORMS[2]!), true);
});

void test("a lost or refused Gemini key write is read back, never sent twice, and quotes nothing", async () => {
  for (const [fault, expected] of [
    [{ lose: "applied" }, "added"], [{ lose: "dropped" }, "unconfirmed"], [{ put: 412 }, "conflict"],
    [{ put: 409 }, "conflict"], [{ put: 422 }, "write-refused"], [{ put: 500 }, "unconfirmed"],
  ] as const) {
    const { puts, faults, logged, port } = keyPool();
    Object.assign(faults, fault);
    const result = await port.add(CANARY, signal);
    assert.equal(result.status === "unavailable" ? result.reason : result.status, expected, JSON.stringify(fault));
    assert.equal(puts.length, 1, JSON.stringify(fault));
    assert.equal(found(JSON.stringify([result, logged])), false, JSON.stringify(fault));
  }
});

void test("a Gemini key write that outlasts its own limit is still settled by a read", async () => {
  const { manage } = keyPool();
  const limit = new AbortController();
  let held: boolean | undefined;
  const slow: CliproxyManagement = async (request, given) => {
    if (request.method !== "PUT") return await manage(request, given);
    await manage(request, given);
    limit.abort();
    held = given?.aborted === true && !signal.aborted;
    throw new Error(CLIPROXY_HELPER_FAILURE);
  };
  const port = createGatewayProviderKeys({ open: () => Promise.resolve(slow), onDiagnostic: () => undefined, writeSignal: () => limit.signal });
  assert.equal((await port.add(CANARY, signal)).status, "added");
  assert.equal(held, true, "the write was held to a limit of its own");
});

void test("a stopped gateway container reads as stopped and takes no key", async () => {
  const { puts, faults, port } = keyPool();
  faults.stopped = true;
  assert.deepEqual(await port.list(signal), { status: "unavailable", reason: "container-stopped" });
  assert.deepEqual(await port.add(CANARY, signal), { status: "unavailable", reason: "container-stopped" });
  assert.deepEqual(puts, []);
});

void test("with stream debug on, the Gemini keys port answers debug on and writes nothing", async (context) => {
  const { puts, port } = keyPool();
  const before = process.env.NODE_DEBUG;
  context.after(() => { if (before === undefined) delete process.env.NODE_DEBUG; else process.env.NODE_DEBUG = before; });
  process.env.NODE_DEBUG = "stream";
  assert.deepEqual(await port.list(signal), { status: "unavailable", reason: "debug-on" });
  assert.deepEqual(await port.add(CANARY, signal), { status: "unavailable", reason: "debug-on" });
  assert.deepEqual(puts, []);
});

void test("a second Gemini key add while one runs sends nothing", async () => {
  const { puts, port } = keyPool();
  const both = await Promise.all([port.add(CANARY, signal), port.add(CANARY, signal)]);
  assert.deepEqual(both.map((result) => result.status === "unavailable" ? result.reason : result.status), ["added", "busy"]);
  assert.equal(puts.length, 1);
});

/** A balancer holding only what a paid key write touches; a refusal quotes what it was sent. */
function paidStore() {
  let codex: unknown[] = [];
  let openai: unknown[] = [];
  let version = 0;
  const faults = { put: undefined as number | undefined, readsAfterKey: true, keySent: false, guard: false };
  const manage: CliproxyManagement = (request) => new Promise((resolve, reject) => {
    const etag = () => `"${String(version).padStart(64, "0")}"`;
    if (request.path === "/config/routing/force-model-prefix") return resolve({ status: 200, etag: etag(), body: "true" });
    if (request.method === "GET") {
      if (faults.keySent && !faults.readsAfterKey) return reject(new Error(CLIPROXY_HELPER_FAILURE));
      return resolve({ status: 200, etag: etag(), body: JSON.stringify({ codex, "openai-compatibility": openai }) });
    }
    if (request.method !== "PUT") return reject(new Error("unexpected method"));
    if (request.path === "/config/api-keys/codex") {
      faults.keySent = true;
      if (faults.put !== undefined) return resolve({ status: faults.put, body: `refused ${JSON.stringify(request.body)}` });
      codex = structuredClone(request.body) as unknown[];
    } else if (faults.guard) return resolve({ status: 500, body: "" });
    else openai = structuredClone(request.body) as unknown[];
    version += 1;
    resolve({ status: 200, etag: etag(), body: '{"status":"ok"}' });
  });
  const logged: string[] = [];
  const port = createGatewayPaidKeys({ open: () => Promise.resolve(manage), onDiagnostic: (message) => { logged.push(message); } });
  return { faults, logged, port, dropGuard: () => { openai = []; } };
}

void test("a paid OpenAI key is added, listed by name and removed, and appears in no reply or log", async () => {
  const key = ["sk", "made", "up", randomBytes(12).toString("hex")].join("-");
  const { logged, port } = paidStore();
  const added = await port.add(key, signal, "work");
  assert.equal(added.status, "added");
  const listed = await port.list(signal);
  assert.deepEqual(listed, { status: "paid", names: ["work"] });
  assert.deepEqual(await port.remove!("work", signal), { status: "removed" });
  assert.deepEqual(await port.list(signal), { status: "paid", names: [] });
  assert.equal(JSON.stringify([added, listed, logged]).includes(key), false);
});

void test("a paid key that was sent is only ever added or not confirmed", async () => {
  for (const fault of [{ put: 400 }, { put: 412 }, { put: 500 }, { put: 400, readsAfterKey: false }, { readsAfterKey: false }]) {
    const key = ["sk", "made", "up", randomBytes(12).toString("hex")].join("-");
    const { faults, logged, port } = paidStore();
    Object.assign(faults, fault);
    const result = await port.add(key, signal, "work");
    assert.deepEqual(result, { status: "unconfirmed" }, JSON.stringify(fault));
    const why = `${fault.put === undefined ? "write-answered" : `write-http-${String(fault.put)}`}, ${fault.readsAfterKey === false ? "read-unreachable" : "not-listed"}`;
    assert.ok(logged.includes(`paid keys: add ended: unconfirmed (${why})`), logged.join());
    assert.equal(JSON.stringify([result, logged]).includes(key), false, JSON.stringify(fault));
  }
});

void test("a removal whose guard cannot be stored afterwards does not read as not removed", async () => {
  const { faults, port, dropGuard } = paidStore();
  await port.add(["sk", "made", "up", randomBytes(12).toString("hex")].join("-"), signal, "work");
  dropGuard();
  faults.guard = true;
  assert.deepEqual(await port.remove!("work", signal), { status: "unconfirmed" });
  assert.deepEqual(await port.list(signal), { status: "paid", names: [] });
});
