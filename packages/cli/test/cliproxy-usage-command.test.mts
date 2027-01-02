import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hash as hashManagementSecret } from "bcryptjs";
import test, { type TestContext } from "node:test";
import { MODEL_GATEWAY_IMAGES } from "@cairn/contract/fleet";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createCliGeminiPool } from "../src/cliproxy-install.ts";
import { writeInitialCliproxyConfig } from "../src/cliproxy-config.ts";
import { runGeminiUsageCommand } from "../src/cliproxy-usage-command.ts";
import { writeInstallRecord } from "../src/host-install-record.ts";
import { createModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import { readGatewayDockerRecord } from "../src/gateway-docker-endpoint.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import type { ModelGatewayDockerAdapter } from "../src/model-gateway-runtime.ts";

const CONTAINER_ID = "a".repeat(64);
const IMAGE_ID = "sha256:" + "b".repeat(64);
const ETAG = '"' + "c".repeat(64) + '"';
const GEMINI_IMAGE = MODEL_GATEWAY_IMAGES.gemini.repoDigest;
const POOL = "/config/api-keys/gemini";
const USAGE = "/observability/usage/api-keys";
const CREDENTIALS = "/credentials";

type Reply = { status: number; body: string; etag?: string; exitCode?: number };
const key = () => randomBytes(32).toString("base64url");
const hash = (value: string) => createHash("sha256").update(value).digest("hex");

async function gateway(context: TestContext, secondKey?: string) {
  const root = await mkdtemp(join(tmpdir(), "gemini-usage-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_STATE_HOME: join(root, "state") };
  const upstream = key();
  const management = key();
  const fingerprint = hash(upstream);
  const { recordPath } = resolveHostInstallPaths(environment, "");
  const writeRecord = (containerId?: string) => writeInstallRecord(recordPath, {
    version: 1, services: {}, pendingRestarts: [], tunnelDigest: null,
    modelGateway: { balancers: ["gemini"], publicCaPath: join(root, "unused.pem"), resources: [{
      kind: "container", name: "cliproxyapi", ...(containerId === undefined ? {} : { containerId }),
      image: GEMINI_IMAGE, volume: "cliproxyapi-data", ports: [8317], created: true,
    }] },
  });
  await writeRecord(CONTAINER_ID);
  let config = "";
  await writeInitialCliproxyConfig(management, contents => { config = contents; return Promise.resolve(); });
  const placeholder = (JSON.parse(config) as { access: { "api-keys": string[] } }).access["api-keys"][0]!;
  let configuredPool = "[]";
  const pool = createCliGeminiPool(request => {
    if (request.path === "/credentials") return Promise.resolve({ status: 200, body: '{"files":[]}' });
    if (request.method === "GET") return Promise.resolve({ status: 200, body: configuredPool, etag: ETAG });
    if (request.method !== "PUT") throw new Error("unexpected method");
    configuredPool = JSON.stringify(request.body);
    return Promise.resolve({ status: 200, body: '{"status":"ok"}', etag: '"' + "d".repeat(64) + '"' });
  });
  await pool.change({ action: "add", key: upstream });
  if (secondKey !== undefined) await pool.change({ action: "add", key: secondKey });
  const state: { running: boolean; drifted: boolean; inspection?: "failed" | "timed-out" | "wrong-id"; restoredHash?: string } =
    { running: true, drifted: false };
  const requests: string[] = [];
  let dockerCalls = 0;
  const responses = new Map<string, Reply>([
    [POOL, { status: 200, body: configuredPool, etag: ETAG }],
    [USAGE, { status: 200, body: JSON.stringify({ gemini: { ["|" + upstream]: capturedUsage } }) }],
    [CREDENTIALS, { status: 200, body: '{"files":[]}' }],
  ]);
  const stdout: string[] = [], stderr: string[] = [], diagnostics: string[] = [];
  const secrets = [upstream, management, placeholder];
  const adapter: ModelGatewayDockerAdapter = {
    hostPath: path => Promise.resolve(path),
    run: (args, _mode, signal) => {
      dockerCalls += 1;
      assert.ok(signal);
      if (args[0] === "image" && args.at(-1) === GEMINI_IMAGE) return Promise.resolve({ exitCode: 0, stdout: IMAGE_ID });
      assert.equal(args.at(-1), CONTAINER_ID);
      if (state.inspection === "failed") return Promise.resolve({ exitCode: 1, stdout: "", stderr: management });
      if (state.inspection === "timed-out") return Promise.reject(new DOMException(management, "TimeoutError"));
      const inspectedId = state.inspection === "wrong-id" ? "e".repeat(64) : CONTAINER_ID;
      const verified = args.includes("{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.Name}}");
      return Promise.resolve({ exitCode: 0, stdout: verified
        ? `${CONTAINER_ID}|${IMAGE_ID}|true|bridge|/cliproxyapi`
        : `${inspectedId}|/cliproxyapi|1|["ALL"]|["no-new-privileges"]|volume:cliproxyapi-data:/data:true|${state.running}|2026-12-28T10:00:00.000000001Z` });
    },
    runWithInput: async (args, input, signal, output) => {
      dockerCalls += 1;
      assert.ok(signal);
      assert.ok(output);
      assert.equal(args[args.indexOf("--log-driver") + 1], "none");
      assert.equal(args.some(arg => secrets.some(secret => arg.includes(secret))), false);
      if (args.includes("none") && !args.includes(`container:${CONTAINER_ID}`)) {
        const storedConfig = state.restoredHash === undefined ? config : config.replace(JSON.stringify(management), JSON.stringify(state.restoredHash));
        output(management + "\0" + (state.drifted ? upstream : storedConfig), "stdout");
        return { exitCode: 0, stdout: "" };
      }
      const body = await input(signal);
      assert.equal(body.includes("Authorization: Bearer " + management), true);
      assert.equal(body.includes('request = "GET"'), true);
      const path = [POOL, USAGE, CREDENTIALS].find(candidate => body.includes("/v8/management" + candidate + '"'));
      if (path === undefined) { requests.push("unexpected"); throw new Error("Unexpected management read."); }
      requests.push(path);
      const response = responses.get(path);
      if (response === undefined) throw new Error("Missing fake response.");
      output(`HTTP/1.1 ${response.status}\r\n${response.etag === undefined ? "" : "ETag: " + response.etag + "\r\n"}\r\n${response.body}`, "stdout");
      output(secrets.join(" "), "stderr");
      return { exitCode: response.exitCode ?? 0, stdout: "", stderr: secrets.join(" ") };
    },
  };
  const run = (debug?: string, docker = adapter) => {
    stdout.length = 0;
    stderr.length = 0;
    diagnostics.length = 0;
    requests.length = 0;
    return runGeminiUsageCommand({ environment: debug === undefined ? environment : { ...environment, NODE_DEBUG: debug }, adapter: docker, print: line => stdout.push(line), warn: line => stderr.push(line),
      progress: { isTerminal: false, write: line => diagnostics.push(line) } });
  };
  return { upstream, fingerprint, run, adapter, environment, responses, requests, stdout, stderr, recordPath, writeRecord, state, get dockerCalls() { return dockerCalls; }, verifyCanaries() {
    const displayed = [...stdout, ...stderr, ...diagnostics].join("\n");
    assert.equal(secrets.some(secret => displayed.includes(secret)), false, "output must exclude credentials");
  } };
}

void test("Gemini usage settles Windows Docker before starting its read deadline", async context => {
  const fixture = await gateway(context);
  const clock = new SteppedAdmissionClock();
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  context.mock.method(AbortSignal, "timeout", (milliseconds: number) => {
    if (milliseconds !== 25_000) return timeout(milliseconds);
    const abort = new AbortController();
    clock.schedule(() => abort.abort(), milliseconds);
    return abort.signal;
  });
  const adapter = createModelGatewayDockerAdapter("win32", (program, args, mode, signal) => {
    if (args.at(-1) === "{{.ID}}") {
      clock.step(program === "docker" ? 12_000 : 15_000);
      return Promise.resolve({ exitCode: 0, stdout: "" });
    }
    assert.equal(program, "docker");
    if (args[0] === "info") return Promise.resolve({ exitCode: 0, stdout: "native" });
    return fixture.adapter.run(args, mode, signal);
  }, undefined, (_program, args, input, signal, output) => fixture.adapter.runWithInput!(args, input, signal, output),
  undefined, undefined, () => readGatewayDockerRecord(fixture.environment), clock);
  assert.equal(await fixture.run(undefined, adapter), 0);
  assert.deepEqual(fixture.requests, [POOL, USAGE, CREDENTIALS]);
});

void test("Gemini usage prints fingerprint counts without exposing credentials", async context => {
  const fixture = await gateway(context);
  fixture.responses.set(CREDENTIALS, { status: 200, body: JSON.stringify({ files: [{
    provider: "gemini", account_type: "api_key", account: fixture.upstream, status: "active", disabled: false, unavailable: false,
    status_message: fixture.upstream, cooldowns: [
      { scope: "credential", remaining_seconds: 7 },
      { scope: "model", remaining_seconds: 0 },
      { scope: "model", model_key: fixture.upstream, remaining_seconds: 23 },
    ],
  }, {
    provider: "gemini", account_type: "oauth", account: fixture.upstream, status: "disabled", disabled: true,
  }] }) });
  assert.equal(await fixture.run(), 0);
  fixture.verifyCanaries();
  assert.deepEqual(fixture.stdout.slice(1), [
    `${fixture.fingerprint}  2 succeeded, 0 failed (last 20 ten-minute buckets: 2 succeeded, 0 failed)`,
    "  Status: active. Cooldown: credential 7s, longest model 23s.",
  ]);
  assert.deepEqual(fixture.stderr, []);
  assert.deepEqual(fixture.requests, [POOL, USAGE, CREDENTIALS]);
});

void test("Gemini usage shows the lifetime of the request counters", async context => {
  const fixture = await gateway(context);
  assert.equal(await fixture.run(), 0);
  assert.equal(fixture.stdout[0], "Totals per upstream key since CLIProxyAPI started or the key was recreated.");
});

void test("Gemini usage reports unavailable reads without credential diagnostics", async context => {
  const fixture = await gateway(context);
  const poolReply = fixture.responses.get(POOL)!;
  const cases: readonly { path: string; reply: Reply; reason: string }[] = [
    { path: USAGE, reply: { status: 200, body: fixture.upstream, exitCode: 7 }, reason: "unreachable" },
    { path: USAGE, reply: { status: 401, body: fixture.upstream }, reason: "authentication-failed" },
    { path: USAGE, reply: { status: 429, body: fixture.upstream }, reason: "http-client-error" },
    { path: USAGE, reply: { status: 503, body: fixture.upstream }, reason: "http-server-error" },
    { path: USAGE, reply: { status: 302, body: fixture.upstream }, reason: "unexpected-http-status" },
    { path: USAGE, reply: { status: 200, body: fixture.upstream, etag: "malformed" }, reason: "malformed-response" },
    { path: USAGE, reply: { status: 200, body: fixture.upstream }, reason: "malformed-response" },
    { path: USAGE, reply: { status: 200, body: JSON.stringify({
      gemini: { ["|" + fixture.upstream]: { ...capturedUsage, recent_requests: [] } },
    }) }, reason: "malformed-response" },
    { path: POOL, reply: { status: 200, body: poolReply.body }, reason: "missing-etag" },
  ];
  for (const { path, reply, reason } of cases) {
    fixture.responses.set(path, reply);
    assert.equal(await fixture.run(), 1);
    fixture.verifyCanaries();
    assert.deepEqual(fixture.stdout, []);
    assert.deepEqual(fixture.stderr, [`Gemini usage unavailable (${reason}).`]);
  }
});

void test("Gemini usage distinguishes zero counters from missing counters and an empty pool", async context => {
  const fixture = await gateway(context);
  const zero = { success: 0, failed: 0,
    recent_requests: capturedUsage.recent_requests.map(bucket => ({ ...bucket, success: 0, failed: 0 })) };
  fixture.responses.set(USAGE, { status: 200, body: JSON.stringify({ gemini: {
    ["|" + fixture.upstream]: zero,
    ["|" + key()]: capturedUsage,
  } }) });
  assert.equal(await fixture.run(), 0);
  fixture.verifyCanaries();
  assert.equal(fixture.stdout.length, 3);
  assert.equal(fixture.stdout[1],
    `${fixture.fingerprint}  0 succeeded, 0 failed (last 20 ten-minute buckets: 0 succeeded, 0 failed)`);
  assert.equal(fixture.stdout[2], "Status and cooldown: not reported for API keys.");

  fixture.responses.set(USAGE, { status: 200, body: "{}" });
  assert.equal(await fixture.run(), 1);
  fixture.verifyCanaries();
  assert.equal(fixture.stdout[1], `${fixture.fingerprint}  No usage reading`);
  assert.deepEqual(fixture.stderr, ["Gemini usage missing for configured keys."]);

  fixture.responses.set(POOL, { status: 200, etag: ETAG, body: "[]" });
  assert.equal(await fixture.run(), 0);
  assert.deepEqual(fixture.stdout, ["No Gemini accounts or keys."]);
  assert.deepEqual(fixture.requests, [POOL, CREDENTIALS]);
});

void test("Gemini usage refuses transport tracing before reading credentials", async context => {
  const fixture = await gateway(context);
  for (const debug of ["stream", "CHILD_PROCESS", "net", "http", "https", "tls", "str*", "*"]) {
    assert.equal(await fixture.run(debug), 1);
    fixture.verifyCanaries();
    assert.deepEqual(fixture.stdout, []);
    assert.deepEqual(fixture.stderr, ["Gemini usage unavailable with Node transport debugging."]);
    assert.equal(fixture.dockerCalls, 0);
  }
});

void test("Gemini usage names stopped containers, drifted configs and unreadable install records", async context => {
  const fixture = await gateway(context);
  fixture.state.running = false;
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.stderr, ["Gemini usage unavailable (container-stopped)."]);
  assert.deepEqual(fixture.requests, []);
  fixture.state.running = true;
  fixture.state.drifted = true;
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.stderr, ["Gemini usage unavailable (malformed-response)."]);
  assert.deepEqual(fixture.requests, []);
  await writeFile(fixture.recordPath, fixture.upstream);
  const calls = fixture.dockerCalls;
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.stderr, ["Gemini usage unavailable (install-record-unavailable)."]);
  assert.equal(fixture.dockerCalls, calls);
  fixture.verifyCanaries();
});

