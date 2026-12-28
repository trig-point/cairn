import assert from "node:assert/strict";
import test from "node:test";
import { PassThrough } from "node:stream";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { privateTempDirectory } from "../../../test-support/private-directory.mts";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { GEMINI_REFUSED_FAILURE, GEMINI_ROUTE_UNUSABLE_FAILURE, composeSidecar } from "@cairn/sidecar";
import { configSchema, readMachineName } from "@cairn/contract/config";
import { parseRevocationDocument } from "@cairn/contract/fleet-revocation";
import { runMachineRenameCommand } from "../src/machine-rename.ts";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { seedCodexTrust, seedClaudeTrust } from "@cairn/connector";
import { buildHostInstallConfig, resolveHostInstallPaths } from "@cairn/contract/install-config";
import type { AgentFeedStatusMessage, TranscriptPageMessage } from "@cairn/contract";
import type { GeminiUsage } from "@cairn/contract/fleet";
import { isValidAgentName } from "@cairn/contract";
import { SteppedClock } from "./support/setup-clock.mts";
import { SETUP_FINAL_CHECK_TIMEOUT_MS, parseSetupPlaneReport } from "../src/setup-final-types.ts";
import { checkSetupPlane, runSetupPlaneCli } from "../src/setup-plane-check.ts";
import { checkPlaneAgent } from "../src/setup-plane-agent.ts";
import { REMOTE_NODE, startFakePlane } from "./support/setup-plane.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-hang-ceiling.mts";

const recorded = JSON.parse(await readFile(new URL("./fixtures/setup-cloudflare/resources.json", import.meta.url), "utf8")) as {
  dns: { name: string }; testInputs: { uplinkUrl: string };
};
const SOCKET = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
function status(nodeId: string, overrides: Partial<AgentFeedStatusMessage> = {}): AgentFeedStatusMessage {
  return { type: "agent.feed.status", nodeId, status: "feed-available", agentCliPresence: { claude: "present", codex: "present" }, ...overrides };
}
const gemini = (route: NonNullable<NonNullable<AgentFeedStatusMessage["launchRoutes"]>["gemini"]>) => ({ launchRoutes: { gemini: route } });
const GEMINI_GATEWAY = gemini({ route: "configured", label: "Gemini gateway" });
const signal = () => AbortSignal.timeout(BACKUP_TEST_HANG_CEILING_MILLISECONDS);
const success: typeof checkPlaneAgent = input => Promise.resolve({ ...input, name: "test", ok: true, stage: "gone", cleanup: "gone", evidence: [{
  type: "agent.gone", nodeId: input.machine, agentId: "test", paneId: "w1:p1", sessionId: "session", occurrenceId: "occurrence", reason: "pane-closed",
}] });
function geminiReading(accounts: number): GeminiUsage {
  const readAt = "2026-01-01T00:00:00.000Z";
  return { status: "available", keys: { status: "read", rows: [], readAt, stale: false },
    accounts: { status: "read", rows: Array.from({ length: accounts }, () => ({ state: "active" as const, pausedUntil: null, counts: null })), readAt, stale: false } };
}
const readGeminiUsage = () => Promise.resolve(geminiReading(1));
async function hostFixture() {
  const root = await realpath(await privateTempDirectory(join(tmpdir(), "setup-plane-host-")));
  const environment = { HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  const { configPath: path, credentialPath } = resolveHostInstallPaths(environment, REMOTE_NODE);
  const config = buildHostInstallConfig({ nodeId: REMOTE_NODE, browserOrigin: `https://${recorded.dns.name}`, uplinkHostname: new URL(recorded.testInputs.uplinkUrl).hostname,
    tunnelName: "test", reviewResearchHostNodeId: REMOTE_NODE, environment, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "test-connector" });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const secret = randomBytes(32).toString("base64url");
  await mkdir(dirname(credentialPath), { recursive: true, mode: 0o700 });
  await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE, secret }), { mode: 0o600 });
  return { root, environment, path, config, secret };
}

