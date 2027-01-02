import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeInitialCliproxyConfig } from "../src/cliproxy-config.ts";
import { createCliGeminiPool, refreshGeminiModels } from "../src/cliproxy-install.ts";
import { CLIPROXY_OWN_STOP_SECONDS, CLIPROXY_REFRESH_THRESHOLD, CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS, PANEL_OFF, PANEL_ON, PANEL_UNCONFIRMED, resolveInstalledGemini, setPanel, verifyConfig } from "@cairn/host-service/cliproxy-install";
import { MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_STOP_SECONDS } from "@cairn/contract/fleet";
import { createCliproxyGeminiPool } from "@cairn/host-service/cliproxy-gemini-pool";
import { applyGoogleModelNames, GOOGLE_MODEL_NAMES } from "@cairn/host-service/cliproxy-google";
import { CliproxyReadError, type CliproxyManagement } from "@cairn/host-service/cliproxy-management";
import { createCliproxyManagement } from "@cairn/host-service/cliproxy-management";
import type { DockerCommandResult } from "../src/model-gateway-runtime.ts";
import type { runDockerProgram, runDockerProgramWithInput } from "../src/model-gateway-install.ts";
import { createLoggedDockerAdapter } from "../src/setup-command-runner.ts";

import { spawnCairnBin } from "./support/installation-home-guard.mts";

const CONTAINER = "a".repeat(64);
const IMAGE = `sha256:${"b".repeat(64)}`;
const ETAG = `"${"c".repeat(64)}"`;
const NEXT_ETAG = `"${"d".repeat(64)}"`;
const ROTATED_ETAG = `"${"e".repeat(64)}"`;
const REMOVED_ETAG = `"${"f".repeat(64)}"`;
const CLIENT_PATH = "/config/access/api-keys";
const secret = () => randomBytes(32).toString("base64url");
const fingerprint = (key: string) => createHash("sha256").update(key).digest("hex");
const reply = (status: number, body: string, etag?: string) =>
  `HTTP/1.1 ${status}\r\n${etag === undefined ? "" : `eTAG: ${etag}\r\n`}\r\n${body}`;

function values(input: string, field: string): string[] {
  const prefix = `${field} = `;
  return input.split("\n").filter(line => line.startsWith(prefix)).map(line => JSON.parse(line.slice(prefix.length)) as string);
}

function fakeGateway(platform: "darwin" | "win32") {
  const requests: Array<{ program: string; args: readonly string[]; input: string }> = [];
  const inspections: string[][] = [];
  const log: string[] = [];
  const inherited: string[] = [];
  const managementSecret = secret();
  const engine = {
    live: `${CONTAINER}|${IMAGE}|true|bridge`,
    name: "/cliproxyapi",
    startedAt: "2026-12-28T10:00:00.000000001Z",
    replies: [] as Array<{ stdout: string; stderr?: string; exitCode?: number }>,
    /** What the account list answers. It takes no queued reply and is left out of `requests`. */
    accounts: reply(200, '{"files":[]}'),
  };
  const run: typeof runDockerProgram = (program, args, _mode, _signal, record) => {
    const command = args[0] === "--exec" ? args.slice(2) : args;
    let result: DockerCommandResult;
    if (command[0] === "info") {
      result = platform === "win32" && program === "docker" ? { exitCode: 1, stdout: "" } : { exitCode: 0, stdout: "29.5.2" };
    } else {
      inspections.push([...args]);
      const live = command.includes("{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.Name}}|{{.State.StartedAt}}")
        ? `${engine.live}|${engine.name}|${engine.startedAt}`
        : command.includes("{{.Id}}|{{.Image}}|{{.State.Running}}|{{.HostConfig.NetworkMode}}|{{.Name}}")
          ? `${engine.live}|${engine.name}` : engine.live;
      result = { exitCode: 0, stdout: command[0] === "image" ? IMAGE : live };
    }
    record?.(result);
    return Promise.resolve(result);
  };
  const withInput: typeof runDockerProgramWithInput = async (program, args, input, signal, output) => {
    const sent = await input(signal ?? AbortSignal.abort());
    const listing = values(sent, "url")[0]?.endsWith("/v8/management/credentials") === true;
    if (!listing) requests.push({ program, args, input: sent });
    const reading = listing ? { stdout: engine.accounts } as { stdout: string; stderr?: string; exitCode?: number } : engine.replies.shift();
    if (reading === undefined) throw new Error("Fake response missing.");
    if (output === undefined) inherited.push(reading.stdout, reading.stderr ?? "");
    else {
      output(reading.stdout.slice(0, 7), "stdout");
      output(reading.stdout.slice(7), "stdout");
      output(reading.stderr ?? "", "stderr");
    }
    return { exitCode: reading.exitCode ?? 0, stdout: "", ...(reading.stderr === undefined ? {} : { stderr: reading.stderr }) };
  };
  const adapter = createLoggedDockerAdapter({
    platform, architecture: "arm64", environment: { XDG_CONFIG_HOME: join(tmpdir(), "cairn-unit-no-config", randomBytes(16).toString("hex")) },
    signal: new AbortController().signal, commandLog: line => { log.push(line); },
  }, { run, withInput });
  const manage = createCliproxyManagement(adapter, CONTAINER, managementSecret);
  return { adapter, manage, managementSecret, requests, inspections, log, inherited, engine };
}

void test("CLIProxyAPI management uses the verified namespace on native Docker and WSL", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const { manage, managementSecret, requests, inspections, engine } = fakeGateway(platform);
    const clientKey = secret();
    engine.replies.push({ stdout: reply(200, '{"status":"ok"}', NEXT_ETAG) });
    assert.deepEqual(await manage({ method: "PUT", path: CLIENT_PATH, ifMatch: ETAG, body: [clientKey] }),
      { status: 200, etag: NEXT_ETAG, body: '{"status":"ok"}' });
    const request = requests[0]!;
    assert.equal(request.program, platform === "win32" ? "wsl.exe" : "docker");
    if (platform === "win32") assert.deepEqual(request.args.slice(0, 2), ["--exec", "docker"]);
    const args = request.args.slice(platform === "win32" ? 2 : 0);
    assert.equal(args.some(value => value.includes(managementSecret) || value.includes(clientKey)), false);
    assert.deepEqual(args.slice(0, 5), ["run", "--rm", "-i", "--network", `container:${CONTAINER}`]);
    const logging = args.indexOf("--log-driver");
    assert.ok(logging > 0);
    assert.equal(args[logging + 1], "none");
    assert.ok(args.includes("curlimages/curl@sha256:935d9100e9ba842cdb060de42472c7ca90cfe9a7c96e4dacb55e79e560b3ff40"));
    assert.deepEqual(args.slice(-2), ["--config", "-"]);
    assert.equal(args.includes("--publish") || args.includes("--env"), false);
    assert.equal(inspections[0]?.at(-1), "eceasy/cli-proxy-api@sha256:e62a131cd2921c90d8fee43d75a7100ae3256446fe1ab38b54e0591159fe0cff");
    assert.equal(inspections[1]?.at(-1), CONTAINER);
    assert.deepEqual(values(request.input, "url"), ["http://127.0.0.1:8317/v8/management/config/access/api-keys"]);
    assert.ok(values(request.input, "header").includes(`Authorization: Bearer ${managementSecret}`));
    assert.ok(values(request.input, "header").includes(`If-Match: ${ETAG}`));
    assert.equal(values(request.input, "data-binary")[0] === JSON.stringify([clientKey]), true);
  }
});

