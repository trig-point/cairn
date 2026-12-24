import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { ProviderEndpointsRequest } from "@cairn/contract";
import { MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { CLIPROXY_HELPER_FAILURE, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { installedGeminiManagement } from "../src/model-gateway/gemini-keys.ts";
import { createGatewayEndpoints } from "../src/uplink/gateway-endpoints.ts";

const signal = new AbortController().signal;
type Entry = Record<string, unknown>;

/** Behaves like the balancer: the ETag is a hash of the whole config, so any write moves it. */
function gateway(entries: Entry[]) {
  const config = { gemini: 0, openai: entries, forced: true };
  const puts: string[] = [];
  const faults = { beforeWrite: undefined as (() => void) | undefined, lose: false };
  const etag = () => `"${createHash("sha256").update(JSON.stringify(config)).digest("hex")}"`;
  const answer = (request: Parameters<CliproxyManagement>[0]) => {
    if (request.method === "GET") {
      const body = request.path === "/config/routing/force-model-prefix" ? config.forced : { "openai-compatibility": config.openai };
      return { status: 200, etag: etag(), body: JSON.stringify(body) };
    }
    faults.beforeWrite?.();
    puts.push(request.path);
    if (request.ifMatch !== etag()) return { status: 412, body: "" };
    config.openai = structuredClone(request.body) as Entry[];
    if (faults.lose) throw new Error(CLIPROXY_HELPER_FAILURE);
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
  await send({ op: "remove" });
  assert.deepEqual(config.openai, []);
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
  faults.lose = true;
  assert.deepEqual(await off(), { status: "done" });
  assert.equal(puts.length, 5);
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