void test("Host CLI refuses a symlinked credential before connecting", { ...SOCKET, skip: process.platform === "win32" }, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const credentialPath = host.config.sidecar.fleet!.machines[0]!.credentialPath;
  const movedPath = credentialPath + ".moved";
  await rename(credentialPath, movedPath);
  await symlink(movedPath, credentialPath);
  const plane = await startFakePlane({ statuses: [], onRequest: message => {
    if (message.type === "fleet.machine.name.set") plane.broadcast({ type: "fleet.machine.name.saved", requestId: message.requestId });
  } });
  try {
    await writeFile(host.path, JSON.stringify({ ...host.config, sidecar: { ...host.config.sidecar,
      port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url"),
    } }), { mode: 0o600 });
    assert.equal(await runMachineRenameCommand(["rename", "--node", REMOTE_NODE, "Workshop"], {
      environment: host.environment, print: () => undefined, warn: () => undefined,
    }), 1);
    assert.deepEqual(plane.handshakeHeaders, []);
  } finally { await plane.close(); }
});

void test("Host CLI refuses an unsafe config before connecting", { ...SOCKET, skip: process.platform === "win32" }, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [], onRequest: message => {
    if (message.type === "fleet.machine.name.set") plane.broadcast({ type: "fleet.machine.name.saved", requestId: message.requestId });
  } });
  context.after(() => plane.close());
  const contents = JSON.stringify({ ...host.config, sidecar: { ...host.config.sidecar,
    port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url"),
  } });
  for (const unsafe of ["symlink", "group writable"] as const) await context.test(unsafe, async () => {
    await rm(host.path, { force: true });
    const movedPath = host.path + ".moved";
    if (unsafe === "symlink") {
      await writeFile(movedPath, contents, { mode: 0o600 });
      await symlink(movedPath, host.path);
    } else {
      await writeFile(host.path, contents, { mode: 0o600 });
      await chmod(host.path, 0o660);
    }
    const exitCode = await runMachineRenameCommand(["rename", "--node", REMOTE_NODE, "Workshop"], {
      environment: host.environment, print: () => undefined, warn: () => undefined,
    });
    assert.deepEqual({ exitCode, handshakes: plane.handshakeHeaders.length }, { exitCode: 1, handshakes: 0 });
  });
});

void test("Host CLI reports an unconfirmed save when the connection drops after the rename request", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [], onRequest: message => {
    if (message.type === "fleet.machine.name.set") plane.closePeers();
  } });
  context.after(() => plane.close());
  await writeFile(host.path, JSON.stringify({ ...host.config, sidecar: { ...host.config.sidecar,
    port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url"),
  } }), { mode: 0o600 });
  const warnings: string[] = [];
  const exitCode = await runMachineRenameCommand(["rename", "--node", REMOTE_NODE, "Workshop"], {
    environment: host.environment, print: () => assert.fail("no save acknowledgement"), warn: line => warnings.push(line),
  });
  assert.ok(plane.received.some(message => message.type === "fleet.machine.name.set"));
  assert.equal(exitCode, 1);
  assert.deepEqual(warnings, ["Rename may have been saved. Check Fleet Settings."]);
});

void test("Host CLI prints the acknowledged name and saves it in the fleet registry", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const statePath = join(host.root, "fleet.json");
  const fleet = host.config.sidecar.fleet!;
  const input = { ...host.config, sidecar: { ...host.config.sidecar, webBuildDirectory: undefined, port: 0, authToken: randomBytes(32).toString("base64url"),
    fleet: { ...fleet, statePath, uplink: { ...fleet.uplink!, port: 0 } },
  } };
  const sidecar = await composeSidecar(configSchema.parse(input));
  try {
    await writeFile(host.path, JSON.stringify({ ...input, sidecar: { ...input.sidecar, port: sidecar.address.port } }), { mode: 0o600 });
    const output: string[] = [];
    const warnings: string[] = [];
    const options = { environment: host.environment, print: (line: string) => output.push(line), warn: (line: string) => warnings.push(line) };
    assert.equal(await runMachineRenameCommand(["rename", "--node", REMOTE_NODE, "Host Mac"], options), 0, warnings.join("\n"));
    assert.deepEqual(output, ["Host Mac"]);
    assert.equal(readMachineName(host.environment), undefined);
    assert.equal(parseRevocationDocument(await readFile(statePath, "utf8")).admitted.find(member => member.nodeId === REMOTE_NODE)?.operatorMachineName, "Host Mac");
  } finally { await sidecar.close(); }
});