void test("CLIProxyAPI management refuses a replaced container and host networking", async () => {
  const { adapter, manage, managementSecret, requests, engine } = fakeGateway("darwin");
  for (const response of [
    `beef|${IMAGE}|true|bridge`, `${CONTAINER}|sha256:${"e".repeat(64)}|true|bridge`,
    `${CONTAINER}|${IMAGE}|false|bridge`, `${CONTAINER}|${IMAGE}|true|host`,
  ]) {
    engine.live = response;
    await assert.rejects(manage({ method: "GET", path: CLIENT_PATH }), /container identity could not be verified/u);
  }
  await assert.rejects(createCliproxyManagement(adapter, "cliproxyapi", managementSecret)({ method: "GET", path: CLIENT_PATH }),
    /container identity could not be verified/u);
  assert.equal(requests.length, 0);
});

void test("CLIProxyAPI management refuses a renamed gateway container", async () => {
  const { manage, requests, engine } = fakeGateway("darwin");
  engine.name = "/renamed-cliproxyapi";
  engine.replies.push({ stdout: reply(200, "[]", ETAG) });
  await assert.rejects(manage({ method: "GET", path: CLIENT_PATH }), /container identity could not be verified/u);
  assert.equal(requests.length, 0);
});

void test("CLIProxyAPI management preserves denial status and keeps credentials out of diagnostics", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const { manage, managementSecret, log, inherited, requests, engine } = fakeGateway(platform);
    const clientKey = secret();
    const echoed = JSON.stringify({ managementSecret, clientKey });
    engine.replies.push({ stdout: reply(403, echoed), stderr: echoed },
      { stdout: echoed, stderr: echoed, exitCode: 1 }, { stdout: echoed, stderr: echoed },
      { stdout: reply(200, "[]", echoed) });
    const denial = await manage({ method: "PUT", path: CLIENT_PATH, ifMatch: ETAG, body: [clientKey] });
    assert.equal(denial.status, 403);
    assert.equal(denial.body.length, 0);
    for (const reason of [/helper failed/u, /Invalid CLIProxyAPI management response/u, /Invalid CLIProxyAPI management ETag/u]) {
      await assert.rejects(manage({ method: "GET", path: CLIENT_PATH }), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.equal(error.message.includes(managementSecret) || error.message.includes(clientKey), false);
        return reason.test(error.message);
      });
    }
    const diagnosticText = [...log, ...inherited, ...requests.flatMap(({ args }) => args)].join("\n");
    assert.equal(diagnosticText.includes(managementSecret) || diagnosticText.includes(clientKey), false);
    assert.equal(inherited.length, 0);
    assert.ok(log.length > 0);
  }
});

void test("CLIProxyAPI first-start config contains one unissued client key and the required settings", async () => {
  const managementSecret = secret();
  let placeholder: string | undefined;
  for (const attempt of [1, 2]) {
    let published = "";
    const result = await writeInitialCliproxyConfig(managementSecret, contents => {
      published = contents;
      return Promise.resolve();
    });
    assert.equal(result, undefined);
    const config = JSON.parse(published) as { access: { "api-keys": string[] }; management: Record<string, unknown> } & Record<string, unknown>;
    assert.equal(config.access["api-keys"].length, 1);
    const [key] = config.access["api-keys"];
    assert.ok(key);
    assert.ok(key.startsWith("cairn--placeholder-"));
    assert.equal(Buffer.from(key.slice("cairn--placeholder-".length), "base64url").length >= 32, true);
    assert.equal(key === placeholder || key === managementSecret, false, String(attempt));
    placeholder = key;
    assert.equal(config.management["secret-key"] === managementSecret, true);
    assert.equal(config.management["allow-remote"], false);
    assert.equal(config.management["disable-control-panel"], true);
    assert.equal(Number.isInteger(CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS) && CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS > 0, true);
    assert.equal(CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS < CLIPROXY_OWN_STOP_SECONDS, true);
    assert.equal(MODEL_GATEWAY_STOP_SECONDS.gemini > CLIPROXY_OWN_STOP_SECONDS, true);
    assert.deepEqual(config.server, { host: "", port: 8317, "shutdown-timeout": CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS,
      "kv-store": { "ttl-refresh-threshold": CLIPROXY_REFRESH_THRESHOLD } });
    assert.deepEqual(config["api-keys"], { gemini: [] });
    assert.deepEqual(config.oauth, { "auth-dir": "/data/auth" });
    assert.deepEqual(config.observability, { logs: { "request-log": false, "error-logs-max-files": 1, "logs-max-total-size-mb": 12 }, usage: { "usage-statistics-enabled": true } });
    assert.deepEqual(config["quota-exceeded"], { "switch-project": false, "switch-preview-model": false });
  }
  await assert.rejects(writeInitialCliproxyConfig(managementSecret, contents => Promise.reject(new Error(contents))),
    (error: unknown) => error instanceof Error && error.message === "CLIProxyAPI initial config could not be written.");
});

