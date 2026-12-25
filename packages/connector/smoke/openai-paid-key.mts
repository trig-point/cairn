#!/usr/bin/env node
/**
 * Live check of the paid OpenAI key (CAI-6927) against a throwaway balancer, counted at a stand-in on this machine:
 *
 *   node packages/connector/smoke/openai-paid-key.mts                    the pinned image, in Docker
 *   node packages/connector/smoke/openai-paid-key.mts --binary <path>    that release as a plain program
 *
 * Cairn writes the key through its own code. The smoke then points the stored entries at the stand-in, the one change it
 * makes to them. Every key is made up and nothing it starts outlives it.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_DESKTOP_HOST } from "@cairn/contract/config";
import { CLIPROXYAPI_HOST_PORT } from "@cairn/contract/install-config";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { createCliproxyEndpoints } from "@cairn/host-service/cliproxy-endpoints";
import { CLIPROXY_PROVIDERS_PATH, createCliproxyManagement, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { createCliproxyPaidKeys } from "@cairn/host-service/cliproxy-paid-keys";
import { systemDockerRunner } from "../src/model-gateway/docker-exec.ts";

const binary = process.argv[2] === "--binary" ? process.argv[3] : undefined;
const docker = systemDockerRunner();
const name = `cairn-paid-smoke-${randomBytes(6).toString("hex")}`;
const made = (kind: string) => ["sk", "made", "up", kind, randomBytes(12).toString("hex")].join("-");
const secrets = { paid: made("paid"), endpoint: made("endpoint"), gemini: ["made", "up", "gemini", randomBytes(12).toString("hex")].join("-") };
const client = randomBytes(24).toString("hex");
const management = randomBytes(24).toString("base64url");
const directory = await mkdtemp(join(tmpdir(), "cairn-paid-smoke-"));
const aliases = { antigravity: [{ name: "made-up-upstream", alias: "made-up-alias", fork: true }] };

type Hit = Readonly<{ who: string; path: string; body: string }>;
const hits: Hit[] = [];
const stand = createServer((request, response) => {
  let body = "";
  request.on("data", (chunk: Buffer) => { body += chunk.toString(); });
  request.on("end", () => {
    const sent = `${request.headers.authorization ?? ""} ${String(request.headers["x-goog-api-key"] ?? "")} ${request.url ?? ""}`;
    const who = Object.entries(secrets).find(([, key]) => sent.includes(key))?.[0] ?? "none";
    hits.push({ who, path: request.url ?? "", body });
    response.writeHead(400, { "content-type": "application/json" });
    response.end('{"error":{"message":"stand-in","type":"invalid_request_error"}}');
  });
});
// A WebSocket is opened with a GET, which carries the key too.
stand.on("upgrade", (request, socket) => {
  const sent = `${request.headers.authorization ?? ""} ${request.url ?? ""} ${String(request.headers["sec-websocket-protocol"] ?? "")}`;
  hits.push({ who: Object.entries(secrets).find(([, key]) => sent.includes(key))?.[0] ?? "none", path: request.url ?? "", body: "" });
  socket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
});
await new Promise<void>((listening) => stand.listen(0, binary === undefined ? "0.0.0.0" : "127.0.0.1", listening));
const standAt = `http://${binary === undefined ? DOCKER_DESKTOP_HOST : "127.0.0.1"}:${(stand.address() as AddressInfo).port}`;

async function must(argumentsList: readonly string[], input?: string): Promise<string> {
  const run = await docker(argumentsList, input, 180_000);
  if (run.exitCode !== 0) throw new Error(`docker ${argumentsList.slice(0, 2).join(" ")} failed (${run.exitCode})`);
  return run.stdout.trim();
}

const config = JSON.stringify({
  server: { host: "", port: CLIPROXYAPI_HOST_PORT },
  management: { "secret-key": management, "allow-remote": false, "disable-control-panel": true },
  access: { "api-keys": [client] },
  // A list the management API can write to has to stand in the file, as it does in an install.
  "api-keys": { gemini: [] },
  oauth: { "auth-dir": binary === undefined ? "/data/auths" : join(directory, "auths"), "model-alias": aliases },
});

let child: ChildProcess | undefined;
let containerId = "";
let port = CLIPROXYAPI_HOST_PORT;

async function startContainer(): Promise<void> {
  containerId = await must(["run", "--detach", "--name", name, "--label", `cairn.smoke=${name}`, "--add-host", `${DOCKER_DESKTOP_HOST}:host-gateway`,
    "--publish", ["127.0.0.1", "", String(CLIPROXYAPI_HOST_PORT)].join(":"), "--volume", `${name}:/data`,
    MODEL_GATEWAY_IMAGES.gemini.repoDigest, "/CLIProxyAPI/CLIProxyAPI", "--config", "/data/config.yaml"]);
}

async function start(): Promise<void> {
  if (binary !== undefined) {
    child = spawn(binary, ["-config", join(directory, "config.yaml")], { cwd: directory, stdio: "ignore", windowsHide: true });
  } else {
    if (containerId === "") await startContainer();
    else await must(["start", name]);
    port = Number((await must(["port", name, String(CLIPROXYAPI_HOST_PORT)])).split("\n")[0]?.split(":").at(-1));
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${client}` } })).ok) return;
    } catch (error) {
      if (attempt === 119) throw error;
    }
    await new Promise((wake) => setTimeout(wake, 500));
  }
  throw new Error("the balancer did not come up");
}

async function stop(): Promise<void> {
  if (binary === undefined) {
    await must(["stop", name]);
    return;
  }
  const exited = new Promise((done) => child!.once("exit", done));
  child!.kill();
  await exited;
}

/** A plain program is reached on loopback; a container through Cairn's own helper. */
const manage: CliproxyManagement = binary === undefined
  ? (request, signal) => createCliproxyManagement({
    run: async (args) => await docker(args, undefined, 60_000),
    runWithInput: async (args, input, signal_, output) => {
      const run = await docker(args, await input(signal_ ?? new AbortController().signal), 60_000);
      output?.(run.stdout, "stdout");
      return { exitCode: run.exitCode };
    },
  }, containerId, management, name)(request, signal)
  : async (request) => {
    const reply = await fetch(`http://127.0.0.1:${port}/v8/management${request.path}`, {
      method: request.method, headers: { authorization: `Bearer ${management}`, "content-type": "application/json",
        ...(request.method === "PUT" ? { "if-match": request.ifMatch } : {}) },
      ...(request.method === "PUT" ? { body: JSON.stringify(request.body) } : {}),
    });
    const etag = reply.headers.get("etag");
    return { status: reply.status, ...(etag === null ? {} : { etag }), body: await reply.text() };
  };

