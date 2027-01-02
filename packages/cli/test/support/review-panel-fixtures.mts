import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpServer, type ServerResponse } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { text } from "node:stream/consumers";
import { connect, createServer, type AddressInfo } from "node:net";
import { deflateSync } from "node:zlib";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import type { TestContext } from "node:test";
import type { PanelRunWrite } from "@cairn/contract/review-history-tools";
import { credentialEndpoint, currentCredentialBoot, provisionReviewAdmission, ReviewAdmission, reviewBootIdentity } from "@cairn/critic-harness";
import { runReviewPanelCommand } from "../../src/review-panel/command.ts";
import type { PanelSend } from "../../src/review-request.ts";
import { gitIn } from "./backup-sandbox.mts";

export { gitIn };

export const posix = { skip: process.platform !== "darwin" && process.platform !== "linux" };
export const fixtureBirth = "fixture-process";

export function fixtureHost(now = () => 100, inspect = () => fixtureBirth) {
  return { boot: reviewBootIdentity(), wall: () => 100, now, inspect };
}

export async function admissionFixture(context: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-admission-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const directory = join(root, "admission");
  await provisionReviewAdmission("review-fixture", directory);
  return directory;
}

// On macOS /usr/bin/git only looks up and starts the real one, which doubles the cost of every Git call in this file.
const gitFolders = process.platform === "darwin" ? [gitIn(tmpdir(), ["--exec-path"]).trim()] : [];

