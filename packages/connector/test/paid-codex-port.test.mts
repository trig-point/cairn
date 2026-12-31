import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, request, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { paidModel, unpaidModel } from "@cairn/contract";
import { codexSessionRoute } from "../src/codex-paid-session.ts";
import { openLaneIngress } from "../src/model-gateway/lane-ingress.ts";
import { PAID_CODEX_BODY_LIMIT } from "../src/model-gateway/paid-codex-port.ts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const bounded = { timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS };

type Seen = Readonly<{ method: string; url: string; authorization: string | undefined; keys: unknown[]; body: string; headers: IncomingHttpHeaders }>;

const TRUNCATED = "truncated";

async function fixture(context: TestContext, models?: string) {
  const seen: Seen[] = [];
  const balancer = createServer((incoming, response) => {
    let body = "";
    incoming.on("data", chunk => { body += String(chunk); });
    incoming.on("end", () => {
      seen.push({ method: incoming.method!, url: incoming.url!, authorization: incoming.headers.authorization,
        keys: [incoming.headers["x-api-key"], incoming.headers["x-goog-api-key"]], body, headers: incoming.headers });
      // A list that stops short of its own length, then loses the connection.
      if (models === TRUNCATED) return void response.writeHead(200, { "content-length": "100" }).write('{"data":[', () => response.destroy());
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(incoming.url === "/v1/models"
        ? models ?? JSON.stringify({ data: ["gemini-4-neon", "paid-work/gpt-5.5", "paid-other/gpt-5.5", "paid-workshop/x"].map(id => ({ id })) })
        : "data: ok\n\n");
    });
  }).listen(0, "127.0.0.1");
  await once(balancer, "listening");
  const ingress = await openLaneIngress({ upstreamPort: (balancer.address() as AddressInfo).port, protocol: "paid-codex", readKey: () => "machine-key" });
  context.after(() => { ingress.close(); balancer.close(); });
  const send = async (method: string, path: string, body?: string, headers: Record<string, string> = {}) =>
    await new Promise<{ status: number; text: string }>((resolve, reject) => {
      const outgoing = request({ host: "127.0.0.1", port: ingress.port, method, path, headers: { authorization: "Bearer the-lanes-own", ...headers }, agent: false },
        response => {
          let text = "";
          response.on("data", chunk => { text += String(chunk); });
          response.on("end", () => resolve({ status: response.statusCode!, text }));
          response.on("error", reject);
        });
      outgoing.on("error", reject);
      outgoing.end(body);
    });
  return { seen, send, port: ingress.port };
}

const POSTS = ["/paid/work/v1/responses", "/paid/work/v1/responses/compact"];

void test("the paid Codex port forwards only allowed request headers", bounded, async context => {
  const { seen, send } = await fixture(context);
  const allowed = { "content-type": "application/json", accept: "text/event-stream", "openai-beta": "responses=experimental",
    "chatgpt-account-id": "account", originator: "codex_cli_rs", session_id: "session", "user-agent": "codex",
    "x-openai-client-user-agent": "client", "x-codex-turn-metadata": "metadata", version: "1",
    "session-id": "session", "thread-id": "thread", "x-client-request-id": "request", "x-codex-turn-state": "state",
    "x-codex-window-id": "window", "x-codex-parent-thread-id": "parent", "x-codex-installation-id": "installation",
    "x-codex-routing-hint": "hint", "x-codex-exclude": "exclude", "x-codex-beta-features": "beta",
    "x-openai-subagent": "review", "x-openai-memgen-request": "true" };
  const body = '{ "model": "paid-work/gpt-5.5" }';
  assert.equal((await send("POST", POSTS[0]!, body, { ...allowed, authorization: "Bearer spoofed", "x-api-key": "secret",
    cookie: "secret", "x-injected": "value", "x-forwarded-for": "127.0.0.2", connection: "keep-alive" })).status, 200);
  const headers = seen[0]!.headers;
  for (const [name, value] of Object.entries(allowed)) assert.equal(headers[name], value, name);
  for (const name of ["x-api-key", "cookie", "x-injected", "x-forwarded-for"]) assert.equal(headers[name], undefined, name);
  assert.equal(headers.authorization, "Bearer machine-key");
  assert.equal(headers.connection, "close");
  assert.equal(headers["content-length"], String(Buffer.byteLength(JSON.stringify(JSON.parse(body)))));
});

void test("the paid Codex port drops allowed headers named by connection", bounded, async context => {
  const { seen, send } = await fixture(context);
  assert.equal((await send("POST", POSTS[0]!, '{"model":"paid-work/gpt-5.5"}',
    { connection: "keep-alive, OrIgInAtOr", originator: "codex_cli_rs" })).status, 200);
  assert.equal(seen[0]!.headers.originator, undefined);
});

void test("the paid Codex port passes this key's models with the machine's key in place of the lane's", bounded, async context => {
  const { seen, send } = await fixture(context);
  const own = { "x-api-key": "the-lanes-own", "x-goog-api-key": "the-lanes-own" };
  for (const path of POSTS) assert.deepEqual(await send("POST", path, JSON.stringify({ model: "paid-work/gpt-5.5" }), own), { status: 200, text: "data: ok\n\n" });
  assert.deepEqual(seen.flatMap(hit => hit.keys), [undefined, undefined, undefined, undefined]);
  assert.deepEqual(seen.map(hit => [hit.method, hit.url, hit.authorization]),
    [["POST", "/v1/responses", "Bearer machine-key"], ["POST", "/v1/responses/compact", "Bearer machine-key"]]);
  const listed = await send("GET", "/paid/work/v1/models?client_version=1");
  assert.deepEqual(JSON.parse(listed.text), { object: "list", data: [{ id: "paid-work/gpt-5.5" }] });
});