void test("Gemini usage identifies a mismatched management secret after restore", async context => {
  const fixture = await gateway(context);
  fixture.state.restoredHash = await hashManagementSecret(key(), 4);
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.stdout, []);
  assert.deepEqual(fixture.stderr, ["Gemini usage unavailable (management-secret-unavailable)."]);
  assert.deepEqual(fixture.requests, []);
  fixture.verifyCanaries();
});

void test("Gemini usage distinguishes an invalid install record from Docker inspection failures", async context => {
  const fixture = await gateway(context);
  const cases = [
    { inspection: "failed", reason: "unreachable" },
    { inspection: "timed-out", reason: "unreachable" },
    { inspection: "wrong-id", reason: "container-identity-mismatch" },
  ] as const;
  for (const { inspection, reason } of cases) {
    fixture.state.inspection = inspection;
    const calls = fixture.dockerCalls;
    assert.equal(await fixture.run(), 1);
    assert.deepEqual(fixture.stdout, []);
    assert.deepEqual(fixture.stderr, [`Gemini usage unavailable (${reason}).`]);
    assert.equal(fixture.dockerCalls, calls + 1);
    fixture.verifyCanaries();
  }
  await fixture.writeRecord();
  const calls = fixture.dockerCalls;
  assert.equal(await fixture.run(), 1);
  assert.deepEqual(fixture.stderr, ["Gemini usage unavailable (install-record-unavailable)."]);
  assert.equal(fixture.dockerCalls, calls);
});