function check(condition: boolean, line: string): void {
  console.log(`${condition ? "ok" : "FAIL"}: ${line}`);
  if (!condition) process.exitCode = 1;
}

/** Writes one provider list as it stands now, changed by `change`. */
async function rewrite(provider: string, change: (groups: Record<string, unknown>[]) => unknown[]): Promise<void> {
  const read = await manage({ method: "GET", path: CLIPROXY_PROVIDERS_PATH });
  const groups = (JSON.parse(read.body) as Record<string, Record<string, unknown>[] | undefined>)[provider] ?? [];
  const result = await manage({ method: "PUT", path: `/config/api-keys/${provider}` as never, ifMatch: read.etag!, body: change(groups) });
  if (result.status !== 200) throw new Error(`the ${provider} write was refused (${result.status})`);
}

async function ask(model: string, path = "/v1/responses", body?: unknown): Promise<Readonly<{ status: number; reached: readonly Hit[] }>> {
  const before = hits.length;
  const reply = await fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST", headers: { authorization: `Bearer ${client}`, "content-type": "application/json" },
    body: JSON.stringify(body ?? { model, input: "made up", stream: false }),
  });
  await reply.arrayBuffer();
  return { status: reply.status, reached: hits.slice(before) };
}

async function paidModel(): Promise<string> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const listed = await (await fetch(`http://127.0.0.1:${port}/v1/models`, { headers: { authorization: `Bearer ${client}` } })).json() as { data: { id: string }[] };
    const found = listed.data.map((model) => model.id).filter((id) => id.startsWith("paid-work/gpt-") && !id.includes("image")).sort()[0];
    if (found !== undefined) return found;
    await new Promise((wake) => setTimeout(wake, 500));
  }
  throw new Error("the paid key's models were never listed");
}

