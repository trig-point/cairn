#!/usr/bin/env node
import { createModelGatewayDockerAdapter } from "../src/model-gateway-install.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, lstat, readdir, readFile, readlink, rename, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve, relative, isAbsolute, sep } from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import { PROTOCOL_VERSION_MIN, PROTOCOL_VERSION_MAX, SIDECAR_AUTH_SUBPROTOCOL, SIDECAR_TOKEN_SUBPROTOCOL_PREFIX, SIDECAR_WEBSOCKET_PATH, SPAWN_ACTION_CAPABILITIES, CONNECTOR_UPLINK_PATH, parseServerMessage } from "@cairn/contract";
import { decodeSocketText } from "@cairn/contract/fleet";
import { nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { loadConfig, configSchema, BACKUP_GITHUB_SSH_HOST, resolveFleetStatePath, readSidecarRuntimeDigest } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createLaunchdServiceManager, serviceName, type ServiceManager, type ServiceSpec } from "@cairn/host-service";
import { readRegistrySnapshot, machineSecretHash } from "@cairn/sidecar/registry-install";
import { runInstall } from "../src/install.ts";
import { memberAdmitLine } from "../src/install-member.ts";
import { runAdmit } from "../src/admit.ts";
import { parseAdmitArguments } from "../src/admit-arguments.ts";
import { applyRegistryReload } from "../src/admission-reload-client.ts";
import { inspectOwnedSidecar, equalDefinitions } from "../src/admission-service.ts";
import { readInstallRecord, digest, planService } from "../src/host-install-record.ts";
import { admissionClock, probeAdmission, preflightAdmission } from "../src/admission-probe.ts";
import type { AdmissionAttempt } from "../src/admission-record.ts";
import type { AdmitRequest } from "../src/admit-arguments.ts";
import type { InstallContext, HostInstallRequest, InstallOutcome } from "../src/install-types.ts";
import { assertNoListeners, runSmokeTool, SMOKE_HANG_CEILING_MILLISECONDS } from "./install-host-helpers.mts";
const hangCeiling = SMOKE_HANG_CEILING_MILLISECONDS;
const [reportArgument, scratchArgument, ...timerLabels] = process.argv.slice(2);
if (reportArgument === undefined || scratchArgument === undefined || timerLabels.length === 0) throw new Error("usage: member-admit.mts <report directory> <scratch parent> <verified timer labels...>");
if (process.platform !== "darwin" || process.version !== "v22.23.4") throw new Error("smoke requires macOS and pinned Node 22.23.4");
const report = resolve(reportArgument);
await mkdir(report, { recursive: true });
const logPath = join(report, "cai-2056-smoke.txt");
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const root = await mkdtemp(join(resolve(scratchArgument), "c2056-"));
const runId = randomUUID().slice(0, 8);
const hostPrefix = `cairn-smoke-2056-host.${runId}.`;
const memberPrefix = `cairn-smoke-2056-member.${runId}.`;
const stoppedJobs = new Map<string, ServiceSpec>();
const userId = process.getuid?.();
if (userId === undefined) throw new Error("smoke current user identity unconfirmed");
const uid = String(userId);
let phase = "precheck";
async function begin(name: string): Promise<void> { phase = name; await log(`PHASE begin=${name}`); }
async function log(line: string): Promise<void> { await appendFile(logPath, `${line}\n`); process.stdout.write(`${line}\n`); }
function safeTarget(name: string): void { assert.ok(name.startsWith(hostPrefix) || name.startsWith(memberPrefix), "smoke target outside owned prefixes"); }
async function inventory(): Promise<string> {
  const result = await runSmokeTool("/bin/launchctl", ["list"]);
  assert.equal(result.exitCode, 0);
  return result.stdout.split("\n").filter((line) => /cairn|herdr/iu.test(line)).sort().join("\n");
}
function inventoryRows(text: string): Map<string, { loaded: true; pid: string }> {
  const rows = new Map<string, { loaded: true; pid: string }>();
  for (const line of text.split("\n").filter((value) => value.trim() !== "")) {
    const fields = line.trim().split(/\s+/u);
    assert.ok(fields.length === 3 && fields[2] !== undefined && fields[0] !== undefined && (fields[0] === "-" || /^\d+$/u.test(fields[0])));
    assert.ok(!rows.has(fields[2]), "duplicate launchctl label");
    rows.set(fields[2], { loaded: true, pid: fields[0] });
  }
  return rows;
}
function inventoriesAgree(original: string, current: string): boolean {
  const previous = inventoryRows(original);
  const latest = inventoryRows(current);
  if (previous.size !== latest.size) return false;
  for (const [label, state] of previous) {
    const next = latest.get(label);
    if (next === undefined || next.loaded !== state.loaded) return false;
    if (!timerLabels.includes(label) && next.pid !== state.pid) return false;
  }
  return true;
}
function verifyInventoryComparison(): void {
  assert.ok(timerLabels.length > 0 && new Set(timerLabels).size === timerLabels.length);
  assert.ok(!timerLabels.some((label) => label.endsWith(".cairn-machine-capture") || label.endsWith(".cairn-crew-relaunch")));
  const timer = timerLabels[0]!;
  const original = `-\t0\t${timer}\n1\t0\tsmoke-always-control`;
  assert.ok(inventoriesAgree(original, `2\t0\t${timer}\n1\t0\tsmoke-always-control`));
  assert.ok(!inventoriesAgree(original, `-\t0\t${timer}\n2\t0\tsmoke-always-control`));
  assert.ok(!inventoriesAgree(original, `-\t0\t${timer}`));
  assert.ok(!inventoriesAgree(original, `${original}\n-\t0\tsmoke-added-control`));
  assert.ok(!inventoriesAgree(`-\t0\t${timer}\n-\t0\tsmoke-one-shot-control`, `-\t0\t${timer}\n2\t0\tsmoke-one-shot-control`));
}
async function initialInventory(): Promise<string> {
  verifyInventoryComparison();
  return await waitFor(async () => {
    const current = await inventory();
    const rows = inventoryRows(current);
    assert.ok(timerLabels.every((label) => rows.has(label)), "verified timer label absent from inventory");
    return timerLabels.every((label) => rows.get(label)!.pid === "-") ? current : undefined;
  });
}

let before: string | undefined;