void test("Gemini usage reports a partial reading and shows the missing credential note once", async context => {
  const secondKey = key();
  const fixture = await gateway(context, secondKey);
  assert.equal(await fixture.run(), 1);
  assert.ok(fixture.stdout.some(line => line.startsWith(fixture.fingerprint + "  2 succeeded")));
  assert.ok(fixture.stdout.includes(hash(secondKey) + "  No usage reading"));
  assert.deepEqual(fixture.stdout.filter(line => /status/iu.test(line)), ["Status and cooldown: not reported for API keys."]);
  assert.deepEqual(fixture.stderr, ["Gemini usage missing for configured keys."]);
  fixture.verifyCanaries();
});

void test("Gemini usage preserves unavailable status and treats omitted or empty cooldowns as none", async context => {
  const fixture = await gateway(context);
  for (const cooldowns of [undefined, null, []]) {
    fixture.responses.set(CREDENTIALS, { status: 200, body: JSON.stringify({ files: [{
      provider: "gemini", account_type: "api_key", account: fixture.upstream, status: "active",
      disabled: false, unavailable: true, cooldowns,
    }] }) });
    assert.equal(await fixture.run(), 0);
    assert.equal(fixture.stdout[2], "  Status: unavailable. Cooldown: none.");
    assert.deepEqual(fixture.stderr, []);
  }
  fixture.responses.set(CREDENTIALS, { status: 503, body: fixture.upstream });
  assert.equal(await fixture.run(), 1);
  assert.equal(fixture.stdout.length, 2);
  assert.deepEqual(fixture.stderr, ["Accounts and key states not read (http-server-error)."]);
  fixture.verifyCanaries();
});