void test("the paid Codex port refuses every other model, method, path and upgrade, and nothing reaches the balancer", bounded, async context => {
  const { seen, send, port } = await fixture(context);
  for (const path of POSTS) {
    for (const body of ['{"model":"gemini-4-neon"}', '{"model":"paid-other/gpt-5.5"}', '{"model":"gpt-5.5"}', "{}", "not json"]) {
      assert.equal((await send("POST", path, body)).status, 403, `${path} ${body}`);
    }
  }
  const paid = JSON.stringify({ model: "paid-work/gpt-5.5" });
  for (const [method, path] of [["GET", "/paid/work/v1/responses"], ["POST", "/paid/work/v1/models"], ["POST", "/paid/work/v1/chat/completions"],
    ["POST", "/v1/responses"], ["POST", "/paid/Work/v1/responses"], ["POST", "/paid/work/v1/responses/"], ["DELETE", "/paid/work/v1/responses"]] as const) {
    assert.equal((await send(method, path, paid)).status, 403, `${method} ${path}`);
  }
  assert.equal((await send("POST", POSTS[0]!, paid, { "content-encoding": "gzip" })).status, 415);
  assert.equal((await send("POST", POSTS[0]!, paid, { origin: "null", "content-type": "text/plain" })).status, 403);
  await assert.rejects(send("GET", "/paid/work/v1/responses", undefined, { connection: "Upgrade", upgrade: "websocket" }));
  assert.deepEqual(seen, []);
  assert.ok(port > 0);
});

void test("a model list that can't be read is answered with 502, not a cut-off 200", bounded, async context => {
  for (const models of ["not json", "{}", "null", TRUNCATED]) {
    const { send } = await fixture(context, models);
    assert.equal((await send("GET", "/paid/work/v1/models")).status, 502, models);
  }
});

void test("a body over the paid port's limit is refused unsent", bounded, async context => {
  const { seen, send } = await fixture(context);
  const reply = await send("POST", POSTS[0]!, JSON.stringify({ model: "paid-work/gpt-5.5", input: "x".repeat(2 * PAID_CODEX_BODY_LIMIT) }));
  assert.deepEqual(reply, { status: 413, text: "Paid Codex request too large" });
  assert.deepEqual(seen, []);
});

void test("the prefix is added and taken off once", () => {
  assert.equal(paidModel("work", "gpt-5.5"), "paid-work/gpt-5.5");
  assert.equal(paidModel("work", "paid-work/gpt-5.5"), "paid-work/gpt-5.5");
  assert.equal(unpaidModel("paid-work/gpt-5.5"), "gpt-5.5");
  assert.equal(unpaidModel("gpt-5.5"), "gpt-5.5");
});

void test("a session file says it ran on a paid key by its provider or its last model", bounded, async context => {
  const home = await mkdtemp(join(tmpdir(), "cairn-paid-session-"));
  context.after(() => rm(home, { recursive: true, force: true }));
  const id = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";
  const startedAt = new Date(Number.parseInt(id.replace("-", "").slice(0, 12), 16));
  const day = join(home, "sessions", String(startedAt.getFullYear()), String(startedAt.getMonth() + 1).padStart(2, "0"), String(startedAt.getDate()).padStart(2, "0"));
  await mkdir(day, { recursive: true });
  await mkdir(join(home, "archived_sessions"));
  const route = () => codexSessionRoute(home, id, AbortSignal.timeout(CONNECTOR_TEST_HANG_CEILING_MILLISECONDS), () => {});
  assert.equal(await route(), "unreadable");
  const lines = (provider: string, ...models: string[]) => [{ type: "session_meta", payload: { model_provider: provider, instructions: "x".repeat(100_000) } },
    ...models.map(model => ({ type: "turn_context", payload: { model } }))].map(line => JSON.stringify(line)).join("\n") + "\n";
  const file = join(day, `rollout-x-${id}.jsonl`);
  await writeFile(file, lines("cairn-gateway-paid", "gpt-5.5"));
  assert.equal(await codexSessionRoute(home, id, AbortSignal.abort(), () => {}), "paid", "a second read that fails leaves the first line's answer");
  for (const [contents, expected] of [
    [lines("cairn-gateway", "gpt-5.5"), "ordinary"],
    [lines("openai"), "ordinary"],
    [lines("cairn-gateway", "paid-tier-model"), "ordinary"],
    [lines("cairn-gateway-paid", "gpt-5.5"), "paid"],
    [lines("cairn-gateway-paid", "paid-work/gpt-5.5"), { paidKey: "work" }],
    [lines("cairn-gateway", "gpt-5.5", "paid-work/gpt-5.5"), "paid"],
    ["not json\n", "unreadable"],
    ['{"type":"turn_context","payload":{}}\n', "unreadable"],
  ] as const) {
    await writeFile(file, contents);
    assert.deepEqual(await route(), expected, contents.slice(0, 80));
  }
  await rm(file);
  await writeFile(join(home, "archived_sessions", `rollout-x-${id}.jsonl`), lines("cairn-gateway-paid"));
  assert.equal(await route(), "paid");
});
