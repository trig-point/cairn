import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { channel } from "node:diagnostics_channel";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request, Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import type { CairnConfig } from "@cairn/contract/config";
import type { inspectNativeFile } from "@cairn/host-service";
import type { TrackedItem } from "@cairn/contract/tracked-work";
import { linearEventHints, linearWebhookRoute, type TrackedProject, type WebhookSigner } from "../src/linear-webhook.ts";
import { startWebhookListener, WEBHOOK_BODY_BYTES } from "../src/webhook-listener.ts";
import { WEBHOOK_PROBE_HEADER } from "../src/linear-webhook-registry.ts";
import { readPrivateSecret } from "../src/private-secret.ts";
import { startWebhooks, webhookGate } from "../src/webhooks.ts";
import { WebhookStore } from "../src/webhook-store.ts";
import { linearWebhooksVault } from "../src/credential-vault.ts";
import { LinearQuota } from "../src/tracked-work-linear-quota.ts";
import { startTrackedWork } from "../src/tracked-work-refresh.ts";
import { TrackedWorkStore, trackedWorkStorePath } from "../src/tracked-work-store.ts";
import { fakeLinear, issue } from "./tracked-work-linear-fake.mts";
import { TEST_HANG_CEILING_MILLISECONDS, withTestDeadline } from "./helpers.mts";
import { makeNonPrivate, privateTempDirectory } from "./private-file-fixtures.mts";

// The private-file check compares the real path, and macOS reaches the temp directory through a symlink.
const directory = realpathSync(await privateTempDirectory(join(tmpdir(), "linear-webhook-")));
const stores: WebhookStore[] = [];
after(() => {
  for (const store of stores) store.close();
  rmSync(directory, { recursive: true, force: true });
});
const SECRET = "lin_wh_fixture_secret";
const ORGANIZATION = "0b8f8f3e-5a8e-4a43-9c0e-1d2b3c4d5e6f";
const NOW = Date.parse("2026-12-07T20:00:00.000Z");
const DELIVERY = "6a1c2f4e-8b7d-4c3a-9e2f-0a1b2c3d4e5f";

function project(externalId: string, members: readonly Readonly<{ id: string; blockedBy?: readonly string[] }>[] = [], connectionId = "linear-work", canonicalProjectId: string | null = null): TrackedProject {
  return {
    item: { projectRef: { connectionId, externalId }, canonicalProjectId } as TrackedItem,
    members: members.map(({ id, blockedBy = [] }) => ({
      issueRef: { connectionId, externalId: id }, presence: "present",
      blockedBy: blockedBy.map((blocker) => ({ issueRef: { connectionId, externalId: blocker } })),
    })) as unknown as TrackedProject["members"],
  };
}

function issueEvent(fields: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    action: "update", type: "Issue", createdAt: "2026-12-07T19:59:59.000Z", organizationId: ORGANIZATION, webhookId: "webhook-1",
    webhookTimestamp: NOW, data: { id: "issue-1", projectId: "project-a" }, ...fields,
  };
}

type Sent = Readonly<{ body?: string; secret?: string | null; deliveryId?: string; method?: string; path?: string; length?: number; chunked?: true; headers?: Readonly<Record<string, string>> }>;

/** Every reply body the sender has seen, which stays empty: a reply is a status only. */
const replyBodies: Buffer[] = [];

/** Sends one request and resolves to its status, or "lost" when the connection closes without a reply. */
function send(port: number, sent: Sent): Promise<number | "lost"> {
  const body = sent.body ?? JSON.stringify(issueEvent());
  const secret = sent.secret === undefined ? SECRET : sent.secret;
  const headers: Record<string, string> = { "content-type": "application/json", "linear-delivery": sent.deliveryId ?? DELIVERY, ...sent.headers };
  if (secret !== null) headers["linear-signature"] = createHmac("sha256", secret).update(body).digest("hex");
  if (sent.length !== undefined) headers["content-length"] = String(sent.length);
  if (sent.chunked) headers["transfer-encoding"] = "chunked";
  return new Promise((resolve) => {
    const outgoing = request({ host: "127.0.0.1", port, path: sent.path ?? "/linear", method: sent.method ?? "POST", headers }, (response) => {
      response.on("data", (chunk: Buffer) => replyBodies.push(chunk));
      resolve(response.statusCode ?? 0);
    });
    outgoing.on("error", () => resolve("lost"));
    outgoing.end(sent.length === undefined ? body : undefined);
  });
}

function openStore(): WebhookStore {
  const store = WebhookStore.open(join(directory, `hooks-${stores.length}.sqlite`));
  stores.push(store);
  return store;
}

const CONFIGURED: WebhookSigner = { connectionId: "linear-work", organizationId: ORGANIZATION, secret: SECRET };