export function requestSandbox(context: TestContext) {
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-request-")));
  const clearedNames = [
    "CRITIC_BILLING", "CODEX_HOME", "YO_PROXY_URL", "YO_PROXY_SECRET",
    "CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE",
    "CAIRN_REVIEW_GOOGLE_BASE_URL", "CAIRN_REVIEW_GOOGLE_HEADER_FILE",
  ] as const;
  const priorCleared = clearedNames.map(name => [name, process.env[name]] as const);
  const prior = { state: process.env.XDG_STATE_HOME, path: process.env.PATH, config: process.env.XDG_CONFIG_HOME, home: process.env.HOME };
  process.env.XDG_STATE_HOME = scratch;
  process.env.XDG_CONFIG_HOME = scratch;
  // A Claude seat with no sign-in on record is not set up, so the stand-ins get one, not this machine's.
  process.env.HOME = join(scratch, "signed-in-home");
  mkdirSync(join(process.env.HOME, ".claude"), { recursive: true });
  writeFileSync(join(process.env.HOME, ".claude", ".credentials.json"), "{}", { mode: 0o600 });
  process.env.PATH = [dirname(process.execPath), ...gitFolders, "/usr/bin", "/bin"].join(delimiter);
  for (const name of clearedNames) delete process.env[name];
  context.after(() => {
    for (const [name, value] of priorCleared) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    if (prior.state === undefined) delete process.env.XDG_STATE_HOME; else process.env.XDG_STATE_HOME = prior.state;
    if (prior.config === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prior.config;
    if (prior.path === undefined) delete process.env.PATH; else process.env.PATH = prior.path;
    if (prior.home === undefined) delete process.env.HOME; else process.env.HOME = prior.home;
    rmSync(scratch, { recursive: true, force: true });
  });
  const prompt = join(scratch, "focus.md");
  writeFileSync(prompt, "Check the committed change.");
  const args = (id: string) => ["--prompt-file", prompt, "--request-id", id, "--repo", scratch, "--base-remote", "fixture", "--include", "qwen3.8"];
  return { scratch, prompt, args };
}

// Answers with the prompt it was given, so a case can read what a reviewer was told.
export const echoingCodex = `#!${process.execPath}
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "--version") console.log("codex-cli 0.179.0");
else if (args.includes("login")) console.log("Logged in using ChatGPT");
else if (args[0] === "debug") console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }, { slug: "gpt-6.1-terra" }] }));
else require("node:stream/consumers").text(process.stdin).then(prompt => {
  fs.writeFileSync(args[args.indexOf("-o") + 1], JSON.stringify({ review: prompt + "\\nVERDICT: SHIP" }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 11, output_tokens: 7 } }));
});
`;

// Joined so the config guard does not read a fixture tunnel target as a configured host.
export const modelHost = ["anthropic", "com"].join(".");

// Answers auth status only after a request through its proxy, which a check that blocks the event loop cannot get.
export const poolClaude = `#!/usr/bin/env node
const fs = require("node:fs");
const options = process.argv.slice(2);
const proxy = process.env.HTTPS_PROXY;
const emit = value => console.log(JSON.stringify(value));
const tunnel = (name, next) => {
  const head = ["CONNECT", [name, 443].join(":"), "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n";
  const socket = require("node:net").connect(Number(new URL(proxy).port), "127.0.0.1",
    () => socket.write(head));
  socket.once("data", () => next(socket));
};
if (options[0] === "--version") console.log("2.1.333 (Claude Code)");
else if (options[0] === "auth") {
  if (proxy) fs.writeFileSync(__dirname + "/port", new URL(proxy).port);
  const report = () => emit({
    loggedIn: !fs.existsSync(__dirname + "/signed-out") && (Boolean(proxy) || !fs.existsSync(__dirname + "/no-own-login")),
    authMethod: proxy ? "oauth_token" : ["claude", "ai"].join("."), apiProvider: "firstParty" });
  if (proxy) tunnel("auth.${modelHost}", socket => { socket.destroy(); report(); });
  else report();
} else {
  fs.appendFileSync(__dirname + "/launches", JSON.stringify({ options, env: process.env }) + "\\n");
  process.stdin.resume().on("end", () => {
    const model = options[options.indexOf("--model") + 1];
    const tools = options.indexOf("--allowedTools");
    const finish = () => {
      emit({ type: "system", subtype: "init", tools: tools < 0 ? [] : options[tools + 1].split(","),
        mcp_servers: tools < 0 ? [] : [{ name: "committed_view", status: "connected" }], plugins: [], skills: [] });
      emit({ type: "result", is_error: false, result: model.includes("opus") ? "APPROVE" : "No findings. The supplied commit evidence holds an empty tree, so there is no changed line to cite and nothing that could regress at run time.",
        modelUsage: { [model]: { inputTokens: 1, outputTokens: 1 } } });
    };
    if (proxy && fs.existsSync(__dirname + "/hang")) tunnel("review.${modelHost}", () => {});
    else finish();
  });
}
`;

export async function storedRunFixture(context: TestContext) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "checkout");
  mkdirSync(repo);
  const commit = () => {
    gitIn(repo, ["add", "-A"]);
    gitIn(repo, ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-qm", "change"]);
    return gitIn(repo, ["rev-parse", "HEAD"]).trim();
  };
  gitIn(repo, ["init", "-q"]);
  writeFileSync(join(repo, "kept.txt"), "kept row\n");
  const base = commit();
  gitIn(repo, ["update-ref", "refs/remotes/fixture/main", base]);
  gitIn(repo, ["config", "remote.fixture.url", "http://127.0.0.1:1/cairn-github/Owner/Repo"]);
  writeFileSync(join(repo, "kept.txt"), "changed row\n");
  writeFileSync(join(repo, "generated.txt"), "generated row\n");
  const head = commit();
  const codexHome = process.env.CODEX_HOME;
  context.after(() => { if (codexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = codexHome; });
  process.env.CODEX_HOME = join(scratch, "authority");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "fixture", { mode: 0o600 });
  const bin = join(scratch, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), echoingCodex, { mode: 0o700 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);
  const errors: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => { errors.push(String(chunk)); return true; });
  let answer: Awaited<ReturnType<PanelSend>> = { kind: "stored" };
  let beforeSend: ((runId: string) => void) | undefined;
  const sent: { operationId?: string; arguments: PanelRunWrite }[] = [];
  const unsentRoot = join(scratch, "cairn", "review-unsent");
  const execution = { readSettings: () => Promise.resolve({ status: "no-cairn" as const, revision: "unset" as const, readAt: new Date().toISOString() }),
    admissionDirectory: directory, openAdmission: () => ReviewAdmission.open(directory, fixtureHost()), isRunStored: () => Promise.resolve(false),
    beforeDelivery: () => { for (const name of beforeSend ? unsent() : []) beforeSend!(name.slice(0, -".json".length)); },
    sendPanelRun: ((operation) => { sent.push(operation as never); return Promise.resolve(answer); }) as PanelSend };
  const run = async (id: string, ...more: string[]) => {
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["--prompt-file", prompt, "--request-id", id, "--repo", repo, "--base-remote", "fixture",
      "--include", "codex-gpt-6.2-sol", ...more], line => output.push(line), execution);
    return { exitCode, output };
  };
  const store = async (id: string) => {
    const output: string[] = [];
    const exitCode = await runReviewPanelCommand(["store", id], line => output.push(line), execution);
    return { exitCode, output };
  };
  const unsent = () => { try { return readdirSync(unsentRoot).sort(); } catch { return []; } };
  // Runs inside the stand-in seat, before it answers.
  const seatAlso = (code: string) => writeFileSync(join(bin, "codex"), echoingCodex.replace('fs.writeFileSync(args[args.indexOf("-o") + 1]',
    `${code}\n  fs.writeFileSync(args[args.indexOf("-o") + 1]`), { mode: 0o700 });
  return { repo, prompt, base, head, commit, run, store, sent, errors, unsent, unsentRoot, execution, seatAlso,
    answers: (next: typeof answer, before?: typeof beforeSend) => { answer = next; beforeSend = before; } };
}