type Send = Readonly<{ method: string; path: string; body?: unknown; form?: FormData; socket?: unknown }>;
const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhWmjiwAAAABJRU5ErkJggg==";
const post = (path: string, body: unknown): Send => ({ method: "POST", path, body });
const named = (model: string | undefined, rest: Record<string, unknown>) => model === undefined ? rest : { model, ...rest };
const query = (model: string | undefined) => model === undefined ? "" : `?model=${encodeURIComponent(model)}`;
const image = (model: string | undefined): FormData => {
  const form = new FormData();
  if (model !== undefined) form.set("model", model);
  form.set("prompt", "made up");
  form.set("image", new Blob([Buffer.from(PIXEL, "base64")], { type: "image/png" }), "pixel.png");
  return form;
};
const input = { input: "made up" };
const chat = { messages: [{ role: "user", content: "made up" }] };
const video = { prompt: "made up" };

/** Every route the pinned release's router serves to a client key (internal/api/server_routes.go), except OAuth callbacks. */
const ROUTES: ReadonlyArray<readonly [string, (model: string | undefined) => Send]> = [
  ...["/v1", "/backend-api/codex"].flatMap((base) => [
    [`POST ${base}/responses`, (m: string | undefined) => post(`${base}/responses`, named(m, input))],
    [`POST ${base}/responses stream`, (m: string | undefined) => post(`${base}/responses`, named(m, { ...input, stream: true }))],
    [`POST ${base}/responses/compact`, (m: string | undefined) => post(`${base}/responses/compact`, named(m, input))],
    [`WS ${base}/responses`, (m: string | undefined) => ({ method: "WS", path: `${base}/responses`, socket: named(m, { type: "response.create", input: [] }) })],
    [`POST ${base}/alpha/search`, (m: string | undefined) => post(`${base}/alpha/search`, named(m, { id: "made-up", commands: { search_query: [{ q: "made up" }] } }))],
  ] as const),
  ["POST /v1/chat/completions", (m) => post("/v1/chat/completions", named(m, chat))],
  ["POST /v1/completions", (m) => post("/v1/completions", named(m, { prompt: "made up" }))],
  ["POST /v1/decisions", (m) => post("/v1/decisions", named(m, input))],
  ["POST /v1/messages", (m) => post("/v1/messages", named(m, { ...chat, max_tokens: 8 }))],
  ["POST /v1/messages/count_tokens", (m) => post("/v1/messages/count_tokens", named(m, chat))],
  ["POST /v1/images/generations", (m) => post("/v1/images/generations", named(m, video))],
  ["POST /v1/images/edits (form)", (m) => ({ method: "POST", path: "/v1/images/edits", form: image(m) })],
  ["POST /v1/images/edits (JSON)", (m) => post("/v1/images/edits", named(m, { ...video, images: [{ image_url: `data:image/png;base64,${PIXEL}` }] }))],
  ...["/v1/videos", "/v1/videos/generations", "/v1/videos/edits", "/v1/videos/extensions", "/openai/v1/videos"]
    .map((path) => [`POST ${path}`, (m: string | undefined) => post(path, named(m, video))] as const),
  ...["/v1/videos/made-up", "/openai/v1/videos/made-up", "/openai/v1/videos/made-up/content", "/v1/models", "/v1/models/made-up"]
    .map((path) => [`GET ${path}`, (m: string | undefined) => ({ method: "GET", path: `${path}${query(m)}` })] as const),
  ["POST /v1/audio/speech", (m) => post("/v1/audio/speech", named(m, { ...input, voice: "alloy" }))],
  ["POST /v1/tts", (m) => post("/v1/tts", named(m, { text: "made up" }))],
  ...["/v1/live", "/v1/realtime", "/v1/realtime/calls", "/v1/realtime/translations"]
    .map((path) => [`POST ${path}`, (m: string | undefined) => post(`${path}${query(m)}`, named(m, { sdp: "v=0", session: named(m, { type: "realtime" }) }))] as const),
  ...["/v1/realtime/client_secrets", "/v1/realtime/sessions", "/v1/realtime/transcription_sessions", "/v1/realtime/translations/client_secrets"]
    .map((path) => [`POST ${path}`, (m: string | undefined) => post(path, named(m, { session: named(m, { type: "realtime" }) }))] as const),
  ...["hangup", "accept", "reject", "refer"]
    .map((verb) => [`POST /v1/realtime/calls/:id/${verb}`, (m: string | undefined) => post(`/v1/realtime/calls/made-up/${verb}`, named(m, {}))] as const),
  ...["/v1/live/made-up", "/v1/realtime", "/v1/realtime/calls/made-up", "/v1/realtime/translations", "/v1/tunnel", "/v1/ws"]
    .map((path) => [`WS ${path}`, (m: string | undefined) => ({ method: "WS", path: `${path}${query(m)}`, socket: named(m, { type: "response.create" }) })] as const),
  ["GET /v1beta/models", () => ({ method: "GET", path: "/v1beta/models" })],
  ["POST /v1beta/interactions", (m) => post("/v1beta/interactions", named(m, input))],
  ...["generateContent", "streamGenerateContent", "countTokens", "predict"].map((verb) => [`POST /v1beta/models/*:${verb}`,
    (m: string | undefined) => post(`/v1beta/models/${m ?? ""}:${verb}`, { contents: [{ role: "user", parts: [{ text: "made up" }] }] })] as const),
  ["GET /muse-code/models", () => ({ method: "GET", path: "/muse-code/models" })],
  ["GET /muse-code/config", (m) => ({ method: "GET", path: `/muse-code/config${query(m)}` })],
  ["POST /muse-code/search", (m) => post("/muse-code/search", named(m, { query: "made up" }))],
  ["POST /muse-code/browser_open", (m) => post("/muse-code/browser_open", named(m, { url: "http://127.0.0.1:1" }))],
  ["GET /keep-alive", () => ({ method: "GET", path: "/keep-alive" })],
];

