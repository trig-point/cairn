import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { SENT_IMAGE_PATH_PREFIX, type EncodedPromptAttachment } from "@cairn/contract";
import type { AccessVerificationOutcome } from "../src/access/index.ts";
import { SenderIdentityStore } from "../src/sender-identity.ts";
import { createSentImageHandler } from "../src/sent-image-route.ts";
import { SentImageStore, type SentImageStoreOptions } from "../src/sent-images.ts";
import { ALLOWED_ORIGIN, UNTRUSTED_ORIGIN, sidecarConfig, VALID_TOKEN } from "./helpers.mts";

const [FIRST, SECOND, THIRD] = ["a", "b", "c"].map(digit => digit.repeat(16)) as [string, string, string];
const IMAGE_BYTES = 40;
const NODE_ID = "node-a";

function png(fill: number): EncodedPromptAttachment {
  const bytes = Buffer.alloc(IMAGE_BYTES, fill);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes);
  return { data: bytes.toString("base64") };
}

async function world(context: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "sent-images-"));
  const directory = join(root, "images");
  const index = new SenderIdentityStore({ path: join(root, "sender.sqlite") });
  const stores: SentImageStore[] = [];
  context.after(async () => { for (const store of stores) await store.close(); index.close(); await rm(root, { recursive: true, force: true }); });
  const start = (options: Partial<SentImageStoreOptions> = {}) => {
    const store = new SentImageStore({ directory, index, notKeptOn: [], onDiagnostic: () => undefined, privateDirectory: { platform: "linux" }, ...options });
    stores.push(store);
    return store;
  };
  /** Saves and records one message; it stays "being sent" until it is settled. */
  const send = async (store: SentImageStore, deliveryId: string, count = 1) => {
    const images = await store.save(deliveryId, NODE_ID, Array.from({ length: count }, (_, position) => png(position)));
    index.recordDelivery({ deliveryId, nodeId: NODE_ID, sessionId: "session-a", sender: { kind: "operator", via: "web" } });
    index.recordImages(deliveryId, images);
    return images.map(image => image.state);
  };
  const files = async () => (await readdir(directory).catch(() => [])).sort();
  return { directory, index, start, send, files };
}

void test("the oldest finished message makes room with all its images, and a message being sent never does", async (context) => {
  const { start, send, files } = await world(context);
  const store = start({ limitBytes: 3 * IMAGE_BYTES });
  await store.open();
  assert.deepEqual(await send(store, FIRST), ["kept"]);
  assert.deepEqual(await send(store, SECOND, 2), ["kept", "kept"]);
  store.settle(SECOND);
  assert.deepEqual(await send(store, THIRD), ["kept"]);
  assert.deepEqual(await files(), [`${FIRST}-1`, `${THIRD}-1`]);
  assert.equal(await store.read(`${SECOND}-1`), undefined);
  assert.deepEqual(await send(store, "d".repeat(16), 2), ["not-kept", "not-kept"]);
  assert.deepEqual(await files(), [`${FIRST}-1`, `${THIRD}-1`]);
  for (const deliveryId of ["d".repeat(16), THIRD, FIRST]) store.settle(deliveryId);
  assert.deepEqual(await send(store, "e".repeat(16), 2), ["kept", "kept"]);
  assert.deepEqual(await files(), [`${THIRD}-1`, `${"e".repeat(16)}-1`, `${"e".repeat(16)}-2`], "of two finished messages, the one sent first goes");
});

void test("a save past its limit and a folder that cannot be made private keep nothing and never reject", async (context) => {
  const { start, send, files } = await world(context);
  const slow = start({ startTimer: (callback) => { callback(); return () => undefined; } });
  await slow.open();
  assert.deepEqual(await send(slow, FIRST), ["not-kept"]);
  await slow.close();
  const reports: string[] = [];
  const refused = start({ onDiagnostic: message => reports.push(message), privateDirectory: { platform: "win32", secure: () => Promise.reject(new Error("foreign owner")) } });
  await refused.open();
  assert.match(reports[0] ?? "", /^sent images are not kept until Cairn restarts/u);
  assert.deepEqual(await send(refused, SECOND), ["not-kept"]);
  assert.deepEqual(await files(), []);
});

void test("the folder is made private through the shared function before any image is kept", async (context) => {
  const { directory, start, send } = await world(context);
  const secured: string[] = [];
  const store = start({ privateDirectory: { platform: "win32", secure: async (directories) => { secured.push(...directories); await mkdir(directory); } } });
  await store.open();
  assert.deepEqual(secured, [directory]);
  assert.deepEqual(await send(store, FIRST), ["kept"]);
  if (process.platform !== "win32") assert.equal((await stat(join(directory, `${FIRST}-1`))).mode & 0o777, 0o600);
});