export const repoAnswer = (state: "nobody" | "worker" | "not-known", reason?: string) =>
  ({ kind: "answer" as const, repository: "owner/repo", number: 5, state, agents: [], ...reason === undefined ? {} : { reason } });

export function approachArgs(file: string, id: string) {
  // Test contract corrected because: the Muse approach seat ID is now muse-ember.
  return ["--mode", "approach", "--prompt-file", file, "--request-id", id, "--ticket", "CAI-4327", "--round", "R1", "--include", "muse-ember"];
}

// The handoff files the credential owner publishes: the header, and a receipt that stamps it and its folder.
export function writeGatewayHeader(scratch: string, baseUrl: string): string {
  const folder = mkdtempSync(join(scratch, "seat-"));
  const header = join(folder, "authorization.header");
  writeFileSync(header, "Authorization: Bearer fixture-only\n", { mode: 0o600 });
  const file = statSync(header, { bigint: true });
  const directory = statSync(folder, { bigint: true });
  const issuedAt = Date.now();
  writeFileSync(join(folder, "route.json"), JSON.stringify({ version: 1, kind: "gateway",
    endpoint: credentialEndpoint("gateway", baseUrl).href, boot: currentCredentialBoot(), issuedAt, expiresAt: issuedAt + 60_000,
    header: [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":"), directory: [directory.dev, directory.ino].join(":") }),
  { mode: 0o600 });
  return header;
}

export async function approachGateway(context: TestContext, asked: (database: DatabaseSync) => string | undefined,
  opened: (admission: ReviewAdmission) => void = () => {}) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const database = new DatabaseSync(join(directory, "admission.sqlite"), { readOnly: true });
  context.after(() => database.close());
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      const { model } = JSON.parse(body) as { model: string };
      const review = asked(database);
      if (review !== undefined) response.writeHead(200, { "content-type": "text/event-stream" }).end(reviewStream(model, review));
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const prior = { url: process.env.CAIRN_REVIEW_GATEWAY_BASE_URL, header: process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE };
  context.after(() => {
    if (prior.url === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_BASE_URL; else process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = prior.url;
    if (prior.header === undefined) delete process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE; else process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = prior.header;
  });
  process.env.CAIRN_REVIEW_GATEWAY_BASE_URL = baseUrl;
  process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE = writeGatewayHeader(scratch, baseUrl);
  const stderr: string[] = [];
  context.mock.method(process.stderr, "write", (chunk: string) => { stderr.push(String(chunk)); return true; });
  const openAdmission = async () => {
    const admission = await ReviewAdmission.open(directory, fixtureHost());
    opened(admission);
    return admission;
  };
  return { prompt, scratch, stderr, database, openAdmission, directory };
}

export type GeminiRequest = { authorization: string | undefined; body: { model: string; reasoning_effort?: string; messages: { role: string; content: string | null }[] } };

