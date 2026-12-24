import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { LinearWebhookRow } from "@cairn/contract";
import { LinearWebhookRegistry, type WebhookRead } from "../src/linear-webhook-registry.ts";

const SECRET = "5e".repeat(32);
const row = (workspace: string, organizationId: string = randomUUID()): LinearWebhookRow =>
  ({ organizationId, workspace, webhookId: randomUUID(), secret: SECRET, createdAt: "2026-12-23T12:00:00.000Z" });
const flush = () => new Promise((resolve) => setImmediate(resolve));

/** A registry on one vault whose answer the test sets, with every retry held until the test runs it. */
function registryOn(answer: { read: () => Promise<string | undefined> }, connections: ConstructorParameters<typeof LinearWebhookRegistry>[1] = { connections: [], organizations: new Map() }) {
  const messages: string[] = [];
  const retries: { delayMs: number; run: () => void }[] = [];
  let loads = 0;
  const registry = new LinearWebhookRegistry({
    vault: { label: "Linear webhook", read: () => answer.read(), takeWriteLock: () => Promise.resolve({ release: () => {} }), write: (value) => { answer.read = () => Promise.resolve(value); return Promise.resolve(); } },
    retryMs: 60_000, diagnostics: (message) => messages.push(String(message)), onLoaded: () => { loads += 1; },
    schedule: (delayMs, run) => { retries.push({ delayMs, run }); return () => void retries.splice(0); },
  }, connections);
  return { registry, messages, retries, loads: () => loads };
}
const holding = (rows: readonly unknown[]) => ({ read: () => Promise.resolve(JSON.stringify(rows)) });

void test("each stored webhook belongs to the one connection of its organization, and a row with none checks nothing and is logged once by webhook ID", async () => {
  const [renamed, inConfig, gone] = [row("old-name"), row("config-ws"), row("gone-ws")];
  const cleanup = { organizationId: renamed.organizationId, webhookId: randomUUID() };
  const configOnly = { connections: [{ connectionId: "config-work", workspace: "config-ws" }, { connectionId: "bare" }], organizations: new Map<string, string>() };
  const all = { connections: [...configOnly.connections, { connectionId: "settings-work", workspace: "new-name" }], organizations: new Map([["settings-work", renamed.organizationId]]) };
  const { registry, messages } = registryOn(holding([renamed, inConfig, gone, cleanup]), configOnly);
  const names = () => registry.signers().map(({ connectionId, webhookId }) => [connectionId, webhookId]);
  registry.load();
  await flush();
  assert.deepEqual([names(), messages], [[["config-work", inConfig.webhookId]], []], "nothing is called stranded before the Settings connections are known");
  registry.connect(all);
  registry.connect(all);
  assert.deepEqual(names(), [["settings-work", renamed.webhookId], ["config-work", inConfig.webhookId]]);
  assert.deepEqual(messages, [`Linear webhook ${gone.webhookId} is not used: no single connection is for its workspace.`]);
  registry.connect(configOnly);
  assert.deepEqual(names(), [["config-work", inConfig.webhookId]], "a removed connection's secret goes with it");
});

void test("a vault that does not answer is asked again after a doubling wait, a corrupt one counts as empty meanwhile, and no message holds a secret", async () => {
  const stored = row("config-ws");
  const answer = { read: (): Promise<string | undefined> => Promise.reject(new Error(`Keychain refused ${SECRET}`)) };
  const { registry, messages, retries, loads } = registryOn(answer, { connections: [{ connectionId: "config-work", workspace: "config-ws" }], organizations: new Map() });
  registry.load();
  await flush();
  retries.at(-1)!.run();
  await flush();
  assert.deepEqual([registry.loading, loads()], [true, 0]);
  answer.read = () => Promise.resolve(JSON.stringify([{ ...stored, note: "extra" }]));
  retries.at(-1)!.run();
  await flush();
  assert.deepEqual([registry.loading, registry.signers()], [false, []]);
  answer.read = holding([stored]).read;
  retries.at(-1)!.run();
  await flush();
  assert.deepEqual([registry.signers().map(({ webhookId }) => webhookId), retries.map(({ delayMs }) => delayMs)], [[stored.webhookId], [60_000, 120_000, 240_000]]);
  assert.deepEqual(messages, ["Linear webhooks from Settings are off: Linear webhook credential store unavailable.", "Linear webhooks from Settings are off: Linear webhook credential store unreadable."]);
});

void test("a connection is paused only on Linear's own answer: a failed read or an hour with no room keeps the last state, and an unknown webhook clears it", async () => {
  const { registry, messages } = registryOn(holding([row("config-ws")]), { connections: [{ connectionId: "config-work", workspace: "config-ws" }], organizations: new Map() });
  registry.load();
  await flush();
  const after = async (read: WebhookRead) => {
    await registry.read("config-work", { readWebhook: () => Promise.resolve(read) }, new AbortController().signal);
    return registry.paused().length === 1;
  };
  const [on, off] = [{ kind: "read", paused: false }, { kind: "read", paused: true }] as const;
  const steps: readonly (readonly [WebhookRead, boolean])[] = [
    [{ kind: "failed", reason: "http-500" }, false], [off, true], [{ kind: "failed", reason: "http-500" }, true], [{ kind: "quota", reason: "hourly-request-budget" }, true],
    [on, false], [off, true], [{ kind: "unknown" }, false],
  ];
  for (const [index, [read, paused]] of steps.entries()) assert.equal(await after(read), paused, `step ${index}: ${read.kind}`);
  assert.deepEqual(messages, ["Linear webhook of config-work could not be read: http-500.", "Linear webhook of config-work could not be read: http-500."]);

  await after(off);
  const late = Promise.withResolvers<WebhookRead>();
  const reading = registry.read("config-work", { readWebhook: () => late.promise }, new AbortController().signal);
  const forgotten = registry.forget("config-work");
  assert.deepEqual(registry.paused(), []);
  late.resolve(off);
  await Promise.all([reading, forgotten]);
  assert.deepEqual(registry.paused(), [], "an answer that arrives after the connection was held changes nothing");
});

void test("a webhook being created is not read, and a save that finds the vault gone writes one line and keeps the rows it holds", async () => {
  const [stored, added] = [row("config-ws"), row("other-ws")];
  const answer: { read: () => Promise<string | undefined> } = holding([stored]);
  const { registry, messages } = registryOn(answer, { connections: [{ connectionId: "config-work", workspace: "config-ws" }], organizations: new Map() });
  registry.load();
  await flush();
  const asked: string[] = [];
  const read = () => registry.read("config-work", { readWebhook: (webhookId) => { asked.push(webhookId); return Promise.resolve({ kind: "read", paused: false }); } }, new AbortController().signal);
  await registry.creating(stored.webhookId, read);
  assert.deepEqual([asked, registry.state("config-work")], [[], "unknown"]);
  await read();
  assert.deepEqual([asked, registry.state("config-work")], [[stored.webhookId], "on"]);
  answer.read = () => Promise.resolve(undefined);
  assert.equal(await registry.save((rows) => [...rows, added]), undefined);
  assert.equal(await registry.save((rows) => rows), undefined);
  assert.deepEqual([messages, JSON.parse((await answer.read())!)], [["The stored Linear webhooks were missing and are saved again."], [stored, added]]);
});