void test("fresh fleet snapshots cover every reported machine and installed kind after members join", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  await mkdir(join(host.root, ".cairn", "setup-check"), { recursive: true });
  const statuses = [status("host")];
  const plane = await startFakePlane({ statuses });
  const inputs: string[] = [];
  const runtime = { loadEndpoint: () => Promise.resolve(plane.endpoint), checkAgent: (async (input, environment, ports) => {
    inputs.push(`${input.machine}/${input.kind}/${input.workingDirectory}`);
    const outcome = await (input.kind === "codex" ? seedCodexTrust : seedClaudeTrust)({ kind: input.kind,
      workingDirectory: join(host.root, input.workingDirectory), spawnRoot: host.root, homeDirectory: host.root });
    assert.ok(["seeded", "already-trusted"].includes(outcome), outcome);
    return success(input, environment, ports);
  }) satisfies typeof checkPlaneAgent };
  try {
    assert.equal((await checkSetupPlane(["host"], {}, signal(), runtime)).ok, true);
    statuses.push(status("member", { agentCliPresence: { claude: "missing", codex: "present" } }));
    inputs.length = 0;
    const result = await checkSetupPlane(["host", "member"], {}, signal(), runtime);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(inputs, ["host/claude/.cairn/setup-check", "host/codex/.cairn/setup-check", "member/codex/.cairn/setup-check"]);
    assert.equal(result.results.length, 3);
  } finally { await plane.close(); }
});

void test("a named check starts agents on that machine and on no other", SOCKET, async () => {
  const plane = await startFakePlane({ statuses: [status("host"), status("member", { agentCliPresence: { codex: "present" } }), status("other", { status: "feed-unavailable" })] });
  const checked: string[] = [];
  try {
    const result = await checkSetupPlane(["host"], {}, signal(), { only: "member", loadEndpoint: () => Promise.resolve({ ...plane.endpoint, expectedMachines: ["host", "member", "gone"] }),
      checkAgent: (input, environment, ports) => { checked.push(`${input.machine}/${input.kind}`); return success(input, environment, ports); } });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual([checked, result.machines], [["member/codex"], [{ nodeId: "member", kinds: ["codex"] }]]);
  } finally { await plane.close(); }
});

void test("a named machine that is unreported, offline or without agents fails and starts nothing", SOCKET, async () => {
  for (const [name, member, reason] of [
    ["ghost", status("member"), "The fleet does not report this machine."],
    ["member", status("member", { status: "feed-unavailable" }), "Machine is offline."],
    ["member", status("member", { agentCliPresence: { claude: "missing", codex: "missing" } }), "No installed agent kinds are reported."],
  ] as const) {
    const plane = await startFakePlane({ statuses: [status("host"), member] });
    try {
      const result = await checkSetupPlane(["host"], {}, signal(), { only: name, loadEndpoint: () => Promise.resolve(plane.endpoint), checkAgent: () => assert.fail("must not spawn") });
      assert.deepEqual([result.ok, result.failure], [false, { machine: name, kind: "unknown", stage: "start", reason }]);
    } finally { await plane.close(); }
  }
});

void test("a single reported agent kind passes inventory and checks only that kind", SOCKET, async () => {
  for (const kind of ["codex", "claude"] as const) {
    const plane = await startFakePlane({ statuses: [status("host", { agentCliPresence: { [kind]: "present" } })] });
    const checked: string[] = [];
    try {
      const result = await checkSetupPlane(["host"], {}, signal(), { loadEndpoint: () => Promise.resolve(plane.endpoint),
        checkAgent: (input, environment, ports) => { checked.push(input.kind); return success(input, environment, ports); } });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(result.machines, [{ nodeId: "host", kinds: [kind] }]);
      assert.deepEqual(checked, [kind]);
    } finally { await plane.close(); }
  }
});

void test("missing, offline, empty and unreported inventory fails before any agent starts", SOCKET, async () => {
  for (const [statuses, reason] of [
    [[], "missing"], [[status("host", { status: "feed-unavailable" })], "unavailable"],
    [[status("host", { agentCliPresence: undefined })], "unreported"],
    [[status("host", { agentCliPresence: {} })], "No installed"],
    [[status("host", { agentCliPresence: { claude: "missing", codex: "missing" } })], "No installed"],
  ] as const) {
    const plane = await startFakePlane({ statuses });
    try {
      const result = await checkSetupPlane(["host"], {}, signal(), { loadEndpoint: () => Promise.resolve(plane.endpoint), checkAgent: () => assert.fail("must not spawn") });
      assert.equal(result.ok, false);
      assert.equal(result.failure?.machine, "host");
      assert.equal(result.failure?.stage, "start");
      assert.ok(result.failure?.reason.includes(reason), result.failure?.reason);
    } finally { await plane.close(); }
  }
});