void test("Gemini usage lists each Google account with its own state line", async context => {
  const fixture = await gateway(context);
  fixture.responses.set(POOL, { status: 200, etag: ETAG, body: "[]" });
  const account = { provider: "antigravity", status: "active", disabled: false, requires_sign_in: false, quota_blocked: false,
    name: "made-up-file", email: "made-up-address" };
  fixture.responses.set(CREDENTIALS, { status: 200, body: JSON.stringify({ files: [
    { ...account, ...capturedUsage },
    { ...account, quota_blocked: true, next_retry_after: "2999-01-01T00:00:00Z", success: "many",
      cooldowns: [{ scope: "model", model_key: "gemini-4-neon-high", reason: "quota", retry_at: "2999-01-01T00:00:00Z" }] },
    { ...account, quota_blocked: true, next_retry_after: "2000-01-01T00:00:00Z" },
    { ...account, quota_blocked: true, requires_sign_in: true },
    { ...account, quota_blocked: true, tos_appeal_url: "made-up-appeal" },
    { ...account, requires_sign_in: undefined },
  ] }) });
  assert.equal(await fixture.run(), 0);
  assert.equal(fixture.stdout[1],
    "Google account 1  2 succeeded, 0 failed (last 20 ten-minute buckets: 2 succeeded, 0 failed)");
  assert.equal(fixture.stdout[3], "Google account 2  No usage reading");
  assert.deepEqual(fixture.stdout.filter(line => line.startsWith("  Status")), [
    "Active", "Paused by its quota until 2999-01-01T00:00:00.000Z", "Active", "Needs a new sign-in", "Blocked by Google", "State unknown",
  ].map(state => `  Status: ${state}.`));
  assert.deepEqual(fixture.requests, [POOL, CREDENTIALS]);
  assert.doesNotMatch(fixture.stdout.join("\n"), /made-up/u);
});