void test("a restart serves kept images, clears a cut-off save and marks an image with no file gone", async (context) => {
  const { directory, index, start, send, files } = await world(context);
  const before = start();
  await before.open();
  await send(before, FIRST);
  await send(before, SECOND);
  await rm(join(directory, `${SECOND}-1`));
  await writeFile(join(directory, `${THIRD}-1`), "cut off");
  const after = start();
  await after.open();
  assert.deepEqual(await after.read(`${FIRST}-1`), { type: "png", bytes: Buffer.from(png(0).data, "base64") });
  assert.deepEqual(await files(), [`${FIRST}-1`]);
  assert.deepEqual(index.keptDeliveries().map(delivery => delivery.deliveryId), [FIRST]);
});

type Reader = Readonly<{ access?: AccessVerificationOutcome; headers?: Record<string, string> }>;
const operator = (expiresAt: number) => ({ kind: "identity", email: "operator@cairn.invalid", operatorAccess: { expiresAt } }) as unknown as AccessVerificationOutcome;
const BEARER = { authorization: `Bearer ${VALID_TOKEN}` };

/** Asks the route over HTTP. With `access` the host sits behind Cloudflare Access; without it the token signs in. */
async function ask(context: TestContext, store: Pick<SentImageStore, "read">, imageId: string, { access, headers = {} }: Reader) {
  const handler = createSentImageHandler(sidecarConfig({ authToken: VALID_TOKEN }), { read: store.read.bind(store), diagnostics: error => assert.fail(String(error)) },
    access === undefined ? undefined : { verify: () => Promise.resolve(access) });
  const server = createServer((request, response) => { if (!handler(request, response)) response.writeHead(418).end(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => server.close());
  const response = await fetch(`http://127.0.0.1:${String((server.address() as AddressInfo).port)}${SENT_IMAGE_PATH_PREFIX}${imageId}`, { headers: { connection: "close", ...headers } });
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

void test("the operator reads one kept image with its stored type, uncached", async (context) => {
  const { start, send } = await world(context);
  const store = start();
  await store.open();
  await send(store, FIRST);
  for (const reader of [{ headers: { ...BEARER, "sec-fetch-site": "same-origin" } }, { headers: { ...BEARER, origin: ALLOWED_ORIGIN } }, { access: operator(Infinity) }]) {
    const { status, headers, body } = await ask(context, store, `${FIRST}-1`, reader);
    assert.deepEqual([status, headers.get("content-type"), headers.get("cache-control"), headers.get("x-content-type-options")], [200, "image/png", "no-store", "nosniff"]);
    assert.equal(body.toString("base64"), png(0).data);
  }
  for (const unknown of [`${SECOND}-1`, `${FIRST}-2`, "..%2Fsender.sqlite"]) assert.equal((await ask(context, store, unknown, { headers: BEARER })).status, 404, unknown);
});

void test("every other reader gets one refusal that is the same for a kept and an unknown image", async (context) => {
  const { start, send } = await world(context);
  const store = start();
  await store.open();
  await send(store, FIRST);
  const refused: Readonly<Record<string, Reader>> = {
    "no sign-in": {},
    "a lane's machine secret": { headers: { authorization: "Bearer machine-secret" } },
    "an automation's service token": { access: { kind: "anonymous", serviceExpiresAt: Infinity } },
    "an expired sign-in": { access: operator(0) },
    "another origin": { headers: { ...BEARER, origin: UNTRUSTED_ORIGIN } },
    "another site's page": { access: operator(Infinity), headers: { "sec-fetch-site": "cross-site" } },
  };
  for (const [name, reader] of Object.entries(refused)) {
    const answers = [];
    for (const imageId of [`${FIRST}-1`, `${SECOND}-1`]) {
      const { status, headers, body } = await ask(context, store, imageId, reader);
      answers.push([status, headers.get("content-type"), headers.get("content-length"), body.toString("utf8")]);
    }
    assert.equal(answers[0]?.[0], 403, name);
    assert.deepEqual(answers[0], answers[1], name);
  }
});

void test("a sign-in that ends while the image is read gets the refusal, not the image", async (context) => {
  const access = { expiresAt: Infinity };
  const read = () => { access.expiresAt = 0; return Promise.resolve({ type: "png", bytes: Buffer.from("image") } as const); };
  const verified = { kind: "identity", email: "operator@cairn.invalid", operatorAccess: access } as unknown as AccessVerificationOutcome;
  assert.equal((await ask(context, { read }, `${FIRST}-1`, { access: verified })).status, 403);
});