async function listen(options: Readonly<{ signers?: readonly WebhookSigner[]; loading?: boolean; tracked?: readonly TrackedProject[]; onAccepted?: () => void; store?: WebhookStore; now?: () => number; afterAccept?: () => void; connected?: () => boolean }> = {}) {
  const store = options.store ?? openStore();
  const route = linearWebhookRoute({
    signers: () => options.signers ?? [CONFIGURED], loading: () => options.loading ?? false, now: options.now ?? (() => NOW), onAccepted: options.onAccepted ?? (() => {}),
    tracked: () => options.tracked ?? [project("project-a", [{ id: "issue-1" }])], connected: options.connected ?? (() => true),
    store: { accept: (delivery, now) => { const result = store.accept(delivery, now); options.afterAccept?.(); return result; } } as WebhookStore,
  });
  const listener = await startWebhookListener({ port: 0, routes: new Map([["/linear", route]]), log: () => {} });
  return { store, listener };
}

void test("the listener reads only signed, current, same-workspace Linear deliveries on POST /linear, once each", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const other = JSON.stringify(issueEvent({ createdAt: "2026-12-07T19:59:58.000Z" }));
  const rows: readonly Readonly<{ name: string; steps: readonly (Sent & { status: number })[]; generation: number | null; connected?: boolean }>[] = [
    { name: "a valid signature is accepted", steps: [{ status: 200 }], generation: 1 },
    { name: "CAI-5821: a delivery for a connection removed in Settings is refused", steps: [{ status: 404 }], generation: null, connected: false },
    { name: "a signature from another secret is refused", steps: [{ secret: "another-secret", status: 401 }], generation: null },
    { name: "an unsigned body is refused", steps: [{ secret: null, status: 401 }], generation: null },
    { name: "a delivery sent over a minute ago is refused", steps: [{ body: JSON.stringify(issueEvent({ webhookTimestamp: NOW - 60_001 })), status: 400 }], generation: null },
    { name: "another workspace's signed delivery is refused", steps: [{ body: JSON.stringify(issueEvent({ organizationId: DELIVERY })), status: 403 }], generation: null },
    { name: "a repeated delivery is acknowledged with no new work", steps: [{ status: 200 }, { status: 200 }], generation: 1 },
    { name: "a delivery ID reused for another event is refused", steps: [{ status: 200 }, { body: other, status: 409 }], generation: 1 },
    { name: "a new delivery of the same project adds a generation", steps: [{ status: 200 }, { body: other, deliveryId: "7b2d3f5a-9c8e-4d4b-8f3a-1b2c3d4e5f60", status: 200 }], generation: 2 },
    { name: "GET, another path and a query string get 404", steps: [{ method: "GET", status: 404 }, { path: "/github", status: 404 }, { path: "/linear?x=1", status: 404 }], generation: null },
    { name: "a body over the byte bound is refused", steps: [{ length: WEBHOOK_BODY_BYTES + 1, status: 413 }], generation: null },
    { name: "a streamed body with no declared length over the byte bound is refused", steps: [{ chunked: true, body: "x".repeat(WEBHOOK_BODY_BYTES + 1), status: 413 }], generation: null },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const { store, listener } = await listen({ connected: () => row.connected ?? true });
      try {
        for (const step of row.steps) assert.equal(await send(listener.port, step), step.status);
        assert.deepEqual(store.pending().map((pending) => pending.generation), row.generation === null ? [] : [row.generation]);
      } finally { await listener.close(); }
    });
  }
});

void test("a delivery is read only when exactly one stored secret signed it, and only for that secret's own webhook and workspace", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  const stored = (connectionId: string, secret: string): Required<WebhookSigner> => ({ connectionId, organizationId: randomUUID(), webhookId: randomUUID(), secret });
  const [first, second] = [stored("first", "1a".repeat(32)), stored("second", "2b".repeat(32))];
  const from = ({ organizationId, webhookId }: Required<WebhookSigner>) => JSON.stringify(issueEvent({ organizationId, webhookId }));
  const rows: readonly Readonly<{ name: string; signers?: readonly WebhookSigner[]; loading?: true; body: string; secret: string; status: number; read?: string }>[] = [
    { name: "the first secret's own delivery reaches the first connection", body: from(first), secret: first.secret, status: 200, read: "first" },
    { name: "the second secret's own delivery reaches the second connection", body: from(second), secret: second.secret, status: 200, read: "second" },
    { name: "a stored secret beside the config file's still leaves the file's working", body: JSON.stringify(issueEvent()), secret: SECRET, status: 200, read: "linear-work" },
    { name: "another organization's delivery is refused", body: from({ ...first, organizationId: second.organizationId }), secret: first.secret, status: 401 },
    { name: "another webhook's delivery is refused", body: from({ ...first, webhookId: second.webhookId }), secret: first.secret, status: 401 },
    { name: "a signature that matches no secret is refused", body: from(first), secret: "3c".repeat(32), status: 401 },
    { name: "a secret stored twice signs for neither", signers: [first, { ...second, secret: first.secret }], body: from(first), secret: first.secret, status: 401 },
    { name: "with no stored secret everything is refused", signers: [], body: from(first), secret: first.secret, status: 401 },
    { name: "a delivery no secret signed is asked for again while the vault loads", loading: true, body: from(first), secret: "3c".repeat(32), status: 503 },
    { name: "a delivery a known secret signed is accepted while the vault loads", loading: true, body: from(first), secret: first.secret, status: 200, read: "first" },
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const { store, listener } = await listen({ signers: row.signers ?? [CONFIGURED, first, second], loading: row.loading ?? false,
        tracked: ["linear-work", "first", "second"].map((connectionId) => project("project-a", [{ id: "issue-1" }], connectionId)) });
      try {
        assert.equal(await send(listener.port, row), row.status);
        assert.deepEqual(store.pending().map(({ projectRef }) => projectRef.connectionId), row.read === undefined ? [] : [row.read]);
      } finally { await listener.close(); }
    });
  }
});