/** How many requests carried the paid key to the stand-in while one request was answered. */
async function paidHits(send: Send): Promise<Readonly<{ hits: number; answer: number | string }>> {
  const before = hits.length;
  const headers = { authorization: `Bearer ${client}` };
  let answer: number | string;
  if (send.method === "WS") {
    answer = await new Promise<string>((done) => {
      const Socket = WebSocket as unknown as new (url: string, options: object) => WebSocket;
      const socket = new Socket(`ws://127.0.0.1:${port}${send.path}`, { headers });
      let opened = false;
      let ended = false;
      const end = () => {
        if (ended) return;
        ended = true;
        clearTimeout(limit);
        done(opened ? "opened" : "refused");
        socket.close();
      };
      const limit = setTimeout(end, 4_000);
      socket.onopen = () => { opened = true; socket.send(JSON.stringify(send.socket)); };
      socket.onmessage = () => setTimeout(end, 200);
      socket.onerror = end;
      socket.onclose = end;
    });
  } else {
    const reply = await fetch(`http://127.0.0.1:${port}${send.path}`, {
      method: send.method, headers: send.form === undefined ? { ...headers, "content-type": "application/json" } : headers,
      signal: AbortSignal.timeout(20_000),
      ...(send.form !== undefined ? { body: send.form } : send.method === "GET" ? {} : { body: JSON.stringify(send.body) }),
    });
    await reply.arrayBuffer();
    answer = reply.status;
  }
  await new Promise((wake) => setTimeout(wake, 100));
  return { hits: hits.slice(before).filter((hit) => hit.who === "paid").length, answer };
}

/** Without the prefix no route may reach the paid key; with it, the routes that do show the count can see one. */
async function everyRoute(model: string): Promise<void> {
  const plain = model.slice("paid-work/".length);
  console.log("| route | no model | plain name | auto | with paid-work/ |\n|---|---|---|---|---|");
  for (const [route, request] of ROUTES) {
    const cells: string[] = [];
    let reached = 0;
    for (const [column, name] of [undefined, plain, "auto", model].entries()) {
      const result = await paidHits(request(name));
      if (column < 3) reached += result.hits;
      cells.push(`${result.hits} (${result.answer})`);
    }
    console.log(`| ${route} | ${cells.join(" | ")} |`);
    check(reached === 0, `${route}: no request without the prefix reaches the paid key`);
  }
}