void test("the managed config is accepted with the page on or off, and with no other mix of the three settings", async () => {
  const managementSecret = secret();
  let published = "";
  await writeInitialCliproxyConfig(managementSecret, contents => { published = contents; return Promise.resolve(); });
  const config = JSON.parse(published) as { management: Record<string, unknown> };
  const accepted: unknown[][] = [];
  for (const remote of [true, false, undefined]) for (const off of [true, false, undefined]) for (const still of [true, false, undefined]) {
    const management = { "secret-key": managementSecret, "allow-remote": remote, "disable-control-panel": off, "disable-auto-update-panel": still };
    await verifyConfig(managementSecret, JSON.stringify({ ...config, management })).then(() => accepted.push([remote, off, still]),
      (error: unknown) => { assert.match(String(error), /differs from the managed settings: management page\./u); });
  }
  const logging = { ...config, observability: { logs: { "request-log": true }, usage: { "usage-statistics-enabled": true } } };
  await assert.rejects(verifyConfig(managementSecret, JSON.stringify(logging)), /managed settings: observability\.logs\.request-log\. No/u);
  const legacy = { ...config, observability: { ...logging.observability, logs: { "request-log": false, "error-logs-max-files": 1 } } };
  assert.deepEqual(await verifyConfig(managementSecret, JSON.stringify(legacy)), []);
  assert.deepEqual(accepted, [[true, false, true], [false, true, false], [false, true, undefined]]);
});

void test("managed config ignores omitted or custom server.shutdown-timeout while still checking host and port", async () => {
  const managementSecret = secret();
  let published = "";
  await writeInitialCliproxyConfig(managementSecret, contents => { published = contents; return Promise.resolve(); });
  const config = JSON.parse(published) as { server: Record<string, unknown> };
  const withoutTimeout = { host: "", port: 8317 };
  assert.deepEqual(await verifyConfig(managementSecret, JSON.stringify({ ...config, server: withoutTimeout })), []);
  assert.deepEqual(await verifyConfig(managementSecret, JSON.stringify({ ...config, server: { ...withoutTimeout, "shutdown-timeout": 45 } })), []);
  await assert.rejects(verifyConfig(managementSecret, JSON.stringify({ ...config, server: { ...withoutTimeout, port: 8318 } })), /managed settings: server port\. No/u);
});

/** A balancer that holds the page settings. `onWrite` runs once a change is in and may lose its reply. */
function fakePanel(held: Record<string, unknown>, onWrite: () => void = () => {}, onRead: (reads: number) => void = () => {}) {
  const panel = { held, writes: 0, reads: 0 };
  const manage: CliproxyManagement = async (request, signal) => {
    await Promise.resolve();
    if (signal?.aborted === true) throw new Error("CLIProxyAPI management helper failed.");
    if (request.method === "PATCH") {
      panel.writes += 1;
      panel.held = { ...panel.held, ...request.body as Record<string, unknown> };
      onWrite();
    } else onRead(panel.reads += 1);
    return { status: 200, etag: ETAG, body: JSON.stringify(panel.held) };
  };
  return { panel, manage };
}

void test("off ends every mix of the three page settings, and on refuses the ones Cairn never writes", async () => {
  for (const remote of [true, false, undefined]) for (const off of [true, false, undefined]) for (const still of [true, false, undefined]) {
    const mix = { "allow-remote": remote, "disable-control-panel": off, "disable-auto-update-panel": still };
    const closing = fakePanel(mix);
    await setPanel(closing.manage, "off");
    assert.deepEqual({ "disable-auto-update-panel": false, ...JSON.parse(JSON.stringify(closing.panel.held)) as object }, PANEL_OFF, JSON.stringify(mix));
    const opening = fakePanel(mix);
    const managed = remote === true && off === false && still === true || remote === false && off === true && still !== true;
    if (managed) await setPanel(opening.manage, "on");
    else await assert.rejects(setPanel(opening.manage, "on"), /managed settings: management page\./u);
    assert.deepEqual(opening.panel.held, managed ? PANEL_ON : mix);
  }
});

void test("a change whose reply is lost to the time limit is read again with a time limit of its own", async () => {
  const run = (onRead?: (reads: number) => void, caller = new AbortController(), cancel = false) => {
    const limits: AbortController[] = [];
    const lost = () => {
      if (cancel) caller.abort(new Error("cancelled"));
      limits.at(-1)?.abort();
      throw new Error("CLIProxyAPI management helper failed.");
    };
    const { panel, manage } = fakePanel(PANEL_OFF, lost, onRead);
    const deadline = () => { limits.push(new AbortController()); return AbortSignal.any([caller.signal, limits.at(-1)!.signal]); };
    return { panel, done: setPanel(manage, "on", caller.signal, undefined, deadline) };
  };
  const confirmed = run();
  await confirmed.done;
  assert.deepEqual([confirmed.panel.held, confirmed.panel.writes, confirmed.panel.reads], [PANEL_ON, 1, 2]);
  const unread = run(reads => { if (reads === 2) throw new Error("CLIProxyAPI management helper failed."); });
  await assert.rejects(unread.done, { message: PANEL_UNCONFIRMED });
  const cancelled = run(undefined, new AbortController(), true);
  await assert.rejects(cancelled.done, { message: "cancelled" });
  assert.deepEqual([cancelled.panel.writes, cancelled.panel.reads], [1, 1]);
});