void test("a signed delivery that touches no tracked project gets 200, stores no receipt and wakes nothing", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  let wakes = 0;
  const woken = Promise.withResolvers<void>();
  const { store, listener } = await listen({ onAccepted: () => { wakes += 1; woken.resolve(); } });
  try {
    assert.equal(await send(listener.port, { body: JSON.stringify(issueEvent({ data: { id: "elsewhere" } })) }), 200);
    assert.deepEqual(store.pending(), []);
    // The same delivery ID on another event is a 409 only if the first one left a receipt.
    assert.equal(await send(listener.port, {}), 200);
    await woken.promise;
    assert.equal(wakes, 1);
  } finally { await listener.close(); }
});

void test("a delivery committed before its reply was lost, then retried after the timestamp window, gets 200 and no new work", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  let closing: Promise<void> | undefined;
  const first = await listen({ afterAccept: () => { closing ??= first.listener.close(); } });
  assert.equal(await send(first.listener.port, {}), "lost");
  await closing;
  const retry = await listen({ store: first.store, now: () => NOW + 7 * 60 * 60_000 });
  try {
    assert.equal(await send(retry.listener.port, {}), 200);
    assert.deepEqual(first.store.pending().map((pending) => pending.generation), [1]);
  } finally { await retry.listener.close(); }
});

// Each project's slug (what the form stores) and Linear UUID differ, so a match on the wrong kind cannot pass.
const SLUG = { a: "0a1b2c3d4e5f", b: "1b2c3d4e5f60", c: "2c3d4e5f6071", d: "3d4e5f607182", e: "4e5f60718293" } as const;
const UUID_OF = {
  a: "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e70", b: "8e1f0a3c-2b5d-4c7e-9f60-1a2b3c4d5e6f", c: "c3d4e5f6-0718-4a29-b3c4-d5e6f7081920", e: "e5f60718-293a-4b4c-8d5e-6f708192a3b4",
} as const;

void test("a Linear event routes to the tracked projects it touches on its own connection", () => {
  const tracked = [
    project(SLUG.a, [{ id: "issue-1" }, { id: "issue-2" }], "linear-work", UUID_OF.a),
    project(SLUG.b, [{ id: "issue-3", blockedBy: ["outside-9"] }, { id: "issue-4" }], "linear-work", UUID_OF.b),
    project(SLUG.c, [], "linear-work", UUID_OF.c),
    project(SLUG.d),
    project(SLUG.a, [{ id: "issue-1" }], "linear-other", UUID_OF.a),
    project(SLUG.e, [], "linear-other", UUID_OF.e),
  ];
  const rows: readonly Readonly<{ name: string; event: Record<string, unknown>; hints: readonly (readonly [string, readonly string[]])[] }>[] = [
    { name: "an issue moved between projects reaches its source by membership and its destination by the stored project ID",
      event: { type: "Issue", data: { id: "issue-3", projectId: UUID_OF.c }, updatedFrom: { projectId: UUID_OF.b } }, hints: [[SLUG.b, []], [SLUG.c, []]] },
    { name: "an issue no tracked membership holds reaches the project its project ID names",
      event: { type: "Issue", data: { id: "new-5", projectId: UUID_OF.c } }, hints: [[SLUG.c, []]] },
    { name: "an issue held by no cached membership reaches both sides of its move by project ID",
      event: { type: "Issue", data: { id: "new-6", projectId: UUID_OF.c }, updatedFrom: { projectId: UUID_OF.a } }, hints: [[SLUG.a, []], [SLUG.c, []]] },
    { name: "an issue moved out to no project reaches only its source",
      event: { type: "Issue", data: { id: "new-7" }, updatedFrom: { projectId: UUID_OF.a } }, hints: [[SLUG.a, []]] },
    { name: "an issue whose project ID is now null reaches the source its previous project ID names",
      event: { type: "Issue", data: { id: "new-8", projectId: null }, updatedFrom: { projectId: UUID_OF.c } }, hints: [[SLUG.c, []]] },
    { name: "a held issue also named by its project ID gives one hint",
      event: { type: "Issue", data: { id: "issue-3", projectId: UUID_OF.b } }, hints: [[SLUG.b, []]] },
    { name: "an outside blocker named by its project's ID keeps the members it forces in one hint",
      event: { type: "Issue", data: { id: "outside-9", projectId: UUID_OF.b } }, hints: [[SLUG.b, ["issue-3"]]] },
    { name: "a project ID in upper case still matches", event: { type: "Project", data: { id: UUID_OF.c.toUpperCase() } }, hints: [[SLUG.c, []]] },
    { name: "an issue that left its project reaches the project whose membership holds it",
      event: { type: "Issue", action: "remove", data: { id: "issue-2" } }, hints: [[SLUG.a, []]] },
    { name: "an outside blocker forces the members it blocks", event: { type: "Issue", data: { id: "outside-9" } }, hints: [[SLUG.b, ["issue-3"]]] },
    { name: "an attachment forces its member's link scope", event: { type: "Attachment", data: { id: "attachment-1", issueId: "issue-4" } }, hints: [[SLUG.b, ["issue-4"]]] },
    { name: "an attachment with no parent issue reaches nothing", event: { type: "Attachment", action: "remove", data: { id: "attachment-1" } }, hints: [] },
    { name: "a project event reaches the project with that stored ID", event: { type: "Project", data: { id: UUID_OF.c } }, hints: [[SLUG.c, []]] },
    { name: "a project event naming a slug matches nothing", event: { type: "Project", data: { id: SLUG.c } }, hints: [] },
    { name: "an issue naming a slug as its project matches nothing", event: { type: "Issue", data: { id: "new-9", projectId: SLUG.c }, updatedFrom: { projectId: SLUG.a } }, hints: [] },
    { name: "a project ID stored only on another connection matches nothing", event: { type: "Project", data: { id: UUID_OF.e } }, hints: [] },
    { name: "a project with no stored ID matches no null, absent or empty project field",
      event: { type: "Issue", data: { id: "new-10", projectId: null }, updatedFrom: { projectId: "" } }, hints: [] },
    { name: "a project event with an empty ID matches nothing", event: { type: "Project", data: { id: "" } }, hints: [] },
    { name: "a project update has no route", event: { type: "ProjectUpdate", data: { id: "update-1", projectId: UUID_OF.c } }, hints: [] },
    { name: "a comment has no page consumer", event: { type: "Comment", data: { id: "comment-1", issueId: "issue-1" } }, hints: [] },
    { name: "a label definition has no page consumer", event: { type: "IssueLabel", data: { id: "label-1" } }, hints: [] },
  ];
  for (const row of rows) {
    const hints = linearEventHints("linear-work", row.event, tracked);
    assert.deepEqual(hints.map((hint) => [hint.projectRef.externalId, hint.forcedIssueIds]), row.hints, row.name);
    assert.ok(hints.every((hint) => hint.projectRef.connectionId === "linear-work"), row.name);
  }
});