for (const paired of [false, true]) void test(`real helper progress names its agent and releases stdin on success (paired=${paired})`, SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const lines: string[] = [];
  let announced: string | undefined;
  let spawnedName: string | undefined;
  const items: TranscriptPageMessage["items"][number][] = [];
  // The offline second machine fails the run unless the helper passes --only on.
  const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { agentCliPresence: { claude: "missing", codex: "present" } }), status("other", { status: "feed-unavailable" })],
    transcript: { items }, onRequest: message => {
      if (message.type === "agent.spawn") { assert.equal(message.setupCheck, true); announced = lines[0]; spawnedName = message.name; }
      if (message.type === "session.prompt" && message.prompt.startsWith("Reply with exactly ")) {
        items.push({ itemId: "reply", revision: 0, recordedAt: null, kind: "agent",
          text: message.prompt.slice("Reply with exactly ".length, -". Do not use tools.".length), clip: { clipped: false }, abandoned: false });
      }
    } });
  try {
    const token = randomBytes(32).toString("base64url");
    await writeFile(host.path, JSON.stringify({ ...host.config, sidecar: { ...host.config.sidecar,
      port: Number(new URL(plane.endpoint.url).port), authToken: token } }), { mode: 0o600 });
    const input = new PassThrough();
    assert.equal(await runSetupPlaneCli(["--machine", REMOTE_NODE, "--host", REMOTE_NODE, "--only", REMOTE_NODE, ...(paired ? ["--cancel-via-stdin"] : [])], host.environment, line => lines.push(line), { input }), 0);
    assert.equal(input.listenerCount("end"), 0); assert.equal(input.listenerCount("error"), 0);
    if (paired) assert.equal(input.readableFlowing, false);
    const result = JSON.parse(lines.at(-1)!) as { ok: boolean; results: { name: string; evidence: unknown[] }[] };
    assert.ok(announced, "Progress must name the agent before spawn.");
    assert.deepEqual(JSON.parse(announced), { version: 1, progress: { machine: REMOTE_NODE, kind: "codex", name: spawnedName } });
    assert.equal(isValidAgentName(spawnedName!), true, spawnedName);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(JSON.stringify(result).includes(token), false);
    assert.equal(JSON.stringify(result).includes(Buffer.from(token).toString("base64url")), false);
    assert.equal(plane.received.filter(message => message.type === "agent.kill").length, 1);
    assert.equal(result.results[0]?.evidence.length, 6);
    assert.equal(spawnedName, result.results[0]?.name);
    assert.ok(plane.handshakeHeaders.length > 0);
    for (const headers of plane.handshakeHeaders) {
      assert.equal(headers.origin, host.config.sidecar.allowedOrigins[0]);
      assert.match(String(headers["sec-websocket-protocol"]), new RegExp(Buffer.from(token).toString("base64url"), "u"));
      assert.ok(String(headers["sec-websocket-protocol"]).split(",").map(protocol => protocol.trim()).includes(machineSubprotocols(host.secret)[1]!));
      assert.equal(headers["cf-access-client-secret"], undefined);
    }
  } finally { await plane.close(); }
});