/** The Gemini gateway port and a config that names it, beside the round's own gateway. */
export async function geminiGateway(context: TestContext, scratch: string, answer: (request: GeminiRequest, response: ServerResponse) => void) {
  const requests: GeminiRequest[] = [];
  const state = { keyStatus: 200 };
  const server = createHttpServer((request, response) => {
    void text(request).then(body => {
      if (request.method === "GET") return void response.writeHead(state.keyStatus, { "content-type": "application/json" }).end('{"models":[]}');
      const seen = { authorization: request.headers.authorization, body: JSON.parse(body) as GeminiRequest["body"] };
      requests.push(seen);
      answer(seen, response);
    });
  }).listen(0, "127.0.0.1");
  context.after(() => server.close());
  await once(server, "listening");
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  const clientKeyPath = join(scratch, "cairn", "client-key");
  mkdirSync(join(scratch, "cairn"), { recursive: true });
  writeFileSync(clientKeyPath, "fixture-gemini-key\n", { mode: 0o600 });
  config.connector!.modelGateway = { mode: "gateway", relayUrl: "wss://127.0.0.1", clientKeyPath,
    gemini: { port: (server.address() as AddressInfo).port } };
  writeFileSync(join(scratch, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
  return { requests, state, close: () => new Promise(resolve => server.close(resolve)) };
}

export function emptyCommitCheckout(repo: string): void {
  const store = (type: string, content: string) => {
    const data = Buffer.from(`${type} ${Buffer.byteLength(content)}\0${content}`);
    const name = createHash("sha1").update(data).digest("hex");
    mkdirSync(join(repo, ".git", "objects", name.slice(0, 2)), { recursive: true });
    writeFileSync(join(repo, ".git", "objects", name.slice(0, 2), name.slice(2)), deflateSync(data));
    return name;
  };
  const tree = store("tree", "");
  const head = store("commit", `tree ${tree}\nauthor Seat <seat@example.invalid> 1 +0000\ncommitter Seat <seat@example.invalid> 1 +0000\n\nfixture\n`);
  mkdirSync(join(repo, ".git", "refs", "remotes", "fixture"), { recursive: true });
  writeFileSync(join(repo, ".git", "HEAD"), `${head}\n`);
  writeFileSync(join(repo, ".git", "refs", "remotes", "fixture", "main"), `${head}\n`);
}

// Tells the gateway fixture that it started, and in one round first needs the event loop that serves the pool listener.
const panelCodex = `#!/usr/bin/env node
const fs = require("node:fs");
const net = require("node:net");
const options = process.argv.slice(2);
const read = name => fs.readFileSync(__dirname + "/" + name, "utf8");
const loggedIn = () => console.log("Logged in using ChatGPT");
if (options[0] === "--version") console.log("codex-cli 999.0.0");
else if (options.includes("login")) loggedIn();
else if (options.includes("debug")) {
  const catalog = () => console.log(JSON.stringify({ models: [{ slug: "gpt-6.2-sol" }] }));
  if (!fs.existsSync(__dirname + "/needs-listener")) catalog();
  else {
    const tunnel = () => {
      watcher?.close();
      const socket = net.connect(Number(read("port")), "127.0.0.1", () => socket.write(["CONNECT", "codex.invalid:1", "HTTP/1.1"].join(" ") + "\\r\\n\\r\\n"));
      socket.once("data", () => { socket.destroy(); catalog(); });
    };
    let watcher;
    if (fs.existsSync(__dirname + "/port")) tunnel();
    else watcher = fs.watch(__dirname, () => { if (fs.existsSync(__dirname + "/port") && read("port")) tunnel(); });
  }
} else if (fs.existsSync(__dirname + "/codex-answers")) {
  // An approach reviewer answers, after a request through its listener when it was given one.
  fs.appendFileSync(__dirname + "/codex-launches", JSON.stringify({ options }) + "\\n");
  process.stdin.resume().on("end", () => {
    const answer = () => {
      fs.writeFileSync(options[options.indexOf("-o") + 1], JSON.stringify({ review: "APPROVE" }));
      console.log(JSON.stringify({ type: "turn.completed" }));
    };
    const provider = options.find(option => option.includes(".base_url="));
    if (!provider) return answer();
    require("node:http").get(provider.split("'")[1] + "/reviewer", response => {
      response.resume();
      if (response.statusCode === 200) answer();
      else process.exit(1);
    });
  });
} else {
  fs.appendFileSync(__dirname + "/codex-reviews", "started\\n");
  const provider = options.find(option => option.includes(".base_url="));
  if (provider) fs.appendFileSync(__dirname + "/codex-routes", provider + "\\n");
  const socket = net.connect(Number(read("gateway-port")), "127.0.0.1", () => socket.write("CODEX\\r\\n\\r\\n"));
  socket.once("data", () => process.exit(1));
}
`;

export interface PoolState {
  heads: string[];
  status: string;
  catalogStatus: string;
  catalogReads: number;
  balancerHeads: string[];
  onReview: () => void;
  onProbe: ((answer: () => void) => void) | undefined;
  onCatalog: (() => void) | undefined;
  onModels: ((reply: () => void) => void) | undefined;
  codexStarted: PromiseWithResolvers<void>;
}

/** Stand-in CLIs, both pool listeners' upstreams and a way to choose the config, under one sandbox. */
export async function poolFixture(context: TestContext) {
  const { scratch, prompt } = requestSandbox(context);
  const directory = await admissionFixture(context);
  const repo = join(scratch, "repo");
  const bin = join(scratch, "bin");
  emptyCommitCheckout(repo);
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), poolClaude, { mode: 0o700 });
  writeFileSync(join(bin, "codex"), panelCodex, { mode: 0o700 });
  const priorCodexHome = process.env.CODEX_HOME;
  context.after(() => {
    if (priorCodexHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = priorCodexHome;
  });
  process.env.CODEX_HOME = join(scratch, "codex-home");
  mkdirSync(process.env.CODEX_HOME);
  writeFileSync(join(process.env.CODEX_HOME, "auth.json"), "{}", { mode: 0o600 });
  process.env.PATH = [bin, process.env.PATH].join(delimiter);

  const key = "fixture-gateway-key";
  const keyPath = join(scratch, "gateway-key");
  const caPath = join(scratch, "ca.pem");
  writeFileSync(keyPath, key, { mode: 0o600 });
  writeFileSync(caPath, "fixture");
  const state: PoolState = { heads: [], status: "200 Connection Established", catalogStatus: "200 OK", catalogReads: 0, balancerHeads: [],
    onReview: () => {}, onProbe: undefined, onCatalog: undefined, onModels: undefined, codexStarted: Promise.withResolvers<void>() };
  const gateway = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    if (head.toString("latin1").startsWith("CODEX")) {
      state.codexStarted.resolve();
      socket.end("seen");
      return;
    }
    state.heads.push(head.toString("latin1"));
    const answer = () => socket.write(`HTTP/1.1 ${state.status}\r\n\r\n`);
    if (state.onProbe && head.includes(`api.${modelHost}`)) state.onProbe(answer);
    else answer();
    if (head.includes(`review.${modelHost}`)) state.onReview();
  }));
  context.after(() => gateway.close());
  gateway.listen(0, "127.0.0.1");
  await once(gateway, "listening");
  writeFileSync(join(bin, "gateway-port"), String((gateway.address() as AddressInfo).port));
  const config = buildMemberInstallConfig({ nodeId: "review-fixture", uplinkUrl: "wss://127.0.0.1/connector",
    environment: { HOME: scratch }, repositoryRoot: scratch, nodeProgram: process.execPath, connectorLabel: "cairn.connector" });
  config.connector!.modelGateway = { mode: "client", relayUrl: "wss://127.0.0.1", clientKeyPath: keyPath,
    claude: { port: (gateway.address() as AddressInfo).port, caCertPath: caPath } };
  const balancer = createServer(socket => socket.on("error", () => undefined).once("data", head => {
    const reply = () => socket.end(["HTTP/1.1 " + state.catalogStatus, "Content-Length: 0", "", ""].join("\r\n"));
    // A reviewer's own request, which only a listener that adds the key can have sent here.
    if (head.toString("latin1").startsWith("GET /backend-api/codex/reviewer ")) {
      state.balancerHeads.push(head.toString("latin1"));
      return state.onModels ? state.onModels(reply) : reply();
    }
    state.catalogReads += 1;
    if (state.onCatalog) return state.onCatalog();
    reply();
  }));
  context.after(() => balancer.close());
  balancer.listen(0, "127.0.0.1");
  await once(balancer, "listening");
  config.connector!.modelGateway.codex = { port: (balancer.address() as AddressInfo).port };
  const configure = (name: string, text: string) => {
    process.env.XDG_CONFIG_HOME = join(scratch, name);
    mkdirSync(join(scratch, name, "cairn"), { recursive: true });
    writeFileSync(join(scratch, name, "cairn", "config.json"), text, { mode: 0o600 });
  };
  return { scratch, prompt, directory, repo, bin, key, config, configure, state };
}

export async function refusedConnection(port: number): Promise<void> {
  await assert.rejects(once(connect(port, "127.0.0.1"), "connect"), { code: "ECONNREFUSED" });
}

export const shipReview = "The guard preserves the installed receipt on an invalid deployment.\nVERDICT: SHIP";

export function reviewStream(model: string, review = shipReview): string {
  return [
    { model, choices: [{ index: 0, delta: { role: "assistant", content: review }, finish_reason: null }] },
    { model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    { model, choices: [], usage: { prompt_tokens: 5, completion_tokens: 3 } },
  ].map(chunk => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n";
}