void test("a missing private secret keeps the read error for the caller", async () => {
  const result = await readPrivateSecret(join(directory, "missing.secret"));
  assert.equal(typeof result === "object" && (result.cause as NodeJS.ErrnoException | undefined)?.code, "ENOENT");
  const path = join(directory, "inspection-rejected.secret");
  writeFileSync(path, SECRET, { mode: 0o600 });
  const cause = new Error("inspection failed");
  const refused = await readPrivateSecret(path, () => Promise.reject(cause), "win32");
  assert.ok(typeof refused === "object");
  assert.equal(refused.cause, cause);
  assert.ok(!refused.refused.includes(SECRET));
});

void test("one startup gate turns webhooks on only for a valid block on a free port with a private secret file", async (context) => {
  const privatePath = join(directory, "private.secret");
  writeFileSync(privatePath, SECRET, { mode: 0o600 });
  const writablePath = join(directory, "writable.secret");
  writeFileSync(writablePath, SECRET, { mode: 0o600 });
  chmodSync(writablePath, 0o666);
  const readableDirectory = join(directory, "readable");
  mkdirSync(readableDirectory);
  if (process.platform === "win32") await makeNonPrivate(readableDirectory);
  const readablePath = join(readableDirectory, "readable.secret");
  writeFileSync(readablePath, SECRET, { mode: 0o600 });
  chmodSync(readablePath, 0o644);
  const config = (webhooks: unknown, extra: object = {}) => ({ sidecar: { port: 18788, linear: { connections: { "linear-work": {} } }, webhooks }, modelRelay: { port: 18790 }, daemon: { nodeId: "host-node" }, ...extra }) as unknown as CairnConfig;
  const linear = (secretPath: string) => ({ connectionId: "linear-work", organizationId: ORGANIZATION, secretPath });
  const unverifiable = (() => Promise.resolve({ kind: "unreadable", reason: "WINDOWS_HELPER_FAILED" })) as unknown as typeof inspectNativeFile;
  const rows: readonly Readonly<{ name: string; webhooks: unknown; extra?: object; inspect?: typeof inspectNativeFile; platform?: NodeJS.Platform; reason: RegExp | null }>[] = [
    { name: "a private secret file on a free port turns webhooks on", webhooks: { port: 18789, linear: linear(privatePath) }, reason: null },
    { name: "an invalid webhook block turns off only webhooks", webhooks: { port: "18789", linear: linear(privatePath) }, reason: /^invalid settings at sidecar\.webhooks\.port$/u },
    { name: "a webhook port the sidecar already binds turns webhooks off", webhooks: { port: 18788, linear: linear(privatePath) }, reason: /^port 18788 is already configured/u },
    { name: "a webhook port the model relay binds turns webhooks off", webhooks: { port: 18790, linear: linear(privatePath) }, reason: /^port 18790 is already configured/u },
    { name: "a webhook port a gateway client listener binds turns webhooks off", webhooks: { port: 18795, linear: linear(privatePath) },
      extra: { connector: { modelGateway: { mode: "client", claude: { port: 18795 } } } }, reason: /^port 18795 is already configured/u },
    { name: "a webhook port equal to the default relay port turns webhooks off when no relay block is set", webhooks: { port: 8424, linear: linear(privatePath) },
      extra: { modelRelay: undefined }, reason: /^port 8424 is already configured/u },
    { name: "a secret file whose access cannot be verified on Windows turns webhooks off", webhooks: { port: 18789, linear: linear(privatePath) },
      inspect: unverifiable, platform: "win32", reason: /could not be verified as private/u },
    { name: "a secret file other users can read turns webhooks off", webhooks: { port: 18789, linear: linear(readablePath) },
      reason: process.platform === "win32" ? /could not be verified as private/u : /is open to other users/u },
    ...process.platform === "win32" ? [] : [
      { name: "a secret file other users can write turns webhooks off", webhooks: { port: 18789, linear: linear(writablePath) }, reason: /is open to other users/u },
    ],
  ];
  for (const row of rows) {
    await context.test(row.name, async () => {
      const gate = await webhookGate(config(row.webhooks, row.extra), row.inspect, row.platform);
      if (row.reason === null) return assert.deepEqual(gate, { on: true, port: 18789, linear: linear(privatePath), secret: SECRET });
      assert.ok(!gate.on && gate.reason !== undefined && row.reason.test(gate.reason) && !gate.reason.includes(SECRET), JSON.stringify(gate));
    });
  }
  await context.test("a Claude-only gateway leaves the Codex client port free for a webhook", async () => {
    const claudeOnly = { connector: { modelGateway: { mode: "client", claude: { port: 18795 } } } };
    const gate = await webhookGate(config({ port: 12455, linear: linear(privatePath) }, claudeOnly));
    assert.deepEqual(gate, { on: true, port: 12455, linear: linear(privatePath), secret: SECRET });
  });
  await context.test("a webhook block with no Linear settings is off with nothing to report", async () => {
    const messages: unknown[] = [];
    assert.deepEqual(await webhookGate(config({ port: 18789 })), { on: false });
    await startWebhooks({ config: config({ port: 18789 }), statePath: join(directory, "no-linear-state"), tracked: () => [], diagnostics: (message) => messages.push(message) })();
    assert.deepEqual(messages, []);
  });
  await context.test("where Settings can store webhooks, a bad Linear block or secret file drops only its own secret, and a taken port still turns webhooks off", async () => {
    const gate = (webhooks: unknown) => webhookGate(config(webhooks), undefined, undefined, undefined, true);
    assert.deepEqual(await gate({ port: 18789 }), { on: true, port: 18789 });
    assert.deepEqual(await gate({ port: 18789, linear: { connectionId: 7 } }), { on: true, port: 18789,
      dropped: "invalid settings at sidecar.webhooks.linear.connectionId, sidecar.webhooks.linear.organizationId, sidecar.webhooks.linear.secretPath" });
    const absent = join(directory, "absent.secret");
    assert.deepEqual(await gate({ port: 18789, linear: linear(absent) }), { on: true, port: 18789, dropped: `the secret file ${absent} could not be verified as private to this user` });
    assert.deepEqual(await gate({ port: 18789, linear: linear(privatePath) }), { on: true, port: 18789, linear: linear(privatePath), secret: SECRET });
    for (const taken of [await gate({ port: 18788 }), await webhookGate(config({ port: 18788 }))]) assert.deepEqual(taken, { on: false, reason: "port 18788 is already configured for another listener" });
    assert.deepEqual(await gate({ port: "18789" }), { on: false, reason: "invalid settings at sidecar.webhooks.port" });
  });
  await context.test("an off gate opens no store and logs one line", async () => {
    const messages: unknown[] = [];
    const statePath = join(directory, "gate-state");
    await startWebhooks({ config: config({ port: "18789" }), statePath, tracked: () => [], diagnostics: (message) => messages.push(message) })();
    assert.deepEqual(messages, ["Webhooks are off: invalid settings at sidecar.webhooks.port."]);
    assert.equal(existsSync(`${statePath}.webhooks`), false);
  });
});