for (const mode of ["ceiling", "eof", "error", "no-flag"] as const) void test(`helper cancellation cleans its actual probe (${mode})`, SOCKET, async context => {
  assert.equal(SETUP_FINAL_CHECK_TIMEOUT_MS, 540_000);
  const host = await hostFixture(); context.after(() => rm(host.root, { recursive: true, force: true }));
  let observed!: () => void; const reading = new Promise<void>(resolve => { observed = resolve; });
  let checkpoint!: (type: string) => void; const roundTrip = new Promise<string>(resolve => { checkpoint = resolve; });
  let checking = false;
  const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { agentCliPresence: { claude: "missing", codex: "present" } })],
    onRequest: message => {
      if (checking && ["transcript.read", "agent.kill"].includes(message.type)) checkpoint(message.type);
      if (mode === "eof" && message.type === "agent.kill") {
        process.emit("SIGINT", "SIGINT"); process.emit("SIGTERM", "SIGTERM");
      }
    } });
  const clock = new SteppedClock(); const lines: string[] = [];
  const input = new PassThrough();
  let probeSignal: AbortSignal | undefined;
  const signals = [process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")];
  const pause = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
    probeSignal = signal;
    const finish = () => { signal.removeEventListener("abort", cancel); resolve(); };
    const timer = clock.set(finish, 500);
    const cancel = () => { clock.clear(timer); reject(new Error("Probe cancelled.", { cause: signal.reason })); };
    signal.addEventListener("abort", cancel, { once: true }); if (signal.aborted) cancel();
    observed();
  });
  await writeFile(host.path, JSON.stringify({ ...host.config, sidecar: { ...host.config.sidecar,
    port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url") } }), { mode: 0o600 });
  const pending = runSetupPlaneCli(["--machine", REMOTE_NODE, "--host", REMOTE_NODE, ...(["eof", "error"].includes(mode) ? ["--cancel-via-stdin"] : [])], host.environment, line => lines.push(line), { clock, pause, input });
  try {
    await Promise.race([reading, pending.then(code => assert.fail(`Helper exited ${code} before its probe: ${lines.join("")}`))]);
    assert.equal(clock.callbacks.size, 2);
    checking = true;
    if (mode === "no-flag") input.end();
    clock.advance(539_999);
    assert.equal(await roundTrip, "transcript.read"); assert.equal(plane.received.some(message => message.type === "agent.kill"), false);
    if (mode === "eof") {
      const ended = once(input, "end"); input.resume(); input.end(); await ended;
      assert.equal(probeSignal?.aborted, true, "End of input must abort the probe.");
    } else if (mode === "error") {
      input.emit("error", new Error("Input failed"));
      assert.equal(probeSignal?.aborted, true, "An input error must abort the probe.");
    } else clock.advance(1);
    assert.equal(await pending, 1);
    const result = parseSetupPlaneReport(JSON.parse(lines.at(-1)!), [REMOTE_NODE]);
    assert.equal(result.failure?.machine, REMOTE_NODE); assert.equal(result.failure?.kind, "codex"); assert.equal(result.failure?.stage, "reply");
    assert.equal(result.results[0]?.cleanup, "gone"); assert.equal(clock.callbacks.size, 0);
    assert.equal(plane.received.filter(message => message.type === "agent.kill").length, 1);
    assert.equal(input.listenerCount("end"), 0); assert.equal(input.listenerCount("error"), 0);
    if (["eof", "error"].includes(mode)) assert.equal(input.readableFlowing, false);
    assert.deepEqual([process.listenerCount("SIGINT"), process.listenerCount("SIGTERM")], signals);
  } finally { process.emit("SIGTERM", "SIGTERM"); await pending; await plane.close(); }
});

void test("a configured admitted member missing from the feed cannot be silently skipped", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [status(REMOTE_NODE)] });
  try {
    const fleet = host.config.sidecar.fleet!;
    await writeFile(host.path, JSON.stringify({ ...host.config, sidecar: { ...host.config.sidecar,
      port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url"),
      fleet: { ...fleet, machines: [...fleet.machines, { nodeId: "member", credentialPath: join(host.root, "member.json") }] },
    } }), { mode: 0o600 });
    const result = await checkSetupPlane([REMOTE_NODE], host.environment, signal(), { checkAgent: () => assert.fail("must not spawn") });
    assert.equal(result.ok, false);
    assert.deepEqual(result.failure, { machine: "member", kind: "unknown", stage: "start", reason: "Machine is missing from the fleet snapshot." });
  } finally { await plane.close(); }
});

void test("Gemini is checked when reported and the fleet gateway serves Gemini", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { ...GEMINI_GATEWAY, agentCliPresence: { claude: "present", codex: "present", gemini: "present" } })] });
  const checked: string[] = [];
  try {
    await writeFile(host.path, JSON.stringify({ ...host.config,
      modelRelay: { bindHost: "127.0.0.1", port: 8443, gatewayNodeId: REMOTE_NODE, balancers: ["claude", "codex", "gemini"] },
      sidecar: { ...host.config.sidecar, port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url") },
    }), { mode: 0o600 });
    const result = await checkSetupPlane([REMOTE_NODE], host.environment, signal(), {
      readGeminiUsage,
      checkAgent: (input, environment, ports) => { checked.push(input.kind); return success(input, environment, ports); },
    });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(checked, ["claude", "codex", "gemini"]);
    assert.deepEqual(result.machines, [{ nodeId: REMOTE_NODE, kinds: ["claude", "codex", "gemini"] }]);
    assert.equal(result.notices, undefined);
    assert.deepEqual(parseSetupPlaneReport(result, [REMOTE_NODE]), result);
  } finally { await plane.close(); }
});