function environmentFor(name: string): NodeJS.ProcessEnv {
  const home = join(root, name);
  return { HOME: home, XDG_CONFIG_HOME: join(home, "c"), XDG_STATE_HOME: join(home, "s"), PATH: process.env.PATH, PROCESS_LAUNCHED_BY_Q: "1" };
}
const hostEnvironment = environmentFor("h");
const memberEnvironment = environmentFor("m");
const specs = new Map<string, { manager: ServiceManager; spec: ServiceSpec }>();
function contained(path: string): void {
  const local = relative(root, path);
  assert.ok(!isAbsolute(local) && local !== ".." && !local.startsWith(`..${sep}`), "scratch path escaped containment");
}
function smokeManager(environment: NodeJS.ProcessEnv): ServiceManager {
  const actual = createLaunchdServiceManager({ agentsDirectory: join(environment.HOME!, "Library", "LaunchAgents") });
  function check(spec: ServiceSpec): void {
    safeTarget(serviceName(spec.target));
    for (const name of ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"]) contained(spec.environment[name]!);
    assert.ok(!Object.keys(spec.environment).some((name) => name.startsWith("AIDB_")));
    specs.set(serviceName(spec.target), { manager: actual, spec });
  }
  return {
    render: (spec) => { check(spec); return actual.render(spec); },
    inspect: (target) => { safeTarget(serviceName(target)); return actual.inspect(target); },
    register: (spec) => { check(spec); return actual.register(spec); },
    replace: (spec, beforeStop) => { check(spec); return actual.replace(spec, beforeStop); },
    remove: (target) => { safeTarget(serviceName(target)); return actual.remove(target); },
    start: (target, expected) => { safeTarget(serviceName(target)); return actual.start(target, expected); },
  };
}
const hostManager = smokeManager(hostEnvironment);
const memberManager = smokeManager(memberEnvironment);
const hostOutput: string[] = [];
const memberOutput: string[] = [];
let transferLinePrinted: (line: string) => void;
const transferLine = new Promise<string>((settle) => { transferLinePrinted = settle; });
type MemberInvocationOutcome = { kind: "settled"; result: Awaited<ReturnType<typeof runInstall>> } | { kind: "failed" };
let memberRun: Promise<MemberInvocationOutcome> | undefined;
const hostContext: InstallContext = { docker: createModelGatewayDockerAdapter(process.platform), environment: hostEnvironment, platform: "darwin", repositoryRoot, runningNodeVersion: process.version,
  host: { manager: hostManager, servicePrefix: hostPrefix }, hostAdmission: { manager: hostManager }, stdoutIsTerminal: true, print: (line) => hostOutput.push(line) };
const memberContext: InstallContext = { docker: createModelGatewayDockerAdapter(process.platform), environment: memberEnvironment, platform: "darwin", repositoryRoot, runningNodeVersion: process.version,
  member: { manager: memberManager, servicePrefix: memberPrefix }, stdoutIsTerminal: true, print: (line) => {
    memberOutput.push(line);
    if (line.startsWith("cairn admit ")) transferLinePrinted(line);
  } };
const hostPaths = resolveHostInstallPaths(hostEnvironment, "smoke-host");
const memberPaths = resolveHostInstallPaths(memberEnvironment, "smoke-member");
for (const paths of [hostPaths, memberPaths]) for (const path of Object.values(paths)) if (typeof path === "string") contained(path);
const domain = "example.test";
const hostRequest: HostInstallRequest = { role: "host", nodeId: "smoke-host", overwrite: false, session: `h${runId}`,
  browserOrigin: `https://browser.${domain}`, uplinkHostname: `uplink.${domain}`, corpusRepository: `git@${BACKUP_GITHUB_SSH_HOST}:tester/smoke-corpus.git`, reviewResearchHost: "smoke-research" };
async function command(args: readonly string[]): Promise<void> {
  if (args[0] === "bootout" || args[0] === "kill" || args[0] === "kickstart") safeTarget(args.at(-1)!.split("/").at(-1)!);
  if (args[0] === "bootstrap") {
    const path = args.at(-1)!;
    contained(path);
    assert.ok([hostEnvironment, memberEnvironment].some((environment) => path.startsWith(join(environment.HOME!, "Library", "LaunchAgents", environment === hostEnvironment ? hostPrefix : memberPrefix))));
  }
  const result = await runSmokeTool("/bin/launchctl", args);
  await log(`owned launchctl ${args[0]} exit=${result.exitCode}`);
  assert.equal(result.exitCode, 0, "owned launchctl operation failed");
}
async function shellAdmit(line: string): Promise<number> {
  assert.ok(line.startsWith("cairn admit --review-research-host "));
  return new Promise((settle, reject) => execFile("/bin/zsh", ["-f", "-c", `function cairn() { command "$CAIRN_SMOKE_NODE" "$CAIRN_SMOKE_BIN" "$@"; }; ${line}`],
    { env: { ...hostEnvironment, CAIRN_SMOKE_NODE: process.execPath, CAIRN_SMOKE_BIN: join(repositoryRoot, "packages", "cli", "dist", "bin.js") }, timeout: hangCeiling },
    (error, stdout, stderr) => {
      if (error !== null && typeof error.code !== "number") { reject(new Error("host command transport failed")); return; }
      if (stdout.includes(memberSecret) || stderr.includes(memberSecret)) { reject(new Error("host diagnostic secrecy check failed")); return; }
      settle(error === null ? 0 : error.code as number);
    }));
}
let memberSecret = "";
async function waitFor<Result>(probe: (signal: AbortSignal) => Promise<Result | undefined>): Promise<Result> {
  const abort = new AbortController();
  const cancel = admissionClock.schedule(() => abort.abort(), hangCeiling);
  try {
    while (!abort.signal.aborted) {
      const found = await probe(abort.signal);
      if (found !== undefined) return found;
      await admissionClock.wait(100, abort.signal);
    }
    throw new Error("observable smoke condition did not arrive");
  } finally { abort.abort(); cancel(); }
}
async function treeState(): Promise<Record<string, string>> {
  const entries: Record<string, string> = Object.create(null) as Record<string, string>;
  async function visit(path: string): Promise<void> {
    for (const name of (await readdir(path)).sort()) {
      const child = join(path, name);
      const metadata = await lstat(child);
      const contents = metadata.isFile() ? (await readFile(child)).toString("base64") : metadata.isSymbolicLink() ? await readlink(child) : "";
      entries[relative(root, child)] = JSON.stringify({ mode: metadata.mode, uid: metadata.uid, mtime: metadata.mtimeMs, ctime: metadata.ctimeMs, contents });
      if (metadata.isDirectory()) await visit(child);
    }
  }
  await visit(root);
  return entries;
}
async function memberBrowserFeed(nodeId: string): Promise<void> {
  await begin("authenticated browser member feed and spawn capabilities");
  const config = await loadConfig({ configPath: hostPaths.configPath });
  const token = Buffer.from(config.sidecar.authToken.reveal(), "utf8").toString("base64url");
  const controller = new AbortController();
  const cancel = admissionClock.schedule(() => controller.abort(), hangCeiling);
  try {
    await new Promise<void>((settle, reject) => {
      const socket = new WebSocket(`ws://${config.sidecar.bindHost}:${config.sidecar.port}${SIDECAR_WEBSOCKET_PATH}`, [SIDECAR_AUTH_SUBPROTOCOL, `${SIDECAR_TOKEN_SUBPROTOCOL_PREFIX}${token}`], { origin: config.sidecar.allowedOrigins[0] });
      const helloId = randomUUID();
      let finished = false;
      function finish(success: boolean): void {
        if (finished) return;
        finished = true;
        controller.signal.removeEventListener("abort", failed);
        socket.removeAllListeners(); socket.on("error", () => undefined); socket.terminate();
        if (success) settle(); else reject(new Error("authenticated member feed unavailable"));
      }
      function failed(): void { finish(false); }
      controller.signal.addEventListener("abort", failed, { once: true });
      socket.on("error", failed); socket.on("close", failed); socket.on("unexpected-response", failed);
      socket.on("open", () => socket.send(JSON.stringify({ type: "hello", requestId: helloId, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] })));
      socket.on("message", (data) => {
        try {
          const message = parseServerMessage(JSON.parse(decodeSocketText(data)));
          if (message.type === "hello.ack" && message.requestId === helloId) socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: randomUUID() }));
          else if (message.type === "agent.feed.status" && message.nodeId === nodeId && message.status === "feed-available" && SPAWN_ACTION_CAPABILITIES.every((capability) => message.actionCapabilities?.includes(capability))) finish(true);
          else if (message.type === "error") failed();
        } catch { failed(); }
      });
    });
  } finally { controller.abort(); cancel(); }
  await log(`browser node=${nodeId} status=feed-available capabilities=${SPAWN_ACTION_CAPABILITIES.join(",")}`);
}
async function shellFlagSecret(): Promise<void> {
  await begin("isolated shell flag-shaped secret argument transfer");
  const directory = join(root, "argv-shim");
  await mkdir(directory, { mode: 0o700 });
  const capture = join(directory, "argv.bin");
  const secret = "--private-machine-credential";
  const nodeId = "argv-member";
  const reviewHost = hostRequest.reviewResearchHost!;
  const executable = join(directory, "cairn");
  await writeFile(executable, "#!/bin/sh\nprintf '%s\\0' \"$@\" > \"$CAIRN_SMOKE_ARGV\"\n", { mode: 0o700 });
  await new Promise<void>((settle, reject) => execFile("/bin/sh", ["-c", memberAdmitLine(reviewHost, nodeId, secret)], { cwd: directory, env: { PATH: directory, CAIRN_SMOKE_ARGV: capture }, timeout: hangCeiling }, (error, stdout, stderr) => {
    if (error !== null || stdout !== "" || stderr !== "") reject(new Error("isolated shell argument transfer failed")); else settle();
  }));
  const argv = (await readFile(capture, "utf8")).split("\0").filter((argument) => argument !== "");
  const expected = ["admit", "--review-research-host", reviewHost, "--", nodeId, secret];
  assert.ok(argv.length === expected.length && argv.every((argument, index) => argument === expected[index]), "isolated shell receives exact argv");
  const parsed = parseAdmitArguments(argv.slice(1));
  assert.ok(parsed.nodeId === nodeId && parsed.secret === secret && parsed.reviewResearchHost === reviewHost);
  await rm(directory, { recursive: true });
  await log("isolated shell: flag-shaped secret exact argv=true parsed separator=true credential-bearing output=false live credentials unchanged=true");
}
function countedMemberContext() {
  const calls = { preflight: 0, socket: 0, child: 0, service: 0, publication: 0 };
  const context: InstallContext = { ...memberContext, writeOperations: countedWrites(() => { calls.publication++; }), member: { ...memberContext.member,
    preflight: (inputs) => { calls.preflight++; return preflightAdmission(inputs); },
    socket: (url, protocols, timeout) => { calls.socket++; return new WebSocket(url, [...protocols], { handshakeTimeout: timeout, followRedirects: false }); },
    resolveCli: () => { calls.child++; return Promise.reject(new Error("refusal unexpectedly reached child lookup")); },
    keyRunner: () => { calls.child++; return Promise.reject(new Error("refusal unexpectedly reached key subprocess")); },
    manager: {
      render: (spec) => { calls.service++; return memberManager.render(spec); },
      inspect: (target) => { calls.service++; return memberManager.inspect(target); },
      register: (spec) => { calls.service++; return memberManager.register(spec); },
      replace: (spec, beforeStop) => { calls.service++; return memberManager.replace(spec, beforeStop); },
      remove: (target) => { calls.service++; return memberManager.remove(target); },
      start: (target, expected) => { calls.service++; return memberManager.start(target, expected); },
    },
  } };
  return { context, calls };
}
function countedWrites(count: () => void): ConfigWriteOperations {
  return {
    writeNewFile: (path, text) => { count(); return nodeConfigWriteOperations.writeNewFile(path, text); },
    commitWithoutReplacing: (from, to) => { count(); return nodeConfigWriteOperations.commitWithoutReplacing(from, to); },
    commitReplacing: (from, to) => { count(); return nodeConfigWriteOperations.commitReplacing(from, to); },
    removeFile: (path) => { count(); return nodeConfigWriteOperations.removeFile(path); },
  };
}
function requireRefusal(outcome: InstallOutcome, reason: string): void {
  assert.equal(outcome.status, "refused");
  assert.ok(outcome.status === "refused" && outcome.reason.includes(reason), "refusal must name its structural cause");
}
async function changedDestinationRefusals(): Promise<void> {
  await begin("member changed destination no-dial refusals");
  const config = await loadConfig({ configPath: memberPaths.configPath });
  const current = new URL(config.connector!.uplink.url);
  const origin = new URL(current); origin.hostname = "[::1]";
  const port = new URL(current); port.port = String(Number(current.port) + 1);
  const path = new URL(current); path.pathname = SIDECAR_WEBSOCKET_PATH;
  for (const [url, reason] of [[origin, "uplink-immutable"], [port, "uplink-immutable"], [path, "uplink-invalid"]] as const) {
    const previous = await treeState();
    const { context, calls } = countedMemberContext();
    requireRefusal(await runInstall({ role: "member", uplinkUrl: url.toString(), overwrite: true }, context), reason);
    assert.deepEqual(calls, { preflight: 0, socket: 0, child: 0, service: 0, publication: 0 });
    assert.deepEqual(await treeState(), previous);
  }
  assert.equal(current.pathname, CONNECTOR_UPLINK_PATH);
  await log("changed member origin/port/path: typed refusal=true preflight/socket/child/service/publication calls=0 complete-tree-unchanged=true");
}
async function changedHostSecretRefusal(request: AdmitRequest): Promise<void> {
  await begin("host same node changed secret refusal");
  const previous = await treeState();
  let publications = 0;
  const context: InstallContext = { ...hostContext, writeOperations: countedWrites(() => { publications++; }) };
  const outcome = await runAdmit({ ...request, secret: randomUUID() }, context);
  assert.equal(outcome.status, "refused");
  assert.ok(outcome.status === "refused" && outcome.reason.includes("credential-conflict"));
  assert.equal(publications, 0);
  assert.deepEqual(await treeState(), previous);
  await log("host same node changed secret: typed credential-conflict=true publication calls=0 complete-tree-unchanged=true");
}
async function externalSocketRefusal(): Promise<void> {
  await begin("member external scratch host socket refusal");
  const original = await readFile(memberPaths.configPath);
  const config = JSON.parse(original.toString("utf8")) as { daemon: { stateFeedUrl: string; session?: string }; connector: { daemon: { clientSocketUrl: string } } };
  const host = await loadConfig({ configPath: hostPaths.configPath });
  assert.ok(host.daemon.session !== undefined);
  contained(decodeURIComponent(new URL(host.daemon.stateFeedUrl).pathname));
  config.daemon.stateFeedUrl = host.daemon.stateFeedUrl;
  config.daemon.session = host.daemon.session;
  config.connector.daemon.clientSocketUrl = host.connector!.daemon.clientSocketUrl;
  assert.equal(configSchema.safeParse(config).success, true, "external socket fixture must be schema-valid");
  await writeFile(memberPaths.configPath, JSON.stringify(config), { mode: 0o600 });
  try {
    const previous = await treeState();
    const { context, calls } = countedMemberContext();
    requireRefusal(await runInstall({ role: "member", overwrite: true }, context), "member-socket-external");
    assert.deepEqual(calls, { preflight: 0, socket: 0, child: 0, service: 0, publication: 0 });
    assert.deepEqual(await treeState(), previous);
    await log("external scratch host socket: typed refusal=true child/service/publication calls=0 complete-tree-unchanged=true");
  } finally { await writeFile(memberPaths.configPath, original, { mode: 0o600 }); }
}
async function foreignPriorDefinitionRefusal(): Promise<void> {
  await begin("changed prior recorded member definition refusal");
  const record = await readInstallRecord(memberPaths.recordPath, []);
  const saved = record.services[`${memberPrefix}connector`];
  assert.ok(saved !== undefined && saved.recorded !== null && saved.recorded.length === 1);
  const definition = saved.recorded[0]!;
  contained(definition.path);
  safeTarget(serviceName(saved.target));
  assert.equal(await readFile(definition.path, "utf8"), definition.text);
  await writeFile(definition.path, `${definition.text}\n`, { mode: 0o600 });
  let mutations = 0;
  let publications = 0;
  let preflights = 0;
  const unexpectedMutation = () => { mutations++; return Promise.reject(new Error("prior modified definition unexpectedly reached service mutation")); };
  const context: InstallContext = { ...memberContext, writeOperations: countedWrites(() => { publications++; }), member: { ...memberContext.member,
    servicePrefix: `${memberPrefix}foreign.`,
    manager: { ...memberManager, register: unexpectedMutation, replace: unexpectedMutation, remove: unexpectedMutation, start: unexpectedMutation },
    preflight: () => { preflights++; return Promise.resolve(false); },
  } };
  try {
    const previous = await treeState();
    requireRefusal(await runInstall({ role: "member", session: `f${runId}`, overwrite: true }, context), "member-prior-service-modified");
    assert.equal(mutations, 0);
    assert.equal(publications, 0);
    assert.equal(preflights, 0);
    assert.deepEqual(await treeState(), previous);
    await log("prior recorded member definition changed: overwrite retry with new scratch suffix refused=true old removal/new register/replace calls=0 publication calls=0 complete-tree-unchanged=true");
  } finally {
    await writeFile(definition.path, definition.text, { mode: 0o600 });
    for (const name of ["herdr", "connector"]) {
      const label = `${memberPrefix}foreign.${name}`;
      const planned = specs.get(label);
      if (planned !== undefined) {
        assert.equal((await memberManager.inspect(planned.spec.target)).status, "absent");
        specs.delete(label);
      }
    }
  }
}
async function memberSessionReplacement(nodeId: string): Promise<void> {
  await begin("member session and recorded label replacement");
  const previous = await readInstallRecord(memberPaths.recordPath, []);
  const credentialBefore = await readFile(memberPaths.credentialPath);
  const keyBefore = await readFile(memberPaths.keyPath);
  const connector = specs.get(`${memberPrefix}connector`);
  assert.ok(connector !== undefined);
  const unrelatedSpec: ServiceSpec = { ...connector.spec, target: { kind: "launchd", label: `${memberPrefix}unrelated` } };
  const rendered = await memberManager.render(unrelatedSpec);
  assert.ok(rendered.status === "rendered" && rendered.definitions.length === 1);
  if (rendered.status !== "rendered") throw new Error("unrelated scratch definition render failed");
  const unrelated = rendered.definitions[0]!;
  contained(unrelated.path);
  await writeFile(unrelated.path, unrelated.text, { mode: 0o600 });
  const unrelatedBefore = await stat(unrelated.path);
  const nextPrefix = `${memberPrefix}replacement.`;
  const context: InstallContext = { ...memberContext, member: { ...memberContext.member, servicePrefix: nextPrefix } };
  // The new prefix removes the old Herdr, which needs --restart-herdr consent (CAI-5864).
  const result = await runInstall({ role: "member", session: `r${runId}`, overwrite: true, restartHerdr: true }, context);
  assert.equal(result.status, "written");
  const current = await readInstallRecord(memberPaths.recordPath, []);
  const oldLabels = Object.keys(previous.services);
  assert.equal(oldLabels.length, 2);
  for (const label of oldLabels) {
    const saved = previous.services[label]!;
    assert.equal((await memberManager.inspect(saved.target)).status, "absent");
    assert.ok(!Object.hasOwn(current.services, label));
    specs.delete(label);
    await log(`replacement removed prior recorded owned label=${label}`);
  }
  assert.deepEqual(Object.keys(current.services).sort(), [`${nextPrefix}connector`, `${nextPrefix}herdr`]);
  for (const saved of Object.values(current.services)) {
    const state = await memberManager.inspect(saved.target);
    assert.ok(state.status === "present" && state.loaded && state.running && saved.recorded !== null && equalDefinitions(saved.recorded, state.definitions));
  }
  assert.equal(await readFile(unrelated.path, "utf8"), unrelated.text);
  const unrelatedAfter = await stat(unrelated.path);
  assert.equal(unrelatedAfter.mtimeMs, unrelatedBefore.mtimeMs);
  assert.equal(unrelatedAfter.ctimeMs, unrelatedBefore.ctimeMs);
  assert.ok(!Object.hasOwn(current.services, serviceName(unrelatedSpec.target)));
  assert.deepEqual(await readFile(memberPaths.credentialPath), credentialBefore);
  assert.deepEqual(await readFile(memberPaths.keyPath), keyBefore);
  await memberBrowserFeed(nodeId);
  await log("member replacement: old recorded jobs absent=true new owned herdr/connector loaded and running=true unrelated same-prefix scratch definition unchanged=true credential retained=true");
}
type Caller = "admit" | "host-install";
type Candidate = { request: AdmitRequest; attempt: AdmissionAttempt };
async function sidecarPlan(label: string): Promise<string> {
  const owned = [...specs.values()].find(({ spec }) => serviceName(spec.target) === `${hostPrefix}sidecar`);
  assert.ok(owned !== undefined);
  const text = await readFile(hostPaths.configPath, "utf8");
  const planeConfig = JSON.parse(text) as Record<string, unknown>;
  delete planeConfig.notifications;
  const applied = digest(JSON.stringify({ config: digest(JSON.stringify(planeConfig)), release: readSidecarRuntimeDigest(repositoryRoot) }));
  const problems: string[] = [];
  const plan = await planService(owned.manager, owned.spec, applied, await readInstallRecord(hostPaths.recordPath, problems), false, problems);
  assert.ok(plan !== undefined && problems.length === 0);
  await log(`planService ${label}: operation=${plan.operation}`);
  return plan.operation;
}
async function refusedCandidate(nodeId: string): Promise<Candidate> {
  await begin(`refused-live ${nodeId}`);
  const secret = Buffer.from(randomUUID() + randomUUID()).toString("base64url");
  const request = parseAdmitArguments(["--review-research-host", "smoke-research", "--", nodeId, secret]);
  const savedCredential = `${hostPaths.credentialPath}.smoke-held`;
  contained(savedCredential);
  const outcome = await runAdmit(request, { ...hostContext, hostAdmission: { ...hostContext.hostAdmission, reload: async (inputs) => {
    await rename(hostPaths.credentialPath, savedCredential);
    try { return await applyRegistryReload(inputs); } finally { await rename(savedCredential, hostPaths.credentialPath); }
  } } });
  await log(`refused-live outcome=${outcome.status}`);
  assert.equal(outcome.status, "refused");
  const attempt = (await readInstallRecord(hostPaths.recordPath, [])).admissions?.find((entry) => entry.blocking);
  assert.ok(attempt !== undefined && attempt.nodeId === nodeId && attempt.baseline.absentFromBoth);
  assert.equal(attempt.secretHash, machineSecretHash(secret));
  for (const path of [attempt.repairPath, attempt.candidatePath, attempt.credentialPath, attempt.baseline.path]) contained(path);
  const config = await loadConfig({ configPath: hostPaths.configPath });
  assert.equal(resolveFleetStatePath(config.sidecar.fleet?.statePath, hostEnvironment), attempt.baseline.path);
  await assertAbsent(attempt);
  await log("P1: baseline-present=true intended-binding-match=true absent-from-admitted=true absent-from-revoked=true qualified-path-match=true");
  await sidecarPlan("before refused attempt completion");
  return { request, attempt };
}
async function assertAbsent(attempt: AdmissionAttempt): Promise<void> {
  const document = await readRegistrySnapshot(attempt.baseline.path);
  assert.equal(document.kind, "present");
  if (document.kind !== "present") throw new Error("baseline document unconfirmed");
  assert.ok(document.snapshot.generation >= attempt.baseline.generation);
  assert.ok(!document.snapshot.admitted.some((entry) => entry.secretHash === attempt.secretHash));
  assert.ok(!document.snapshot.revokedHashes.includes(attempt.secretHash));
}
async function stopAll(attempt: AdmissionAttempt): Promise<void> {
  await begin("owned bootout");
  const pids: number[] = [];
  for (const { manager, spec } of specs.values()) {
    if (spec.run.kind !== "always") continue;
    const state = await manager.inspect(spec.target);
    const rendering = await manager.render(spec);
    assert.ok(state.status === "present" && rendering.status === "rendered" && equalDefinitions(rendering.definitions, state.definitions));
    if (!state.loaded) continue;
    const label = serviceName(spec.target);
    const process = await runSmokeTool("/bin/launchctl", ["print", `gui/${uid}/${label}`]);
    assert.equal(process.exitCode, 0);
    const pid = /^\s*pid = (\d+)\s*$/mu.exec(process.stdout)?.[1];
    if (pid !== undefined) pids.push(Number(pid));
    stoppedJobs.set(label, spec);
    await command(["bootout", `gui/${uid}/${label}`]);
  }
  if (pids.length > 0) await waitFor(async () => {
    const processes = await runSmokeTool("/bin/ps", ["-p", pids.join(","), "-o", "pid="]);
    return processes.exitCode === 1 && processes.stdout.trim() === "" ? true : undefined;
  });
  await waitFor(async () => {
    const state = await inspectOwnedSidecar(hostManager, attempt.service, hostPaths.configPath);
    return !state.loaded && !state.running && state.processFree ? true : undefined;
  });
  await log(`owned stopped qualification: always-jobs=${stoppedJobs.size} unloaded=true process-free=true`);
}
async function bootstrapAll(): Promise<void> {
  await begin("bootstrap all stopped owned services");
  const owned = [...stoppedJobs.entries()];
  for (const [label, spec] of owned) {
    const entry = specs.get(label);
    assert.ok(entry !== undefined);
    const state = await entry.manager.inspect(spec.target);
    const rendering = await entry.manager.render(spec);
    assert.ok(state.status === "present" && rendering.status === "rendered" && equalDefinitions(rendering.definitions, state.definitions));
    if (!state.loaded) await command(["bootstrap", `gui/${uid}`, rendering.definitions[0]!.path]);
  }
  await waitFor(async () => {
    for (const [label, spec] of owned) {
      const state = await specs.get(label)!.manager.inspect(spec.target);
      if (state.status !== "present" || !state.loaded || !state.running) return undefined;
    }
    return true;
  });
  await waitFor(async (signal) => await preflightAdmission({ url: "ws://127.0.0.1:8422/connector", signal, ceilingMilliseconds: 5_000 }) ? true : undefined);
  stoppedJobs.clear();
  await log(`bootstrap readiness: owned-always-jobs=${owned.length} loaded-running=true secret-free-endpoint-preflight=true`);
}
async function call(request: AdmitRequest, caller: Caller, context = hostContext) {
  return caller === "admit" ? await runAdmit(request, context) : await runInstall(hostRequest, context);
}
async function classifyWithoutWrites(request: AdmitRequest, verdict: "admitted" | "never-admitted" | "unconfirmed", caller: Caller = "admit", cause?: string, context = hostContext): Promise<void> {
  await begin(`${caller} read-only classification ${verdict}`);
  const tree = await treeState();
  const outputStart = hostOutput.length;
  const outcome = await call(request, caller, context);
  assert.equal(outcome.status, "refused");
  assert.deepEqual(await treeState(), tree, "classification wrote the scratch tree");
  if (outcome.status !== "refused") throw new Error("classification unexpectedly completed");
  if (verdict === "unconfirmed") {
    assert.ok(outcome.reason.startsWith("repair-unconfirmed:"));
    assert.ok(!hostOutput.slice(outputStart).some((text) => text.includes("candidate admitted") || text.includes("candidate never admitted")));
    if (cause !== undefined) assert.ok(outcome.reason.includes(cause));
  } else {
    assert.ok(outcome.reason.includes(`read-only verdict ${verdict}`));
    assert.ok(hostOutput.slice(outputStart).some((text) => text.includes(verdict === "admitted" ? "candidate admitted" : "candidate never admitted")));
  }
  await log(`R13 ${caller}: verdict=${verdict} complete-tree-unchanged=true`);
}
async function noVerdictControls(request: AdmitRequest, attempt: AdmissionAttempt): Promise<void> {
  await begin("owned snapshot no-verdict controls");
  const bytes = await readFile(attempt.baseline.path);
  const saved = `${attempt.baseline.path}.smoke-held`;
  contained(saved);
  try {
    await rename(attempt.baseline.path, saved);
    await classifyWithoutWrites(request, "unconfirmed", "admit", "snapshot missing");
  } finally { await rename(saved, attempt.baseline.path); }
  try {
    await writeFile(attempt.baseline.path, "{", { mode: 0o600 });
    await classifyWithoutWrites(request, "unconfirmed", "admit", "snapshot malformed");
  } finally { await writeFile(attempt.baseline.path, bytes, { mode: 0o600 }); }
  try {
    await chmod(attempt.baseline.path, 0o644);
    await classifyWithoutWrites(request, "unconfirmed", "admit", "snapshot unreadable");
  } finally { await chmod(attempt.baseline.path, 0o600); }
  assert.ok(attempt.baseline.generation > 0);
  try {
    const document = JSON.parse(bytes.toString("utf8")) as { generation: number; admitted: { credentialGeneration: number }[] };
    document.generation = attempt.baseline.generation - 1;
    document.admitted = document.admitted.map((entry) => ({ ...entry, credentialGeneration: Math.min(entry.credentialGeneration, document.generation) }));
    await writeFile(attempt.baseline.path, `${JSON.stringify(document)}\n`, { mode: 0o600 });
    assert.equal((await readRegistrySnapshot(attempt.baseline.path)).kind, "present");
    await classifyWithoutWrites(request, "unconfirmed", "admit", "generation unconfirmed");
  } finally { await writeFile(attempt.baseline.path, bytes, { mode: 0o600 }); }
  const current = await readFile(attempt.configPath);
  try {
    const config = JSON.parse(current.toString("utf8")) as { sidecar: { fleet: { statePath: string } } };
    config.sidecar.fleet.statePath = join(root, "different-store.json");
    await writeFile(attempt.configPath, `${JSON.stringify(config)}\n`, { mode: 0o600 });
    await classifyWithoutWrites(request, "unconfirmed", "admit", "effective store path");
  } finally { await writeFile(attempt.configPath, current, { mode: 0o600 }); }
  const incomplete: InstallContext = { ...hostContext, hostAdmission: { ...hostContext.hostAdmission, inspect: async (current) => ({ ...(await inspectOwnedSidecar(hostManager, current.service, current.configPath)), processFree: false }) } };
  await classifyWithoutWrites(request, "unconfirmed", "admit", "inventory is incomplete", incomplete);
  await log("no-verdict controls: missing=true malformed=true unsafe-mode-unreadable=true lower-generation=true changed-path=true injected-incomplete-inventory=true complete-tree-unchanged=true");
}
async function finishRepair(candidate: Candidate, caller: Caller): Promise<void> {
  await begin(`${caller} manual scratch repair and unloaded completion`);
  const { attempt, request } = candidate;
  await writeFile(attempt.configPath, await readFile(attempt.repairPath), { mode: 0o600 });
  assert.ok(attempt.createdCredential);
  await rm(attempt.credentialPath);
  await assert.rejects(stat(attempt.credentialPath), { code: "ENOENT" });
  const completionTree = await treeState();
  let snapshotChecks = 0;
  let serviceChecks = 0;
  const context: InstallContext = { ...hostContext, hostAdmission: { ...hostContext.hostAdmission,
    snapshot: async (path) => {
      assert.equal(path, attempt.baseline.path);
      const document = await readRegistrySnapshot(path);
      assert.equal(document.kind, "present");
      if (document.kind !== "present") throw new Error("completion document unconfirmed");
      assert.ok(document.snapshot.generation >= attempt.baseline.generation);
      assert.ok(!document.snapshot.admitted.some((entry) => entry.secretHash === attempt.secretHash) && !document.snapshot.revokedHashes.includes(attempt.secretHash));
      snapshotChecks += 1;
      return document;
    },
    inspect: async (current) => {
      const state = await inspectOwnedSidecar(hostManager, current.service, current.configPath);
      assert.ok(!state.loaded && !state.running && state.processFree);
      serviceChecks += 1;
      return state;
    },
  } };
  const outcome = await call(request, caller, context);
  await log(`${caller} completion: status=${outcome.status}`);
  assert.equal(outcome.status, caller === "admit" ? "repaired" : "refused");
  if (caller !== "admit" && outcome.status === "refused") assert.match(outcome.reason, /host install unfinished.*launchctl bootstrap.*rerun the same host install command/u);
  assert.ok(snapshotChecks >= 3 && serviceChecks >= 3);
  const completedTree = await treeState();
  const changed = [...new Set([...Object.keys(completionTree), ...Object.keys(completedTree)])].filter((path) => completionTree[path] !== completedTree[path]);
  assert.ok(changed.length > 0 && changed.every((path) => path === relative(root, hostPaths.recordPath) || path === relative(root, hostPaths.lockPath) || path === relative(root, join(hostPaths.recordPath, ".."))));
  const stopped = await inspectOwnedSidecar(hostManager, attempt.service, attempt.configPath);
  assert.ok(!stopped.loaded && !stopped.running && stopped.processFree);
  await assert.rejects(stat(attempt.credentialPath), { code: "ENOENT" });
  assert.equal(await readFile(attempt.configPath, "utf8"), await readFile(attempt.repairPath, "utf8"));
  await assertResolved(attempt, "repaired");
  await log(`R15 ${caller}: repaired-bytes-match=true attempt-created-credential-absent=true baseline-path-generation-both-lists-checked-before-and-under-lock=true unloaded-process-free=true blocking=false original-refusal-retained=true`);
}
async function assertResolved(attempt: AdmissionAttempt, kind: "admitted" | "repaired"): Promise<void> {
  const current = (await readInstallRecord(hostPaths.recordPath, [])).admissions!.find((entry) => entry.attemptId === attempt.attemptId)!;
  assert.ok(!current.blocking && current.refusal !== undefined && current.resolution?.kind === kind);
  assert.deepEqual(current.refusal, attempt.refusal);
}
async function admitProof(request: AdmitRequest, name: string): Promise<void> {
  await begin(name);
  const result = await runAdmit(request, hostContext);
  await log(`runAdmit ${name}: status=${result.status}`);
  assert.equal(result.status, "admitted");
}
async function committed(attempt: AdmissionAttempt, kind: "admitted" | "revoked"): Promise<void> {
  await begin(`startup committed ${kind}`);
  await waitFor(async () => {
    const document = await readRegistrySnapshot(attempt.baseline.path);
    if (document.kind !== "present") return undefined;
    const admitted = document.snapshot.admitted.some((entry) => entry.nodeId === attempt.nodeId && entry.secretHash === attempt.secretHash);
    const revoked = document.snapshot.revokedHashes.includes(attempt.secretHash);
    return kind === "admitted" ? admitted && !revoked ? true : undefined : !admitted && revoked ? true : undefined;
  });
  await log(`committed snapshot: ${kind}-binding-match=true`);
}