const WEBHOOK_LISTEN_EVENT = "tracing:net.server.listen:asyncStart";
const waitForWebhookOpen = (queued: Promise<() => void>, starting: Promise<unknown>): Promise<() => void> =>
  Promise.race([queued, starting.then(() => { throw new Error("Webhook started before open"); })]);

async function startWithWebhookListener(
  optionsForPort: (port: number) => Parameters<typeof startTrackedWork>[0],
  releaseRead?: () => void,
) {
  const ports: number[] = [];
  for (let attempt = 1; ; attempt++) {
    const probe = createServer();
    const ready = once(probe, "listening");
    probe.listen(0, "127.0.0.1");
    await withTestDeadline(ready, "Waiting for a loopback webhook test port");
    const port = (probe.address() as { port: number }).port;
    ports.push(port);
    await withTestDeadline(new Promise<void>((resolve, reject) => {
      probe.close((error) => error === undefined ? resolve() : reject(error));
    }), `Waiting for the test probe to release port ${port}`);
    const result = await startWebhookAttempt(port, optionsForPort(port), releaseRead);
    if (result.kind === "listening") return { port, started: result.started };
    if (attempt === 3 || !(result.error instanceof Error) || !("code" in result.error) || result.error.code !== "EADDRINUSE") {
      throw new Error(`Sidecar webhook listener failed to bind ports ${ports.join(", ")}: ${String(result.error)}`);
    }
  }
}