const capturedUsage = {
  success: 2,
  failed: 0,
  recent_requests: [
    {"time":"16:40-16:50","success":0,"failed":0},
    {"time":"16:50-17:00","success":0,"failed":0},
    {"time":"17:00-17:10","success":0,"failed":0},
    {"time":"17:10-17:20","success":0,"failed":0},
    {"time":"17:20-17:30","success":0,"failed":0},
    {"time":"17:30-17:40","success":0,"failed":0},
    {"time":"17:40-17:50","success":0,"failed":0},
    {"time":"17:50-18:00","success":0,"failed":0},
    {"time":"18:00-18:10","success":0,"failed":0},
    {"time":"18:10-18:20","success":0,"failed":0},
    {"time":"18:20-18:30","success":0,"failed":0},
    {"time":"18:30-18:40","success":0,"failed":0},
    {"time":"18:40-18:50","success":0,"failed":0},
    {"time":"18:50-19:00","success":0,"failed":0},
    {"time":"19:00-19:10","success":0,"failed":0},
    {"time":"19:10-19:20","success":0,"failed":0},
    {"time":"19:20-19:30","success":0,"failed":0},
    {"time":"19:30-19:40","success":0,"failed":0},
    {"time":"19:40-19:50","success":0,"failed":0},
    {"time":"19:50-20:00","success":2,"failed":0},
  ],
};
