import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GeminiGatewayCapabilities } from "../src/connector-uplink/gemini-gateway-capabilities.ts";

const nodeId = "member";
const unsupported = { supported: false, declaredAt: "2026-12-01T00:00:00.000Z" };

async function fixture(context: TestContext) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "gemini-capability-")));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const path = join(directory, "gemini-gateway-capabilities.json");
  const diagnostics: string[] = [];
  const open = () => GeminiGatewayCapabilities.open(join(directory, "fleet.json"), message => diagnostics.push(message));
  return { path, diagnostics, open };
}

void test("an unreadable capability file opens empty and emits a diagnostic", async context => {
  const { path, diagnostics, open } = await fixture(context);
  await mkdir(path);
  const store = open();
  await store.settled();
  assert.equal(store.read(nodeId, 1), undefined);
  assert.match(diagnostics.join("\n"), /Cannot read Gemini gateway capabilities/);
});

void test("a malformed capability file opens empty and emits a diagnostic", async context => {
  const { path, diagnostics, open } = await fixture(context);
  await writeFile(path, JSON.stringify([{ nodeId, credentialGeneration: 1, ...unsupported }, {}]), { mode: 0o600 });
  const store = open();
  await store.settled();
  assert.equal(store.read(nodeId, 1), undefined);
  assert.match(diagnostics.join("\n"), /invalid records/);
});

void test("a stored declaration applies only to its credential generation", async context => {
  const { path, open } = await fixture(context);
  await writeFile(path, JSON.stringify([{ nodeId, credentialGeneration: 1, ...unsupported }]), { mode: 0o600 });
  const store = open();
  assert.equal(store.read(nodeId, 1, unsupported), undefined);
  await store.settled();
  assert.equal(store.read(nodeId, 1)?.supported, false);
  assert.equal(store.read(nodeId, 2), undefined);
});

void test("a stale generation cannot overwrite a newer saved declaration", async context => {
  const { path, open } = await fixture(context);
  const store = open();
  store.record(nodeId, 2, unsupported);
  await store.settled();
  const saved = await readFile(path);
  store.record(nodeId, 1, { ...unsupported, supported: true });
  await store.settled();
  assert.deepEqual(await readFile(path), saved);
  assert.equal(store.read(nodeId, 2)?.supported, false);
});

void test("a rejected capability save leaves the next save free to complete", async context => {
  const { path, diagnostics, open } = await fixture(context);
  const store = open();
  await store.settled();
  await mkdir(path);
  store.record(nodeId, 1, { ...unsupported, supported: true });
  await store.settled();
  assert.match(diagnostics.join("\n"), /Cannot save Gemini gateway capability/);
  await rm(path, { recursive: true });
  store.record(nodeId, 1, unsupported);
  await store.settled();
  assert.equal(store.read(nodeId, 1)?.supported, false);
  assert.match(await readFile(path, "utf8"), /"supported":false/);
});