async function startWebhookAttempt(port: number, options: Parameters<typeof startTrackedWork>[0], releaseRead?: () => void) {
  const binding = Promise.withResolvers<{ error: unknown } | { off: string } | undefined>();
  const listening = channel(WEBHOOK_LISTEN_EVENT);
  const abort = new AbortController();
  const observe = (message: unknown) => {
    const attempt = message as { server: unknown; options?: { port?: number; host?: string } };
    if (!(attempt.server instanceof Server) || attempt.options?.port !== port || attempt.options.host !== "127.0.0.1") return;
    void once(attempt.server, "listening", { signal: abort.signal }).then(
      () => binding.resolve(undefined),
      (error: unknown) => binding.resolve({ error }),
    );
  };
  listening.subscribe(observe);
  let started: Awaited<ReturnType<typeof startTrackedWork>> | undefined;
  try {
    started = await startTrackedWork({ ...options, diagnostics: (message) => {
      options.diagnostics(message);
      if (typeof message === "string" && message.startsWith("Webhooks are off:")) binding.resolve({ off: message });
    } });
    const result = await withTestDeadline(binding.promise, `Waiting for ${WEBHOOK_LISTEN_EVENT} and the sidecar webhook listener on port ${port} (Node ${process.version})`);
    if (result === undefined) {
      const running = started;
      started = undefined;
      return { kind: "listening" as const, started: running };
    }
    if ("off" in result) throw new Error(`Sidecar webhook listener on port ${port}: ${result.off}`);
    return { kind: "bind-error" as const, error: result.error };
  } finally {
    listening.unsubscribe(observe);
    abort.abort();
    if (started !== undefined) {
      releaseRead?.();
      await started.stop();
    }
  }
}

void test("CAI-5821: webhooks run for a connection that only Settings holds, and a delivery after its removal gets 404", async () => {
  const secretPath = join(directory, "settings.secret");
  writeFileSync(secretPath, SECRET, { mode: 0o600 });
  const rows = [{ name: "settings-work", workspace: "settings-ws", organizationId: ORGANIZATION, key: "lin_api_fixture", generation: DELIVERY, checkedAt: new Date(NOW).toISOString() }];
  let saved = JSON.stringify(rows);
  const vault = { label: "Linear", read: () => Promise.resolve(saved), takeWriteLock: () => Promise.resolve(undefined), write: (value: string) => { saved = value; return Promise.resolve(); } };
  const messages: string[] = [];
  const { port, started } = await startWithWebhookListener((port) => {
    messages.length = 0;
    return {
      config: { sidecar: { port: 18788, webhooks: { port, linear: { connectionId: "settings-work", organizationId: ORGANIZATION, secretPath } } }, modelRelay: { port: 18790 }, daemon: { nodeId: "host-node" } } as unknown as CairnConfig,
      statePath: join(directory, "settings-webhook-state"), diagnostics: (message) => messages.push(String(message)), quota: new LinearQuota(() => new Date(NOW)),
      linearVault: vault, fetchRequest: (() => Promise.reject(new Error("offline"))),
    };
  });
  try {
    while (!started.access!.connections.some((connection) => connection.connectionId === "settings-work")) await new Promise<void>((resolve) => setImmediate(resolve));
    const fresh = { body: JSON.stringify(issueEvent({ webhookTimestamp: Date.now() })) };
    const status = await send(port, fresh);
    assert.deepEqual([status, messages.filter((message) => message.startsWith("Webhooks"))], [200, []]);
    await started.linear!.change(rows, [], () => vault.write("[]"));
    assert.equal(await send(port, { ...fresh, deliveryId: "7b2d3f5a-9c8e-4d4b-8f3a-1b2c3d4e5f60" }), 404);
  } finally {
    await started.stop();
  }
});

void test("CAI-5821: a signed delivery for a Settings connection gets 503 until startup has read the vault, and 200 after", async () => {
  const secretPath = join(directory, "loading.secret");
  writeFileSync(secretPath, SECRET, { mode: 0o600 });
  const rows = [{ name: "settings-work", workspace: "settings-ws", organizationId: ORGANIZATION, key: "lin_api_fixture", generation: DELIVERY, checkedAt: new Date(NOW).toISOString() }];
  let startupRead = Promise.withResolvers<string | undefined>();
  const messages: string[] = [];
  const { port, started } = await startWithWebhookListener((port) => {
    messages.length = 0;
    startupRead = Promise.withResolvers<string | undefined>();
    const { promise } = startupRead;
    return {
      config: { sidecar: { port: 18788, webhooks: { port, linear: { connectionId: "settings-work", organizationId: ORGANIZATION, secretPath } } }, modelRelay: { port: 18790 }, daemon: { nodeId: "host-node" } } as unknown as CairnConfig,
      statePath: join(directory, "loading-webhook-state"), diagnostics: (message) => messages.push(String(message)), quota: new LinearQuota(() => new Date(NOW)),
      linearVault: { label: "Linear", read: () => promise, takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() },
      fetchRequest: (() => Promise.reject(new Error("offline"))),
    };
  }, () => startupRead.resolve(undefined));
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const fresh = { body: JSON.stringify(issueEvent({ webhookTimestamp: Date.now() })) };
    const status = await send(port, fresh);
    assert.deepEqual([status, messages.filter((message) => message.startsWith("Webhooks"))], [503, []]);
    startupRead.resolve(JSON.stringify(rows));
    while (!started.access!.connections.some((connection) => connection.connectionId === "settings-work")) await nextTurn();
    assert.equal(await send(port, fresh), 200);
  } finally {
    startupRead.resolve(undefined);
    await started.stop();
  }
});