void test("Gemini pool adds, lists, rotates and removes by fingerprint with every wire model", async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const { manage, requests, engine } = fakeGateway(platform);
    const pool = createCliproxyGeminiPool(manage);
    const first = secret();
    const replacement = secret();
    const retained = secret();
    const saved = (etag: string) => ({ stdout: reply(200, '{"status":"ok"}', etag) });
    engine.replies.push({ stdout: reply(200, "[]", ETAG) }, saved(NEXT_ETAG));
    assert.equal(await pool.change({ action: "add", key: first }), fingerprint(first));
    const content = values(requests.at(-1)!.input, "data-binary")[0]!;
    const [group] = JSON.parse(content) as Array<{ models: unknown[]; keys: Array<Record<string, string>>; priority: number }>;
    assert.deepEqual(group?.models, [
      { name: "gemini-4-neon" }, { name: "gemini-4-neon-low" }, { name: "gemini-4-neon-medium" },
      { name: "gemini-4-neon-high" }, { name: "gemini-4-neon-xhigh" }, { name: "gemini-3.1-flash-lite-preview" },
      { name: "gemini-4-hydrogen" }, { name: "gemini-3.8-flash" }, { name: "gemini-helium" },
      { name: "gemini-helium-minimal" }, { name: "gemini-helium-low" }, { name: "gemini-helium-medium" },
      { name: "gemini-helium-high" }, { name: "gemini-helium-xhigh" },
      { name: "gemini-3.1-flash-lite" },
    ]);
    assert.ok(group);
    assert.equal(group.priority, 0);
    const credential = group.keys[0];
    assert.ok(credential);
    assert.equal(credential["api-key"] === first, true);
    credential.auth_index = "vendor-read-metadata";
    const existing = { stdout: reply(200, JSON.stringify([group]), NEXT_ETAG) };
    engine.replies.push({ stdout: reply(200, JSON.stringify([{ ...group, priority: 1 }]), NEXT_ETAG) });
    await assert.rejects(pool.list(), /entry differs/u);
    engine.replies.push(existing, saved(ROTATED_ETAG));
    assert.equal(await pool.change({ action: "add", key: retained }), fingerprint(retained));
    const withBothKeys = values(requests.at(-1)!.input, "data-binary")[0]!;
    assert.equal(withBothKeys.includes(first) && withBothKeys.includes(retained), true);
    const both = { stdout: reply(200, withBothKeys, ROTATED_ETAG) };
    engine.replies.push(both, both, saved(REMOVED_ETAG));
    assert.deepEqual(await pool.list(), [fingerprint(first), fingerprint(retained)]);
    assert.equal(await pool.change({ action: "rotate", fingerprint: fingerprint(first), key: replacement }), fingerprint(replacement));
    const rotated = values(requests.at(-1)!.input, "data-binary")[0]!;
    assert.equal(rotated.includes(replacement) && rotated.includes(retained) && !rotated.includes(first), true);
    assert.ok(values(requests.at(-1)!.input, "header").includes(`If-Match: ${ROTATED_ETAG}`));
    engine.replies.push({ stdout: reply(200, rotated, REMOVED_ETAG) }, saved(ETAG));
    assert.equal(await pool.change({ action: "remove", fingerprint: fingerprint(replacement) }), fingerprint(replacement));
    const remaining = values(requests.at(-1)!.input, "data-binary")[0]!;
    assert.equal(remaining.includes(retained) && !remaining.includes(replacement), true);
    engine.replies.push({ stdout: reply(200, remaining, ETAG) }, saved(NEXT_ETAG), { stdout: reply(200, "[]", NEXT_ETAG) });
    assert.equal(await pool.change({ action: "remove", fingerprint: fingerprint(retained) }), fingerprint(retained));
    assert.deepEqual(values(requests.at(-1)!.input, "data-binary"), ["[]"]);
    assert.deepEqual(await pool.list(), []);
  }
});

void test("Gemini pool reads an entry with a shorter model list and writes every entry with the current one", async () => {
  const { manage, requests, engine } = fakeGateway("darwin");
  const pool = createCliproxyGeminiPool(manage);
  const [first, second] = [secret(), secret()];
  const earlier = [
    "gemini-4-neon", "gemini-4-neon-low", "gemini-4-neon-medium", "gemini-4-neon-high", "gemini-4-neon-xhigh",
    "gemini-3.1-flash-lite-preview", "gemini-4-hydrogen", "gemini-3.8-flash",
  ].map(name => ({ name }));
  const stored = { stdout: reply(200, JSON.stringify([first, second].map(key => storedEntry(key, earlier))), ETAG) };
  engine.replies.push(stored, stored, { stdout: reply(200, '{"status":"ok"}', NEXT_ETAG) });
  assert.deepEqual(await pool.list(), [fingerprint(first), fingerprint(second)]);
  await pool.change({ action: "add", key: secret() });
  const written = JSON.parse(values(requests.at(-1)!.input, "data-binary")[0]!) as Array<{ models: unknown[] }>;
  const current = [...earlier, ...["gemini-helium", "gemini-helium-minimal", "gemini-helium-low",
    "gemini-helium-medium", "gemini-helium-high", "gemini-helium-xhigh", "gemini-3.1-flash-lite"].map(name => ({ name }))];
  assert.deepEqual(written.map(group => group.models), [current, current, current]);
});

void test("Gemini pool refuses an entry whose models are unknown, repeated, extended or missing", async () => {
  const { manage, requests, engine } = fakeGateway("win32");
  const pool = createCliproxyGeminiPool(manage);
  const known = { name: "gemini-helium" };
  for (const models of [[known, { name: "gemini-unknown" }], [known, known], [{ ...known, alias: "other" }], [], undefined, ["gemini-helium"]]) {
    engine.replies.push({ stdout: reply(200, JSON.stringify([storedEntry(secret(), models)]), ETAG) });
    await assert.rejects(pool.change({ action: "add", key: secret() }), /entry differs/u, JSON.stringify(models));
  }
  assert.equal(requests.every(request => values(request.input, "request")[0] === "GET"), true);
});

function storedEntry(key: string, models: unknown) {
  return { name: `cairn-${fingerprint(key)}`, priority: 0, "proxy-url": "direct", "request-retry": 0, models, keys: [{ "api-key": key }] };
}

void test("Gemini pool refuses unreadable, malformed and drifted reads before writing", async () => {
  const { manage, requests, engine } = fakeGateway("win32");
  const pool = createCliproxyGeminiPool(manage);
  engine.replies.push(
    { stdout: reply(404, "") }, { stdout: reply(200, "[]") }, { stdout: reply(200, "null", ETAG) },
    { stdout: reply(200, "[{}]", ETAG) }, { stdout: reply(200, "not JSON", ETAG) },
  );
  for (const reason of [/HTTP 404/u, /no ETag/u, /Invalid Gemini key pool response/u, /entry differs/u, /Invalid Gemini key pool response/u]) {
    await assert.rejects(pool.change({ action: "add", key: secret() }), reason);
  }
  assert.equal(requests.length, 5);
  assert.equal(requests.every(request => values(request.input, "request")[0] === "GET"), true);
});

void test("Gemini pool returns a stale If-Match conflict without retrying the write", async () => {
  const { manage, requests, engine } = fakeGateway("win32");
  engine.replies.push({ stdout: reply(200, "[]", ETAG) }, { stdout: reply(412, '{"error":"precondition_failed"}', NEXT_ETAG) });
  await assert.rejects(createCliproxyGeminiPool(manage).change({ action: "add", key: secret() }), /pool changed. Retry/u);
  assert.deepEqual(requests.map(request => values(request.input, "request")[0]), ["GET", "PUT"]);
  assert.ok(values(requests[1]!.input, "header").includes(`If-Match: ${ETAG}`));
});