void test("Gemini on the machine's own sign-in is checked beside other agents, whatever the gateway serves", SOCKET, async context => {
  for (const modelRelay of [undefined, { bindHost: "127.0.0.1", port: 8443, gatewayNodeId: REMOTE_NODE, balancers: ["claude", "codex", "gemini"] }]) {
    const host = await hostFixture();
    context.after(() => rm(host.root, { recursive: true, force: true }));
    const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { ...gemini({ route: "none" }), agentCliPresence: { claude: "present", codex: "present", gemini: "present" } })] });
    const checked: string[] = [];
    try {
      await writeFile(host.path, JSON.stringify({ ...host.config,
        ...(modelRelay === undefined ? {} : { modelRelay }),
        sidecar: { ...host.config.sidecar, port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url") },
      }), { mode: 0o600 });
      const result = await checkSetupPlane([REMOTE_NODE], host.environment, signal(), {
        readGeminiUsage: () => assert.fail("must not ask the gateway"),
        checkAgent: (input, environment, ports) => { checked.push(input.kind); return success(input, environment, ports); },
      });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.deepEqual(checked, ["claude", "codex", "gemini"]);
      assert.deepEqual(result.machines, [{ nodeId: REMOTE_NODE, kinds: ["claude", "codex", "gemini"] }]);
      assert.equal(result.notices, undefined);
      assert.deepEqual(parseSetupPlaneReport(result, [REMOTE_NODE]), result);
    } finally { await plane.close(); }
  }
});

void test("a Gemini probe failure names the machine, gemini and the failing stage", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { agentCliPresence: { gemini: "present" } })] });
  try {
    await writeFile(host.path, JSON.stringify({ ...host.config,
      modelRelay: { bindHost: "127.0.0.1", port: 8443, gatewayNodeId: REMOTE_NODE, balancers: ["claude", "codex", "gemini"] },
      sidecar: { ...host.config.sidecar, port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url") },
    }), { mode: 0o600 });
    const result = await checkSetupPlane([REMOTE_NODE], host.environment, signal(), {
      readGeminiUsage,
      checkAgent: input => Promise.resolve({ ...input, name: "test", ok: false, stage: "reply", cleanup: "gone",
        reason: `${input.machine} gemini reply: Agent exited before replying.`, evidence: [] }),
    });
    assert.equal(result.ok, false);
    assert.deepEqual(result.failure, { machine: REMOTE_NODE, kind: "gemini", stage: "reply", reason: "Agent exited before replying." });
    assert.deepEqual(parseSetupPlaneReport(result, [REMOTE_NODE]), result);
  } finally { await plane.close(); }
});

void test("a machine with only Gemini passes on its own sign-in when the fleet gateway does not serve Gemini", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { ...gemini({ route: "none" }), agentCliPresence: { claude: "missing", codex: "missing", gemini: "present" } })] });
  try {
    await writeFile(host.path, JSON.stringify({ ...host.config,
      modelRelay: { bindHost: "127.0.0.1", port: 8443, gatewayNodeId: REMOTE_NODE, balancers: ["claude", "codex"] },
      sidecar: { ...host.config.sidecar, port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url") },
    }), { mode: 0o600 });
    const result = await checkSetupPlane([REMOTE_NODE], host.environment, signal(), { checkAgent: success });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.deepEqual(result.machines, [{ nodeId: REMOTE_NODE, kinds: ["gemini"] }]);
    assert.deepEqual(parseSetupPlaneReport(result, [REMOTE_NODE]), result);
  } finally { await plane.close(); }
});