void test("a signed delivery over loopback is answered, then its project is read early and its stored signal is gone, and a signal left by a stop is read after the restart", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const [secretPath, tokenPath, statePath] = ["signal.secret", "signal.key", "signal-state"].map((name) => join(directory, name)) as [string, string, string];
  for (const path of [secretPath, tokenPath]) writeFileSync(path, SECRET, { mode: 0o600 });
  const seeded = TrackedWorkStore.open(trackedWorkStorePath(statePath));
  if (seeded.kind !== "opened") return assert.fail(seeded.kind);
  seeded.store.register({ projectRef: { connectionId: "linear-work", externalId: "project-a" }, words: "Ship it", tier: "standard", doneCheck: { kind: "merged-prs" } });
  seeded.store.close();
  let offline = false;
  const messages: string[] = [];
  const optionsForPort = (port: number) => ({
    config: { sidecar: { port: 18788, linear: { connections: { "linear-work": { tokenPath, reviewStates: {}, pullRequestConnectionId: "github-work", refreshIntervalSeconds: 3_600 } } },
      webhooks: { port, linear: { connectionId: "linear-work", organizationId: ORGANIZATION, secretPath } } }, modelRelay: { port: 18790 }, daemon: { nodeId: "host-node" } } as unknown as CairnConfig,
    statePath, diagnostics: (message: unknown) => messages.push(String(message)), quota: new LinearQuota(() => new Date()),
    fetchRequest: ((url: string, init: RequestInit) => offline ? Promise.reject(new Error("offline")) : fakeLinear({ issues: [issue("issue-1")] }).fetchRequest(url, init)) as typeof fetch,
  });
  const logged = async (pattern: RegExp) => { while (!messages.some((message) => pattern.test(message))) await new Promise<void>((resolve) => setImmediate(resolve)); };
  const waiting = () => {
    const store = WebhookStore.open(`${statePath}.webhooks`);
    try { return store.pending().map(({ projectRef }) => projectRef.externalId); } finally { store.close(); }
  };
  const first = await startWithWebhookListener(optionsForPort);
  try {
    await logged(/project-a: read,/u);
    assert.equal(await send(first.port, { body: JSON.stringify(issueEvent({ webhookTimestamp: Date.now() })) }), 200);
    await logged(/project-a: read, .*, started by a webhook signal\.$/u);
    assert.deepEqual(waiting(), []);
    offline = true;
    const second = { body: JSON.stringify(issueEvent({ webhookTimestamp: Date.now(), createdAt: "2026-12-07T19:59:58.000Z" })), deliveryId: "7b2d3f5a-9c8e-4d4b-8f3a-1b2c3d4e5f60" };
    assert.equal(await send(first.port, second), 200);
  } finally { await first.started.stop(); }
  assert.deepEqual(waiting(), ["project-a"]);
  offline = false;
  messages.length = 0;
  const queued = Promise.withResolvers<() => void>();
  let opened = false;
  const database = readFileSync(`${statePath}.webhooks`);
  const restarting = startWithWebhookListener((port) => ({ ...optionsForPort(port), catchUpOnStart: true, afterOpen: (start) => opened ? start() : queued.resolve(start) }));
  const open = await waitForWebhookOpen(queued.promise, restarting);
  assert.deepEqual(readFileSync(`${statePath}.webhooks`), database);
  assert.deepEqual(messages, []);
  opened = true;
  open();
  const restarted = await restarting;
  try {
    await logged(/project-a: read,/u);
    while (waiting().length > 0) await new Promise<void>((resolve) => setImmediate(resolve));
  } finally { await restarted.started.stop(); }
});