async function separation(when: string, model: string): Promise<void> {
  const named = await ask(model);
  check(named.reached.some((hit) => hit.who === "paid"), `${when}: the prefixed name reaches the paid key`);
  for (const [label, other] of [["a plain name", model.slice("paid-work/".length)], ["auto", "auto"],
    ["an unknown prefix", `paid-other/${model.slice("paid-work/".length)}`], ["an empty name", ""]] as const) {
    const answer = await ask(other);
    // `auto` must end at the guard, so it reaches no upstream at all.
    check(answer.status >= 400 && !answer.reached.some((hit) => other === "auto" || hit.who === "paid"), `${when}: ${label} does not reach the paid key (HTTP ${answer.status})`);
  }
  const gemini = await ask("", "/v1beta/models/gemini-4-neon:generateContent", { contents: [{ role: "user", parts: [{ text: "made up" }] }] });
  check(gemini.reached.length > 0 && gemini.reached.every((hit) => hit.who === "gemini"), `${when}: gemini-4-neon without a prefix reaches the Gemini key`);
}

const storedAliases = async (): Promise<string> => {
  const read = await manage({ method: "GET", path: "/config/oauth/model-alias" as never });
  return read.status === 200 ? JSON.stringify(JSON.parse(read.body)) : "";
};

try {
  if (binary === undefined) {
    await must(["volume", "create", "--label", `cairn.smoke=${name}`, name]);
    await must(["run", "--rm", "-i", "--volume", `${name}:/data`, "--entrypoint", "sh", MODEL_GATEWAY_IMAGES.gemini.repoDigest, "-c",
      "cat > /data/config.yaml"], config);
  } else {
    await writeFile(join(directory, "config.yaml"), config);
  }
  await start();
  const mapped = await storedAliases();
  check(mapped.includes("made-up-alias"), "the model mapping is stored");
  await rewrite("gemini", () => [{ name: "smoke-gemini", "base-url": standAt, "request-retry": 0, "disable-cooling": true,
    models: [{ name: "gemini-4-neon" }], keys: [{ "api-key": secrets.gemini, "proxy-url": "direct" }] }]);
  await createCliproxyEndpoints(manage).change({ action: "add", name: "local", baseUrl: `${standAt}/v1`, models: ["vendor-model"], key: secrets.endpoint });
  const paid = createCliproxyPaidKeys(manage);
  check(await paid.add("work", secrets.paid, undefined) === "added", "Cairn adds the key and reads the same entry back");
  check((await paid.list()).join() === "work", "the key is listed by name");
  await rewrite("codex", (groups) => groups.map((group) => ({ ...group, "base-url": `${standAt}/v1` })));
  const model = await paidModel();

  await separation("after the add", model);
  await everyRoute(model);
  const tools = [{ type: "function", name: "made_up_tool", parameters: { type: "object", properties: {} } }];
  const forwarded = (await ask("", "/v1/responses", { model, input: "made up", tools })).reached.find((hit) => hit.who === "paid");
  const names = (forwarded === undefined ? [] : (JSON.parse(forwarded.body) as { tools?: { name?: string; type: string }[] }).tools ?? [])
    .map((tool) => tool.name ?? tool.type);
  check(names.join() === "made_up_tool", `the forwarded request has the tools that were sent (${names.join() || "none"})`);

  await stop();
  await start();
  await separation("after a restart", model);
  if (binary === undefined) {
    await must(["rm", "-f", name]);
    containerId = "";
  } else {
    await stop();
    const stored = await readFile(join(directory, "config.yaml"), "utf8");
    await writeFile(join(directory, "config.yaml"), stored);
  }
  await start();
  await separation("after a replaced container", model);

  check(await paid.remove("work", undefined, () => undefined) === "removed" && (await paid.list()).length === 0, "Cairn removes the key and a fresh list lacks it");
  check(!(await ask(model)).reached.some((hit) => hit.who === "paid"), "the removed key is not reached");
  check(await storedAliases() === mapped, "the model mapping is unchanged after the add and the removal");
} finally {
  if (binary === undefined) {
    await docker(["rm", "-f", name], undefined, 60_000);
    await docker(["volume", "rm", name], undefined, 60_000);
  } else if (child?.exitCode === null) {
    await stop();
  }
  stand.close();
  await rm(directory, { recursive: true, force: true });
}