void test("Gemini pool keeps a key that became the last one since the caller looked", async () => {
  const { manage, requests, engine } = fakeGateway("darwin");
  const key = secret();
  const models = [{ name: "gemini-helium" }];
  engine.replies.push({ stdout: reply(200, JSON.stringify([storedEntry(key, models)]), ETAG) });
  await assert.rejects(createCliproxyGeminiPool(manage).change({ action: "remove", fingerprint: fingerprint(key), keepLast: true }), /pool changed. Retry/u);
  assert.deepEqual(requests.map(request => values(request.input, "request")[0]), ["GET"]);
});

void test("Gemini pool requires confirmation of a changed configuration after writing", async () => {
  const { manage, engine } = fakeGateway("darwin");
  const pool = createCliproxyGeminiPool(manage);
  for (const unconfirmed of [reply(200, "", NEXT_ETAG), reply(200, '{"status":"ok"}'), reply(200, '{"status":"ok"}', ETAG)]) {
    engine.replies.push({ stdout: reply(200, "[]", ETAG) }, { stdout: unconfirmed });
    await assert.rejects(pool.change({ action: "add", key: secret() }), /did not confirm/u);
  }
});

void test("CLIProxyAPI refuses credential I/O with Node stream or child process tracing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cliproxy-debug-"));
  const managementUrl = import.meta.resolve("@cairn/host-service/cliproxy-management");
  const installUrl = new URL("../src/cliproxy-install.ts", import.meta.url).href;
  const source = `
    import { randomBytes } from "node:crypto";
    import { createCliproxyManagement } from ${JSON.stringify(managementUrl)};
    import { prepareCliproxyVolume, openInstalledGeminiPool } from ${JSON.stringify(installUrl)};
    const loadedDebug = process.env.NODE_DEBUG;
    delete process.env.NODE_DEBUG;
    let calls = 0;
    const adapter = {
      run: async () => { calls++; return { exitCode: 1, stdout: "" }; },
      runWithInput: async () => { calls++; return { exitCode: 1, stdout: "" }; },
    };
    const canary = randomBytes(32).toString("base64url");
    const refusal = "Disable NODE_DEBUG for CLIProxyAPI management.";
    const probes = [() => createCliproxyManagement(adapter, "a".repeat(64), canary, undefined,
      { NODE_DEBUG: process.env.INJECTED_NODE_DEBUG })({ method: "GET", path: "/config/access/api-keys" })];
    if (loadedDebug) probes.push(
      () => prepareCliproxyVolume(adapter, { name: "unused", volume: "unused" }, false),
      () => openInstalledGeminiPool(adapter, undefined),
    );
    let refused = 0;
    for (const probe of probes) {
      try { await probe(); } catch (error) { if (error?.message === refusal) refused++; }
    }
    process.stdout.write(JSON.stringify({ calls, refused, expected: probes.length }));
  `;
  try {
    for (const [debug, injected] of [["stream", ""], ["CHILD_PROCESS", ""], ["http", ""], ["https", ""], ["tls", ""], ["net", ""], ["*", ""], ["", "http"], ["", "Str*"]]) {
      const result = spawnCairnBin(process.execPath, ["--input-type=module", "--eval", source], {
        encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, HOME: directory, XDG_CONFIG_HOME: directory, XDG_STATE_HOME: directory,
          NODE_DEBUG: debug, INJECTED_NODE_DEBUG: injected },
      });
      assert.equal(result.status, 0, "Credential I/O probe did not finish");
      assert.equal(result.stdout, JSON.stringify({ calls: 0, refused: debug ? 3 : 1, expected: debug ? 3 : 1 }));
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("Gemini pool refuses a key of another provider on add and rotate, before any request", async () => {
  const { manage, requests } = fakeGateway("darwin");
  const pool = createCliproxyGeminiPool(manage);
  const key = ["sk", "ant", "made", "up", "0123456789"].join("-");
  await assert.rejects(pool.change({ action: "add", key }), /This is not a Google key/u);
  await assert.rejects(pool.change({ action: "rotate", fingerprint: fingerprint("made-up-google-value-0123"), key }), /This is not a Google key/u);
  assert.equal(requests.length, 0);
});

void test("Gemini pool takes no key while a Google account is there, or while the account list cannot be read", async () => {
  const { manage, requests, engine } = fakeGateway("darwin");
  const pool = createCliproxyGeminiPool(manage);
  const [held, next] = [secret(), secret()];
  const stored = reply(200, JSON.stringify([storedEntry(held, [{ name: "gemini-helium" }])]), ETAG);
  engine.accounts = reply(200, JSON.stringify({ files: [{ provider: "antigravity", name: "made-up.json", disabled: true, tos_appeal_url: "made-up" }] }));
  // A refused change reads no pool, so nothing is queued for it.
  await assert.rejects(pool.change({ action: "add", key: next }), /Remove the Google account first/u);
  await assert.rejects(pool.change({ action: "rotate", fingerprint: fingerprint(held), key: next }), /Remove the Google account first/u);
  engine.accounts = reply(500, "");
  await assert.rejects(pool.change({ action: "add", key: next }), /account list read/u);
  assert.equal(requests.some(request => values(request.input, "request")[0] === "PUT"), false);
  engine.accounts = reply(200, JSON.stringify({ files: [{ provider: "antigravity", name: "made-up.json" }] }));
  engine.replies.push({ stdout: stored }, { stdout: reply(200, '{"status":"ok"}', NEXT_ETAG) });
  assert.equal(await pool.change({ action: "remove", fingerprint: fingerprint(held) }), fingerprint(held));
});

void test("the Google model names are written only when something differs, and every other entry is kept", async () => {
  const other = { name: "made-up-upstream", alias: "made-up-alias" };
  const right = GOOGLE_MODEL_NAMES.map(([alias, name]) => ({ name, alias, fork: true }));
  const section = (entries: unknown[], credits: boolean) => ({ "auth-dir": "/data/auth",
    "model-alias": { antigravity: entries, codex: [other] }, providers: { antigravity: { "antigravity-credits": credits } } });
  const balancer = (first: unknown, faults: Array<"conflict" | "lost" | "dropped"> = []) => {
    let held = first;
    let version = 1;
    const writes: unknown[] = [];
    const etag = () => `"${String(version).padStart(64, "0")}"`;
    const manage: CliproxyManagement = (request) => {
      if (request.method === "GET") return Promise.resolve({ status: 200, etag: etag(), body: JSON.stringify(held) });
      assert.ok(request.method === "PUT" && request.ifMatch === etag());
      writes.push(request.body);
      const fault = faults.shift();
      if (fault === "conflict") { version += 1; return Promise.resolve({ status: 412, body: "" }); }
      if (fault !== "dropped") { held = request.body; version += 1; }
      return fault === undefined ? Promise.resolve({ status: 200, etag: etag(), body: '{"status":"ok"}' }) : Promise.reject(new Error("lost"));
    };
    return { manage, writes, held: () => held };
  };
  const live = balancer(section([...right, other], false));
  await applyGoogleModelNames(live.manage);
  assert.equal(live.writes.length, 0);
  for (const [first, faults, writes] of [
    [section([other, { name: "stale", alias: "gemini-helium" }], true), [], 1],
    [section([other, ...right], true), ["conflict"], 2],
    [section([other], false), ["lost"], 1],
    [section([other], false), ["dropped"], 2],
  ] as const) {
    const gateway = balancer(first, [...faults]);
    await applyGoogleModelNames(gateway.manage);
    assert.equal(gateway.writes.length, writes, faults.join());
    assert.deepEqual(gateway.held(), section([other, ...right], false), faults.join());
  }
  await assert.rejects(applyGoogleModelNames(balancer(section([], false), ["dropped", "dropped", "dropped"]).manage), /did not confirm/u);
});

function logLimitGateway(initial: unknown, firstWrite?: "conflict" | "lost" | "repeated-conflict") {
  let limit = initial;
  let etag = ETAG;
  const calls: unknown[] = [];
  const logsPath = "/config/observability/logs";
  const manage: CliproxyManagement = request => {
    const path: string = request.path;
    if (path === "/config/api-keys/gemini") return Promise.resolve({ status: 200, etag, body: "[]" });
    if (path === "/config/oauth") return Promise.resolve({ status: 200, etag, body: JSON.stringify({
      "model-alias": { antigravity: GOOGLE_MODEL_NAMES.map(([alias, name]) => ({ alias, name, fork: true })) },
      providers: { antigravity: { "antigravity-credits": false } },
    }) });
    if (path === "/config/server") return Promise.resolve({ status: 200, etag, body: JSON.stringify({ host: "", port: 8317, "shutdown-timeout": CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS, "kv-store": { "ttl-refresh-threshold": CLIPROXY_REFRESH_THRESHOLD } }) });
    calls.push(request);
    if (request.method === "GET" && path === logsPath) {
      return Promise.resolve({ status: 200, etag, body: JSON.stringify({ "logs-max-total-size-mb": limit, "error-logs-max-files": 3 }) });
    }
    assert.ok(request.method === "PUT" && path === `${logsPath}/logs-max-total-size-mb`);
    assert.equal(request.ifMatch, etag);
    const fault = firstWrite;
    if (fault !== "repeated-conflict") firstWrite = undefined;
    etag = NEXT_ETAG;
    if (fault === "conflict" || fault === "repeated-conflict") return Promise.resolve({ status: 412, body: "" });
    limit = request.body;
    if (fault === "lost") return Promise.reject(new Error("Lost write reply."));
    return Promise.resolve({ status: 200, etag, body: "{}" });
  };
  const read = { method: "GET", path: logsPath };
  const write = (ifMatch: string) => ({ method: "PUT", path: `${logsPath}/logs-max-total-size-mb`, ifMatch, body: 12 });
  return { refresh: () => refreshGeminiModels(createCliGeminiPool(manage)), calls, read, write };
}

for (const [state, limit] of [["missing", undefined], ["zero", 0]] as const) {
  void test(`Gemini setup sets a ${state} log limit once`, async () => {
    const { refresh, calls, read, write } = logLimitGateway(limit);
    await refresh();
    await refresh();
    assert.deepEqual(calls, [read, write(ETAG), read, read]);
  });
}

void test("Gemini setup preserves a custom log limit", async () => {
  for (const limit of [8, 20]) {
    const { refresh, calls, read } = logLimitGateway(limit);
    await refresh();
    assert.deepEqual(calls, [read], `${limit} MB`);
  }
});

void test("Gemini setup reads a new ETag after a log limit conflict", async () => {
  const { refresh, calls, read, write } = logLimitGateway(0, "conflict");
  await refresh();
  assert.deepEqual(calls, [read, write(ETAG), read, write(NEXT_ETAG), read]);
});

void test("Gemini setup confirms a log limit after a lost write reply", async () => {
  const { refresh, calls, read, write } = logLimitGateway(0, "lost");
  await refresh();
  assert.deepEqual(calls, [read, write(ETAG), read]);
});

void test("Gemini setup stops after two unconfirmed log limit writes", async () => {
  const { refresh, calls, read, write } = logLimitGateway(0, "repeated-conflict");
  await assert.rejects(refresh(), { message: "CLIProxyAPI did not confirm the log limit." });
  assert.deepEqual(calls, [read, write(ETAG), read, write(NEXT_ETAG), read]);
});

void test("Gemini setup refuses a malformed log limit without writing", async () => {
  const { refresh, calls, read } = logLimitGateway("0");
  await assert.rejects(refresh(), { message: "Invalid CLIProxyAPI log settings response." });
  assert.deepEqual(calls, [read]);
});

function shutdownTimeoutGateway(initial: unknown, firstWrite?: "conflict" | "lost" | "repeated-conflict", logStatus = 200) {
  let timeout = initial;
  let etag = ETAG;
  const calls: unknown[] = [];
  const serverPath = "/config/server";
  const manage: CliproxyManagement = request => {
    const path: string = request.path;
    if (path === "/config/api-keys/gemini") return Promise.resolve({ status: 200, etag, body: "[]" });
    if (path === "/config/oauth") return Promise.resolve({ status: 200, etag, body: JSON.stringify({
      "model-alias": { antigravity: GOOGLE_MODEL_NAMES.map(([alias, name]) => ({ alias, name, fork: true })) },
      providers: { antigravity: { "antigravity-credits": false } },
    }) });
    if (path === "/config/observability/logs") {
      return Promise.resolve({ status: logStatus, etag, body: logStatus === 200 ? JSON.stringify({ "logs-max-total-size-mb": 12 }) : "" });
    }
    calls.push(request);
    if (request.method === "GET" && path === serverPath) {
      return Promise.resolve({ status: 200, etag, body: JSON.stringify({ host: "", port: 8317, ...(timeout === undefined ? {} : { "shutdown-timeout": timeout }), "kv-store": { "ttl-refresh-threshold": CLIPROXY_REFRESH_THRESHOLD } }) });
    }
    assert.ok(request.method === "PUT" && path === `${serverPath}/shutdown-timeout`);
    assert.equal(request.ifMatch, etag);
    const fault = firstWrite;
    if (fault !== "repeated-conflict") firstWrite = undefined;
    etag = NEXT_ETAG;
    if (fault === "conflict" || fault === "repeated-conflict") return Promise.resolve({ status: 412, body: "" });
    timeout = request.body;
    if (fault === "lost") return Promise.reject(new Error("Lost write reply."));
    return Promise.resolve({ status: 200, etag, body: "{}" });
  };
  const read = { method: "GET", path: serverPath };
  const write = (ifMatch: string) => ({ method: "PUT", path: `${serverPath}/shutdown-timeout`, ifMatch, body: CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS });
  return {
    refresh: (onSettingFailure?: (label: string) => void) => refreshGeminiModels(createCliGeminiPool(manage), undefined, onSettingFailure),
    calls, read, write,
  };
}

for (const [state, timeout] of [["missing", undefined], ["zero", 0], ["negative", -5]] as const) {
  void test(`Gemini setup sets a ${state} shutdown timeout once`, async () => {
    const { refresh, calls, read, write } = shutdownTimeoutGateway(timeout);
    await refresh();
    await refresh();
    assert.deepEqual(calls, [read, write(ETAG), read, read, read, read]);
  });
}

void test("Gemini setup preserves a custom shutdown timeout", async () => {
  for (const timeout of [10, 45]) {
    const { refresh, calls, read } = shutdownTimeoutGateway(timeout);
    await refresh();
    assert.deepEqual(calls, [read, read], `${timeout} s`);
  }
});

void test("Gemini setup reads a new ETag after a shutdown timeout conflict", async () => {
  const { refresh, calls, read, write } = shutdownTimeoutGateway(0, "conflict");
  await refresh();
  assert.deepEqual(calls, [read, write(ETAG), read, write(NEXT_ETAG), read, read]);
});

void test("Gemini setup confirms a shutdown timeout after a lost write reply", async () => {
  const { refresh, calls, read, write } = shutdownTimeoutGateway(0, "lost");
  await refresh();
  assert.deepEqual(calls, [read, write(ETAG), read, read]);
});

void test("Gemini setup stops after two unconfirmed shutdown timeout writes", async () => {
  const { refresh, calls, read, write } = shutdownTimeoutGateway(0, "repeated-conflict");
  await assert.rejects(refresh(), { message: "CLIProxyAPI did not confirm the shutdown timeout." });
  assert.deepEqual(calls, [read, write(ETAG), read, write(NEXT_ETAG), read]);
});

void test("Gemini setup refuses a malformed shutdown timeout without writing", async () => {
  const { refresh, calls, read } = shutdownTimeoutGateway("25s");
  await assert.rejects(refresh(), { message: "Invalid CLIProxyAPI server settings response." });
  assert.deepEqual(calls, [read]);
});

void test("Gemini setup still sets shutdown timeout when log limit fails with a callback", async () => {
  const { refresh, calls, read, write } = shutdownTimeoutGateway(0, undefined, 500);
  const failed: string[] = [];
  await refresh(label => { failed.push(label); });
  assert.deepEqual(failed, ["log limit"]);
  assert.deepEqual(calls, [read, write(ETAG), read, read]);
});

function serverSettingsGateway(server: Record<string, unknown>) {
  const held = { ...server };
  const etags = [ETAG, NEXT_ETAG, ROTATED_ETAG];
  let version = 0;
  const etag = () => etags[version]!;
  const calls: unknown[] = [];
  const serverPath = "/config/server";
  const thresholdPath = `${serverPath}/kv-store/ttl-refresh-threshold`;
  const manage: CliproxyManagement = request => {
    const path: string = request.path;
    if (path === "/config/api-keys/gemini") return Promise.resolve({ status: 200, etag: etag(), body: "[]" });
    if (path === "/config/oauth") return Promise.resolve({ status: 200, etag: etag(), body: JSON.stringify({
      "model-alias": { antigravity: GOOGLE_MODEL_NAMES.map(([alias, name]) => ({ alias, name, fork: true })) },
      providers: { antigravity: { "antigravity-credits": false } },
    }) });
    if (path === "/config/observability/logs") {
      return Promise.resolve({ status: 200, etag: etag(), body: JSON.stringify({ "logs-max-total-size-mb": 12 }) });
    }
    calls.push(request);
    if (request.method === "GET" && path === serverPath) {
      return Promise.resolve({ status: 200, etag: etag(), body: JSON.stringify(held) });
    }
    assert.ok(request.method === "PUT" && (path === `${serverPath}/shutdown-timeout` || path === thresholdPath));
    assert.equal(request.ifMatch, etag());
    version += 1;
    if (path === `${serverPath}/shutdown-timeout`) held["shutdown-timeout"] = request.body;
    else held["kv-store"] = { "ttl-refresh-threshold": request.body };
    return Promise.resolve({ status: 200, etag: etag(), body: "{}" });
  };
  const read = { method: "GET", path: serverPath };
  const writeThreshold = (ifMatch: string) => ({ method: "PUT", path: thresholdPath, ifMatch, body: CLIPROXY_REFRESH_THRESHOLD });
  const writeShutdown = (ifMatch: string) => ({ method: "PUT", path: `${serverPath}/shutdown-timeout`, ifMatch, body: CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS });
  return { refresh: () => refreshGeminiModels(createCliGeminiPool(manage)), calls, read, writeThreshold, writeShutdown, held };
}

for (const [title, kvStore] of [
  ["Gemini setup sets the refresh threshold once when kv-store is missing", undefined],
  ["Gemini setup sets the refresh threshold once when the threshold is missing", {}],
  ["Gemini setup sets the refresh threshold once when it is zero", { "ttl-refresh-threshold": 0 }],
  ["Gemini setup sets the refresh threshold once when it is negative", { "ttl-refresh-threshold": -0.5 }],
] as const) {
  void test(title, async () => {
    const { refresh, calls, read, writeThreshold } = serverSettingsGateway({ host: "", port: 8317,
      "shutdown-timeout": CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS, ...(kvStore === undefined ? {} : { "kv-store": kvStore }) });
    await refresh();
    await refresh();
    assert.deepEqual(calls, [read, read, writeThreshold(ETAG), read, read, read]);
  });
}

void test("Gemini setup preserves a custom refresh threshold", async () => {
  for (const threshold of [0.5, 0.9, 2]) {
    const { refresh, calls, read } = serverSettingsGateway({ host: "", port: 8317,
      "shutdown-timeout": CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS, "kv-store": { "ttl-refresh-threshold": threshold } });
    await refresh();
    assert.deepEqual(calls, [read, read], `${threshold}`);
  }
});

void test("Gemini setup refuses a malformed refresh threshold without writing", async () => {
  for (const kvStore of ["half", null, [0.5], { "ttl-refresh-threshold": "0.5" }] as const) {
    const { refresh, calls, read } = serverSettingsGateway({ host: "", port: 8317,
      "shutdown-timeout": CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS, "kv-store": kvStore });
    await assert.rejects(refresh(), { message: "Invalid CLIProxyAPI server settings response." });
    assert.deepEqual(calls, [read, read], JSON.stringify(kvStore));
  }
});

void test("Gemini setup sets both missing server settings on one gateway", async () => {
  const { refresh, calls, read, writeShutdown, writeThreshold, held } = serverSettingsGateway({ host: "", port: 8317 });
  await refresh();
  await refresh();
  assert.deepEqual(calls, [read, writeShutdown(ETAG), read, read, writeThreshold(NEXT_ETAG), read, read, read]);
  assert.deepEqual(held, { host: "", port: 8317, "shutdown-timeout": CLIPROXY_SHUTDOWN_TIMEOUT_SECONDS,
    "kv-store": { "ttl-refresh-threshold": CLIPROXY_REFRESH_THRESHOLD } });
});

void test("a Google model name keeps the fields a person set on it", async () => {
  const held = { "model-alias": { antigravity: [
    { name: "stale", alias: "gemini-helium", "display-name": "made-up name", "force-mapping": true },
    { name: "staler", alias: "gemini-helium", "display-name": "second" },
  ] } };
  let written: unknown;
  await applyGoogleModelNames((request) => {
    if (request.method === "PUT") written = request.body;
    return Promise.resolve({ status: 200, etag: ETAG, body: JSON.stringify(written ?? held) });
  });
  const entries = (written as { "model-alias": { antigravity: { alias: string }[] } })["model-alias"].antigravity;
  assert.deepEqual(entries.filter((entry) => entry.alias === "gemini-helium"),
    [{ name: "gemini-helium-high", alias: "gemini-helium", "display-name": "made-up name", "force-mapping": true, fork: true }]);
});

void test("a Google model name write is read again after an unreadable reply, and a status is named", async () => {
  let held: unknown = {};
  let writes = 0;
  await applyGoogleModelNames((request) => {
    if (request.method === "GET") return Promise.resolve({ status: 200, etag: ETAG, body: JSON.stringify(held) });
    assert.ok(request.method === "PUT");
    held = request.body;
    writes += 1;
    return Promise.reject(new CliproxyReadError("Invalid CLIProxyAPI management ETag.", "malformed-response"));
  });
  assert.equal(writes, 1);
  for (const status of [404, 500]) {
    await assert.rejects(applyGoogleModelNames(() => Promise.resolve({ status, body: "" })),
      { message: `CLIProxyAPI refused the OAuth config read (HTTP ${status}).` });
  }
});

void test("the question to Google goes through the balancer with everything but the account's index and project fixed", async () => {
  const gateway = fakeGateway("darwin");
  gateway.engine.replies.push({ stdout: reply(200, "{}") });
  const manage = createCliproxyManagement(gateway.adapter, CONTAINER, gateway.managementSecret);
  const question = { method: "POST", path: "/requests/api-call", target: "google-quota", authIndex: "made-up-index", project: "made-up-project",
    startedAt: gateway.engine.startedAt } as const;
  await manage(question);
  const sent = gateway.requests[0]!.input;
  assert.equal(values(sent, "url")[0]!.endsWith("/v8/management/requests/api-call"), true);
  assert.deepEqual(JSON.parse(values(sent, "data-binary")[0]!), {
    authIndex: "made-up-index", method: "POST", url: "https://daily-cloudcode-pa.googleapis.com/v1internal:retrieveUserQuotaSummary",
    header: { Authorization: "Bearer $TOKEN$", "Content-Type": "application/json", "User-Agent": "antigravity/hub/2.23.0 darwin/arm64" },
    data: '{"project":"made-up-project"}',
  });
  for (const unfit of [{ authIndex: "$TOKEN$" }, { project: "made\nup" }, { project: "" }]) {
    await assert.rejects(manage({ ...question, ...unfit }));
  }
  assert.equal(gateway.requests.length, 1);
});

void test("the question to Google sends nothing when the container's start time changed since opening", async () => {
  const gateway = fakeGateway("darwin");
  const manage = createCliproxyManagement(gateway.adapter, CONTAINER, gateway.managementSecret);
  const openedAt = gateway.engine.startedAt;
  gateway.engine.startedAt = "2026-12-28T13:00:00Z";
  for (const startedAt of [openedAt, "yesterday"]) {
    await assert.rejects(manage({ method: "POST", path: "/requests/api-call", target: "google-quota",
      authIndex: "made-up-index", project: "made-up-project", startedAt }),
      (error: unknown) => error instanceof CliproxyReadError && error.reason === "container-identity-mismatch");
  }
  assert.equal(gateway.requests.length, 0);
  gateway.engine.replies.push({ stdout: reply(200, "[]", ETAG) });
  assert.equal((await manage({ method: "GET", path: CLIENT_PATH })).status, 200);
});

void test("an install is taken only with Docker's own form of the container's start time", async () => {
  const record = { resources: [{ kind: "container" as const, name: "cliproxyapi", image: MODEL_GATEWAY_IMAGES.gemini.repoDigest,
    volume: "cliproxyapi-data", containerId: CONTAINER, created: true }] };
  const found = async (state: string) => (await resolveInstalledGemini(record, { run: () => Promise.resolve({ exitCode: 0,
    stdout: `${CONTAINER}|/cliproxyapi|1|["ALL"]|["no-new-privileges"]|volume:cliproxyapi-data:/data:true|${state}` }) },
    new AbortController().signal))?.startedAt;
  assert.equal(await found("true|2026-12-28T10:00:00.123456789Z"), "2026-12-28T10:00:00.123456789Z");
  for (const state of ["true", "true|", "true|yesterday", "true|2026-12-28T10:00:00Z|more", "yes|2026-12-28T10:00:00Z"]) {
    assert.equal(await found(state), undefined, state);
  }
});