void test("held tracked work starts no polling or webhook database before open", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const statePath = join(directory, "held-tracked-work");
  const queued = Promise.withResolvers<() => void>();
  let opened = false;
  let reads = 0;
  let blocker: Server | undefined;
  const occupied = Promise.withResolvers<void>();
  let heldPort = false;
  let attempts = 0;
  const starting = startWithWebhookListener((port) => {
    attempts++;
    if (!opened) {
      blocker = createServer();
      blocker.once("error", occupied.reject);
      blocker.listen(port, "127.0.0.1", () => occupied.resolve());
    }
    return {
    config: { sidecar: { port: 18788, webhooks: { port } }, modelRelay: { port: 18790 }, daemon: { nodeId: "host-node" } } as unknown as CairnConfig,
    statePath, diagnostics: () => {}, quota: new LinearQuota(() => new Date()), catchUpOnStart: true,
    afterOpen: (start) => opened ? start() : queued.resolve(start),
    linearVault: { label: "Linear", read: () => { reads++; return Promise.resolve(undefined); }, takeWriteLock: () => Promise.resolve(undefined), write: async () => {} },
    linearWebhookVault: { label: "Webhooks", read: () => Promise.resolve(undefined), takeWriteLock: () => Promise.resolve(undefined), write: async () => {} },
    };
  });
  const open = await waitForWebhookOpen(queued.promise, starting);
  try {
    await occupied.promise;
    heldPort = true;
    assert.equal(reads, 0);
    assert.equal(existsSync(`${statePath}.webhooks`), false);
  } finally {
    opened = true;
    open();
    try {
      const { started } = await starting;
      try { if (heldPort) { assert.equal(reads, 2); assert.equal(attempts, 2); assert.equal(existsSync(`${statePath}.webhooks`), true); } }
      finally { await started.stop(); }
    } finally { if (blocker?.listening) await new Promise<void>((resolve, reject) => blocker?.close(error => error ? reject(error) : resolve())); }
  }
});

void test("a held webhook startup reports a startup failure", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const starting = startWithWebhookListener(() => { throw new Error("startup failed"); });
  await assert.rejects(waitForWebhookOpen(Promise.withResolvers<() => void>().promise, starting), /startup failed/u);
});

void test("beside an unreadable secret file, stored webhooks answer 503 until their vault is read, then follow connections added and removed while the host runs, and no secret is printed", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const connection = (name: string) => ({ name, workspace: `${name}-ws`, organizationId: randomUUID(), key: "lin_api_fixture", generation: randomUUID(), checkedAt: new Date(NOW).toISOString() });
  const secretPath = join(directory, "absent.secret");
  const [first, second] = [connection("first"), connection("second")];
  const webhook = ({ organizationId, workspace }: ReturnType<typeof connection>, secret: string) => ({ organizationId, workspace, webhookId: randomUUID(), secret, createdAt: new Date(NOW).toISOString() });
  const [firstHook, secondHook] = [webhook(first, "1a".repeat(32)), webhook(second, "2b".repeat(32))];
  const signed = ({ organizationId, webhookId, secret }: typeof firstHook) => ({ secret, deliveryId: randomUUID(), body: JSON.stringify(issueEvent({ organizationId, webhookId, webhookTimestamp: Date.now() })) });
  const messages: string[] = [];
  let unlocked = Promise.withResolvers<void>();
  const { port, started } = await startWithWebhookListener((port) => {
    messages.length = 0;
    unlocked = Promise.withResolvers<void>();
    const { promise } = unlocked;
    const statePath = join(directory, "stored-webhook-state");
    // The Keychain stand-in the vault's own tests use, so the vault itself is the real one.
    const linearWebhookVault = linearWebhooksVault(statePath, { platform: "darwin", keychain: () => promise.then(() => `password=${JSON.stringify([firstHook, secondHook])}\n`) } as unknown as Parameters<typeof linearWebhooksVault>[1]);
    return {
      config: { sidecar: { port: 18788, webhooks: { port, linear: { connectionId: "first", organizationId: ORGANIZATION, secretPath } } }, modelRelay: { port: 18790 }, daemon: { nodeId: "host-node" } } as unknown as CairnConfig,
      statePath, diagnostics: (message) => messages.push(String(message)), quota: new LinearQuota(() => new Date(NOW)), linearWebhookVault,
      linearVault: { label: "Linear", read: () => Promise.resolve(JSON.stringify([first])), takeWriteLock: () => Promise.resolve(undefined), write: () => Promise.resolve() },
      fetchRequest: (() => Promise.reject(new Error("offline lin_api_fixture"))),
    };
  }, () => unlocked.resolve());
  try {
    const early = signed(firstHook);
    assert.equal(await send(port, early), 503);
    unlocked.resolve();
    let again = await send(port, early);
    while (again === 503) again = await send(port, early);
    assert.equal(again, 200);
    assert.equal(await send(port, signed(secondHook)), 401);
    const probed = (header: string) => started.linear!.webhooks!.reached(async (nonce) => Number(await send(port, { secret: null, headers: { [header]: nonce } })));
    assert.deepEqual([await probed(WEBHOOK_PROBE_HEADER), await probed("another-header")], [true, false], "only a request with the one-time value proves this listener");
    while (!messages.some((message) => message.startsWith("Linear webhook of first could not be read"))) await new Promise<void>((resolve) => setImmediate(resolve));
    await started.linear!.change([first], [first, second], () => Promise.resolve());
    assert.equal(await send(port, signed(secondHook)), 200);
    await started.linear!.change([first, second], [second], () => Promise.resolve());
    assert.deepEqual([await send(port, signed(firstHook)), await send(port, signed(secondHook))], [401, 200]);
  } finally {
    unlocked.resolve();
    await started.stop();
  }
  assert.ok(messages.some((message) => message.startsWith("The Linear webhook in the host config is off: the secret file")), messages.join("\n"));
  assert.deepEqual(["lin_api_fixture", firstHook.secret, secondHook.secret].flatMap((secret) => messages.filter((message) => message.includes(secret))), []);
  assert.deepEqual(replyBodies, []);
});