void test("Gemini notice stays in the failure report when a later machine fails inventory", SOCKET, async context => {
  const host = await hostFixture();
  context.after(() => rm(host.root, { recursive: true, force: true }));
  const plane = await startFakePlane({ statuses: [
    status(REMOTE_NODE, { ...GEMINI_GATEWAY, agentCliPresence: { claude: "present", codex: "present", gemini: "present" } }),
    status("member", { status: "feed-unavailable" }),
  ] });
  try {
    await writeFile(host.path, JSON.stringify({ ...host.config,
      modelRelay: { bindHost: "127.0.0.1", port: 8443, gatewayNodeId: REMOTE_NODE, balancers: ["claude", "codex", "gemini"] },
      sidecar: { ...host.config.sidecar, port: Number(new URL(plane.endpoint.url).port), authToken: randomBytes(32).toString("base64url") },
    }), { mode: 0o600 });
    const result = await checkSetupPlane([REMOTE_NODE], host.environment, signal(), { readGeminiUsage: () => Promise.resolve(geminiReading(0)), checkAgent: () => assert.fail("must not spawn") });
    assert.equal(result.ok, false);
    assert.deepEqual(result.notices, ["Gemini skipped: no account or key. On the gateway machine, run: cairn model-gateway login gemini"]);
    assert.deepEqual(result.failure, { machine: "member", kind: "unknown", stage: "start", reason: "Machine feed is unavailable." });
    assert.deepEqual(parseSetupPlaneReport(result, [REMOTE_NODE]), result);
  } finally { await plane.close(); }
});

void test("the check starts a Gemini agent on the gateway only when the gateway is not known to lack an account", SOCKET, async () => {
  const noAccount = "Gemini skipped: no account or key. On the gateway machine, run: cairn model-gateway login gemini";
  const unread = "Gemini account unknown; checking it anyway.";
  const readAt = "2026-01-01T00:00:00.000Z";
  const empty = { status: "read" as const, rows: [], readAt, stale: false };
  const onlyKey: GeminiUsage = { status: "available", accounts: empty,
    keys: { ...empty, rows: [{ fingerprint: "a".repeat(64), state: "active", counts: null }] } };
  const emptyAndStale: GeminiUsage = { status: "available", accounts: { ...empty, stale: true }, keys: { ...empty, stale: true } };
  const halfUnread: GeminiUsage = { status: "available", accounts: empty, keys: { status: "not-read", reason: "unreachable" } };
  const everyAgent = ["host/claude", "host/gemini", "member/claude", "member/gemini"];
  const reading: GeminiUsage = { status: "unavailable", reason: "reading" };
  const both = { claude: "present", gemini: "present" } as const;
  for (const [name, presence, replies, expected] of [
    ["no account", both, [geminiReading(0)], { checked: ["host/claude", "member/claude"], notices: [noAccount], failure: undefined }],
    ["an account, after the host was still reading", both, [reading, geminiReading(1)], { checked: ["host/claude", "host/gemini", "member/claude", "member/gemini"], notices: undefined, failure: undefined }],
    ["unreadable", both, [{ status: "unavailable", reason: "unreachable" } as const], { checked: ["host/claude", "host/gemini", "member/claude", "member/gemini"], notices: [unread], failure: undefined }],
    ["the read throws", both, [], { checked: ["host/claude", "host/gemini", "member/claude", "member/gemini"], notices: [unread], failure: undefined }],
    ["only a key and no account", both, [onlyKey], { checked: everyAgent, notices: undefined, failure: undefined }],
    ["empty and stale", both, [emptyAndStale], { checked: everyAgent, notices: [unread], failure: undefined }],
    ["one half empty, the other unreadable", both, [halfUnread], { checked: everyAgent, notices: [unread], failure: undefined }],
    ["no account and only Gemini", { gemini: "present" }, [geminiReading(0)], { checked: [], notices: undefined,
      failure: "The Gemini gateway has no account or key, and no other agent is installed. On the gateway machine, run: cairn model-gateway login gemini" }],
  ] as const) {
    const plane = await startFakePlane({ statuses: [status("host", { ...GEMINI_GATEWAY, agentCliPresence: presence }), status("member", { ...GEMINI_GATEWAY, agentCliPresence: presence })] });
    const checked: string[] = [];
    const left: GeminiUsage[] = [...replies];
    try {
      const result = await checkSetupPlane(["host"], {}, signal(), { pause: () => Promise.resolve(),
        loadEndpoint: () => Promise.resolve(plane.endpoint),
        readGeminiUsage: () => { const next = left.length > 1 ? left.shift() : left[0]; return next === undefined ? Promise.reject(new Error("no plane")) : Promise.resolve(next); },
        checkAgent: (input, environment, ports) => { checked.push(`${input.machine}/${input.kind}`); return success(input, environment, ports); } });
      assert.deepEqual({ checked, notices: result.notices, failure: result.failure?.reason }, expected, name);
    } finally { await plane.close(); }
  }
});