try {
  before = await initialInventory();
  await log(`CAI-2056 smoke ${new Date().toISOString()} scratch=${root}\nLAUNCHCTL BEFORE\n${before}`);
  await log("inventory controls: timer PID changes allowed=true non-timer PID changes refused=true label additions/disappearances refused=true one-shot PID changes refused=true");
  const listeners = await runSmokeTool("/usr/sbin/lsof", ["-nP", "-iTCP:8420", "-iTCP:8422", "-sTCP:LISTEN"]);
  await log(`LSOF BEFORE exit=${listeners.exitCode}\n${listeners.stdout}${listeners.stderr}`);
  assertNoListeners(listeners);
  assert.ok(!before.includes("cairn-smoke-2056-host.") && !before.includes("cairn-smoke-2056-member."), "existing smoke jobs require explicit cleanup first");

  await begin("host install");
  const installed = await runInstall(hostRequest, hostContext);
  await log(`host install status=${installed.status}${installed.status === "refused" ? ` reason=${installed.reason}` : ""}`);
  assert.equal(installed.status, "written");
  await begin("member install and printed host command");
  memberRun = runInstall({ role: "member", printAdmitLine: true, nodeId: "smoke-member", session: `m${runId}`, uplinkUrl: "ws://127.0.0.1:8422/connector", reviewResearchHost: "smoke-research", overwrite: false }, memberContext)
    .then((result): MemberInvocationOutcome => ({ kind: "settled", result }), (): MemberInvocationOutcome => ({ kind: "failed" }));
  const line = await Promise.race([transferLine, memberRun.then((outcome) => {
    if (outcome.kind === "failed") throw new Error("member invocation failed before transfer");
    if (outcome.result.status === "refused") throw new Error(`member invocation refused before transfer: ${outcome.result.reason}`);
    throw new Error("member invocation settled without transfer");
  })]);
  const credential = JSON.parse(await readFile(memberPaths.credentialPath, "utf8")) as { nodeId: string; secret: string };
  memberSecret = credential.secret;
  await sidecarPlan("before join completion");
  assert.equal(await shellAdmit(line), 0);
  assert.equal(await sidecarPlan("after join completion"), "skip");
  const memberOutcome = await memberRun;
  assert.equal(memberOutcome.kind, "settled");
  if (memberOutcome.kind !== "settled") throw new Error("member invocation failed");
  const memberResult = memberOutcome.result;
  assert.equal(memberResult.status, "written");
  const hostCredential = JSON.parse(await readFile(resolveHostInstallPaths(hostEnvironment, credential.nodeId).credentialPath, "utf8")) as { secret: string };
  assert.ok(hostCredential.secret === memberSecret);
  const publicKey = await readFile(`${memberPaths.keyPath}.pub`, "utf8");
  assert.ok(memberOutput.some((text) => text.includes(publicKey.trim())));
  const memberKey = await readFile(memberPaths.keyPath);
  await log("join: parsed shell command exit=0 member=admitted credential-equality=true public-key-printed=true");
  for (const path of [memberPaths.credentialPath, memberPaths.keyPath, `${memberPaths.keyPath}.pub`]) assert.equal((await stat(path)).mode & 0o777, 0o600);
  const hostConfig = await loadConfig({ configPath: hostPaths.configPath });
  await begin("fresh idempotent proof");
  const request = parseAdmitArguments(["--review-research-host", "smoke-research", "--", credential.nodeId, memberSecret]);
  assert.equal((await runAdmit(request, hostContext)).status, "admitted");
  assert.equal((await runInstall({ role: "member", overwrite: false }, memberContext)).status, "written");
  assert.deepEqual(await readFile(memberPaths.keyPath), memberKey);
  assert.equal(await readFile(`${memberPaths.keyPath}.pub`, "utf8"), publicKey);
  assert.equal((JSON.parse(await readFile(memberPaths.credentialPath, "utf8")) as { secret: string }).secret, memberSecret);
  const hello = await probeAdmission({ url: "ws://127.0.0.1:8422/connector", nodeId: credential.nodeId, secret: memberSecret, forkCommit: hostConfig.connector!.daemon.forkCommit, daemonProtocolVersion: hostConfig.connector!.daemon.protocolVersion });
  assert.equal(hello.kind, "admitted");
  await log("reruns: member credential/key retained; host fresh hello and roster passed; hello-only close passed");
  await memberBrowserFeed(credential.nodeId);
  await shellFlagSecret();
  await changedHostSecretRefusal(request);
  await changedDestinationRefusals();
  await foreignPriorDefinitionRefusal();
  await externalSocketRefusal();
  await memberSessionReplacement(credential.nodeId);

  const repair = await refusedCandidate("repair-member");
  await stopAll(repair.attempt);
  await classifyWithoutWrites(repair.request, "never-admitted");
  await noVerdictControls(repair.request, repair.attempt);
  await begin("intervening load without candidate admission");
  await writeFile(repair.attempt.configPath, await readFile(repair.attempt.repairPath), { mode: 0o600 });
  await bootstrapAll();
  await stopAll(repair.attempt);
  await assertAbsent(repair.attempt);
  await classifyWithoutWrites(repair.request, "never-admitted");
  await finishRepair(repair, "admit");
  await bootstrapAll();
  await admitProof(repair.request, "new publication after admit repair");
  await admitProof(repair.request, "idempotent after admit repair");
  assert.equal(await sidecarPlan("after repaired candidate admission"), "skip");

  const hostRepair = await refusedCandidate("host-repair-member");
  await stopAll(hostRepair.attempt);
  await classifyWithoutWrites(hostRepair.request, "never-admitted", "host-install");
  await finishRepair(hostRepair, "host-install");
  await bootstrapAll();
  await admitProof(hostRepair.request, "new publication after host install repair");
  await admitProof(hostRepair.request, "idempotent after host install repair");

  const startup = await refusedCandidate("startup-member");
  await stopAll(startup.attempt);
  await classifyWithoutWrites(startup.request, "never-admitted");
  await bootstrapAll();
  await committed(startup.attempt, "admitted");
  await stopAll(startup.attempt);
  await classifyWithoutWrites(startup.request, "admitted");
  const stillBlocking = (await readInstallRecord(hostPaths.recordPath, [])).admissions!.find((entry) => entry.attemptId === startup.attempt.attemptId)!;
  assert.ok(stillBlocking.blocking && stillBlocking.resolution === undefined);
  assert.equal(await readFile(startup.attempt.configPath, "utf8"), await readFile(startup.attempt.candidatePath, "utf8"));
  assert.ok((await stat(startup.attempt.credentialPath)).isFile());
  await log("startup admission: prior never-admitted completion unavailable; stopped verdict=admitted; candidate and credential retained; complete-tree-unchanged=true");
  await bootstrapAll();
  await admitProof(startup.request, "startup admitted fresh locked completion");
  await assertResolved(startup.attempt, "admitted");

  const revoked = await refusedCandidate("revoked-member");
  await stopAll(revoked.attempt);
  await bootstrapAll();
  await committed(revoked.attempt, "admitted");
  await stopAll(revoked.attempt);
  await begin("scratch startup revocation");
  const raw = JSON.parse(await readFile(hostPaths.configPath, "utf8")) as { sidecar: { fleet: { machines: { nodeId: string; credentialPath: string }[] } } };
  raw.sidecar.fleet.machines = raw.sidecar.fleet.machines.filter((entry) => entry.nodeId !== revoked.attempt.nodeId);
  await writeFile(hostPaths.configPath, `${JSON.stringify(raw, null, 2)}\n`, { mode: 0o600 });
  await bootstrapAll();
  await committed(revoked.attempt, "revoked");
  await stopAll(revoked.attempt);
  await classifyWithoutWrites(revoked.request, "unconfirmed", "admit", "now revoked");
  await log("admitted-then-revoked: current admission absent=true revoked binding retained=true P2 completion refused=true");
  await log("SMOKE CORE PASSED; public tunnel, real second Mac, GitHub and remote MCP remain unprobed");
} catch {
  await log(`SMOKE FAILED phase=${phase}; diagnostics remain in contained scratch logs; no credential/hash/passphrase copied`);
  process.exitCode = 1;
} finally {
  try {
    await begin("owned cleanup");
    if (memberRun !== undefined) {
      const outcome = await memberRun;
      await log(`member invocation before cleanup=${outcome.kind === "failed" ? "failed" : outcome.result.status}`);
    }
    for (const { manager, spec } of [...specs.values()].reverse()) {
      const state = await manager.inspect(spec.target);
      if (state.status === "absent") continue;
      const rendering = await manager.render(spec);
      assert.ok(state.status === "present" && rendering.status === "rendered" && equalDefinitions(rendering.definitions, state.definitions), "cleanup ownership unconfirmed");
      assert.equal((await manager.remove(spec.target)).outcome, "removed");
      await log(`cleanup removed owned label=${serviceName(spec.target)}`);
    }
    const after = before === undefined ? await inventory() : await waitFor(async () => { const current = await inventory(); return inventoriesAgree(before!, current) ? current : undefined; });
    await log(`LAUNCHCTL AFTER\n${after}`);
    if (before === undefined) {
      await log("cleanup: no initial inventory was established; inventory equality unconfirmed");
      process.exitCode = 1;
    } else {
      assert.ok(inventoriesAgree(before, after), "operator service label, loaded state or non-timer PID changed");
      await log("cleanup: every owned scratch job and plist removed; initial/final label and loaded-state inventories equal; non-timer PIDs equal; timer PIDs recorded informationally");
    }
  } catch {
    process.exitCode = 1;
    await log("CLEANUP FAILED: owned cleanup or inventory equality unconfirmed; no raw diagnostics copied");
  }
}
