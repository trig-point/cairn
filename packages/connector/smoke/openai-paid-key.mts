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

async function separation(when: string, model: string): Promise<void> {
  const named = await ask(model);
  check(named.reached.some((hit) => hit.who === "paid"), `${when}: the prefixed name reaches the paid key`);
  for (const [label, other] of [["a plain name", model.slice("paid-work/".length)], ["auto", "auto"],
    ["an unknown prefix", `paid-other/${model.slice("paid-work/".length)}`], ["an empty name", ""]] as const) {
    const answer = await ask(other);
    check(answer.status >= 400 && !answer.reached.some((hit) => hit.who === "paid"), `${when}: ${label} does not reach the paid key (HTTP ${answer.status})`);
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