void test("beside another agent only a Gemini that cannot start yet is one line; alone, or once started, it fails", SOCKET, async () => {
  const signedOut = { code: "spawn-failed" as const, daemonCode: "gemini-signed-out", message: `Gemini is not signed in on ${REMOTE_NODE}; run agy and sign in` };
  const unusable = { code: "validation-failed" as const, daemonCode: GEMINI_ROUTE_UNUSABLE_FAILURE, message: `The gemini launch route on machine ${REMOTE_NODE} is unusable: agy was never opened on this machine.` };
  const refused = { code: "spawn-failed" as const, daemonCode: GEMINI_REFUSED_FAILURE, message: "Model gateway unreachable." };
  const unsupported = { code: "validation-failed" as const, message: "Agent kind gemini is not supported by the connected daemon" };
  const offline = { code: "machine-not-connected" as const, message: "Machine is not connected." };
  const own = gemini({ route: "none" }), broken = gemini({ route: "unusable", reason: "agy-never-opened" });
  const noAnswer = "Agent exited before replying.";
  for (const [name, routes, others, start, expected] of [
    ["signed out beside Claude", own, { claude: "present" }, signedOut, { notices: [signedOut.message], failure: undefined }],
    ["unusable beside Claude", broken, { claude: "present" }, unusable, { notices: [unusable.message], failure: undefined }],
    ["the route turns unusable after the first read", own, { claude: "present" }, unusable, { notices: [unusable.message], failure: undefined }],
    ["another refusal on an unusable route", broken, { claude: "present" }, unsupported, { notices: undefined, failure: unsupported.message }],
    ["signed out alone", own, {}, signedOut, { notices: undefined, failure: signedOut.message }],
    ["unusable alone", broken, {}, unusable, { notices: undefined, failure: unusable.message }],
    ["the gateway refuses beside Claude", GEMINI_GATEWAY, { claude: "present" }, refused, { notices: undefined, failure: refused.message }],
    ["the host cannot start Gemini beside Claude", own, { claude: "present" }, unsupported, { notices: undefined, failure: unsupported.message }],
    ["the machine leaves beside Claude", broken, { claude: "present" }, offline, { notices: undefined, failure: offline.message }],
    ["no answer beside Claude", own, { claude: "present" }, noAnswer, { notices: undefined, failure: noAnswer }],
    ["no answer on an unusable route beside Claude", broken, { claude: "present" }, noAnswer, { notices: undefined, failure: noAnswer }],
  ] as const) {
    const plane = await startFakePlane({ statuses: [status(REMOTE_NODE, { ...routes, agentCliPresence: { ...others, gemini: "present" } }), status("member", { agentCliPresence: { codex: "present" } })],
      ...(typeof start === "string" ? {} : { spawnError: start }) });
    const checked: string[] = [];
    try {
      const result = await checkSetupPlane([REMOTE_NODE], {}, signal(), { loadEndpoint: () => Promise.resolve(plane.endpoint), readGeminiUsage,
        checkAgent: (input, environment, ports) => {
          checked.push(`${input.machine}/${input.kind}`);
          if (input.kind !== "gemini") return success(input, environment, ports);
          return typeof start === "string" ? Promise.resolve({ ...input, name: "test", ok: false, stage: "reply", cleanup: "gone", reason: start, evidence: [] })
            : checkPlaneAgent(input, environment, ports);
        } });
      assert.deepEqual({ notices: result.notices, failure: result.failure?.reason.replace(" No agent was started.", "") }, expected, name);
      assert.equal(result.ok, expected.failure === undefined, name);
      assert.equal(checked.includes("member/codex"), result.ok, name);
      if (result.ok) assert.deepEqual(result.machines[0], { nodeId: REMOTE_NODE, kinds: ["claude"] }, name);
      assert.deepEqual(parseSetupPlaneReport(result, [REMOTE_NODE]), result, name);
    } finally { await plane.close(); }
  }
});
