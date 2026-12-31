import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocketServer } from "ws";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, parseClientMessage } from "@cairn/contract";
import {
  serviceName, type AssetHealth, type ServiceDefinition, type ServiceInspection, type ServiceManager, type ServiceSpec, type ServiceTarget,
} from "@cairn/host-service";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import { HOST_INSTALL_READINESS_CEILING_MILLISECONDS, buildHostInstallConfig } from "@cairn/contract/install-config";
import { checkHostReadiness } from "../src/host-install-readiness.ts";
import { digest, planService, type InstallRecord } from "../src/host-install-record.ts";
import { checkSetupMember } from "../src/setup-member-runtime.ts";
import type { MemberInstallContext } from "../src/member-install-types.ts";
import { SteppedAdmissionClock, memberFixture, memberRequest } from "./member-install-fixture.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { runInstall } from "./support/isolated-install-commands.mts";
import { windowsMember } from "./support/windows-member-fixture.mts";

// The previous-form definitions are captured from the unchanged manager on origin/main 230096a2; the
// host-form ones come from the real XML builder and policy (see each file's capturedFrom).
type Forms = Readonly<Record<string, readonly ServiceDefinition[]>>;
const fixture = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../host-service/test/fixtures/windows-task/${name}.json`, import.meta.url), "utf8")) as Record<string, unknown>;
const LEGACY = fixture("legacy-action-definitions").definitions as Forms;
const HOST = Object.fromEntries(Object.entries(fixture("host-action-definitions").definitions as Record<string, { definitions: ServiceDefinition[] }>).map(([label, form]) => [label, form.definitions])) as Forms;
const LEGACY_ALWAYS = LEGACY.always!;
const HOST_ALWAYS = HOST.always!;

// The captured text names a Windows home; admission resolves the config path under this host's path rules, so the admission test reads the same text at a home both read as absolute.
const FIXTURE_HOME = "/srv/cairn-host";

const BAD_HEALTH: readonly [string, AssetHealth | undefined][] = [
  ["absent", undefined],
  ["missing", { host: "missing", path: "C:\\tools\\task-host" }],
  ["altered", { host: "altered", path: "C:\\tools\\task-host" }],
  ["unreadable", { host: "unreadable", path: "C:\\tools\\task-host" }],
  ["malformed", { host: "fine" } as unknown as AssetHealth],
];

const TASK_NAME = serviceName({ kind: "windows-task", taskName: "cai3085-always" });
const target: ServiceTarget = { kind: "windows-task", taskName: TASK_NAME };
const spec = (run: ServiceSpec["run"] = { kind: "always" }, taskName = TASK_NAME): ServiceSpec => ({
  target: { kind: "windows-task", taskName }, program: "C:\\node", arguments: ["run"], workingDirectory: "C:\\work",
  environment: { HOME: FIXTURE_HOME, XDG_CONFIG_HOME: `${FIXTURE_HOME}/config` }, agentCommands: [], run,
});

function present(definitions: readonly ServiceDefinition[], assetHealth?: AssetHealth, state: { loaded?: boolean; running?: boolean } = {}): ServiceInspection {
  return { status: "present", name: TASK_NAME, definitions, loaded: state.loaded ?? true, running: state.running ?? true, ...(assetHealth === undefined ? {} : { assetHealth }) };
}

/** Renders what the test says this release renders and answers each inspect with the next scripted reading. */
function manager(rendered: readonly ServiceDefinition[], ...readings: ServiceInspection[]): ServiceManager {
  return {
    render: (value) => Promise.resolve({ status: "rendered", name: serviceName(value.target), definitions: rendered }),
    inspect: () => Promise.resolve(readings.length > 1 ? readings.shift()! : readings[0]!),
    register: () => Promise.resolve({ outcome: "registered", name: TASK_NAME, definitionPath: "x", path: "" }),
    replace: () => Promise.resolve({ outcome: "replaced", name: TASK_NAME, definitionPath: "x", path: "" }),
    remove: () => Promise.reject(new Error("remove is not part of any health reader")),
    start: () => Promise.reject(new Error("start is not part of any health reader")),
  };
}

function record(recorded: readonly ServiceDefinition[], configDigest: string): InstallRecord {
  return { version: 1, services: { [TASK_NAME]: { target, recorded, pending: null, adopted: false, appliedDigest: configDigest } }, pendingRestarts: [], tunnelDigest: null };
}

/** Each reader is run on these worlds: two read healthy (the previous action with no reading, the host action with its file intact) and five do not. */
const WORLDS = [
  ["before activation: previous action, no health", LEGACY_ALWAYS, undefined, true],
  ["new action with the host file intact", HOST_ALWAYS, { host: "ok" } as AssetHealth, true],
  ...BAD_HEALTH.map(([label, health]) => [`new action, health ${label}`, HOST_ALWAYS, health, false] as const),
] as const;

void test("planService plans skip only for a healthy owned task and repair for a bad host file", async () => {
  const configDigest = digest("config");
  for (const [label, definitions, health, healthy] of WORLDS) {
    const problems: string[] = [];
    const plan = await planService(manager(definitions, present(definitions, health)), spec(), configDigest, record(definitions, configDigest), false, problems);
    assert.deepEqual(problems, [], label);
    assert.equal(plan?.operation, healthy ? "skip" : "replace", label);
  }
  const activated = await planService(manager(HOST_ALWAYS, present(LEGACY_ALWAYS)), spec(), configDigest, record(LEGACY_ALWAYS, configDigest), false, []);
  assert.equal(activated?.operation, "replace", "a previous-form task is replaced once this release renders the host form");
  const unowned: string[] = [];
  assert.equal(await planService(manager(HOST_ALWAYS, present(HOST_ALWAYS, { host: "missing", path: "C:\\tools\\task-host" })), spec(), configDigest, { ...record(HOST_ALWAYS, configDigest), services: {} }, false, unowned), undefined);
  assert.match(unowned[0]!, /service-not-owned/u, "a bad host never makes an unowned task ours");
});

void test("planService retries a Windows Herdr upgrade when only the task was disabled", async () => {
  const herdrSpec = spec({ kind: "always" }, "cairn.herdr");
  const name = serviceName(herdrSpec.target);
  const configDigest = digest("config");
  const saved = record(LEGACY_ALWAYS, configDigest);
  const install = { ...saved, services: { [name]: { ...saved.services[TASK_NAME]!, target: herdrSpec.target } }, pendingRestarts: [name] };
  const [task, launcher] = LEGACY_ALWAYS;
  const disabled = { ...task!, text: task!.text.replace("Task/Settings/Enabled=dHJ1ZQ==", "Task/Settings/Enabled=ZmFsc2U=") };
  const stopped = { loaded: false, running: false };
  const problems: string[] = [];
  const retry = await planService(manager(HOST_ALWAYS, present([disabled, launcher!], undefined, stopped)), herdrSpec, configDigest, install, false, problems);
  assert.deepEqual(problems, []);
  assert.equal(retry?.operation, "replace");
  const changed = await planService(manager(HOST_ALWAYS, present([disabled, { ...launcher!, text: "changed" }], undefined, stopped)), herdrSpec, configDigest, install, false, problems);
  assert.equal(changed, undefined);
  assert.match(problems[0]!, /service-modified/u);
});

void test("planService retries only the owned Windows task left by a refused rollback", async () => {
  const configDigest = digest("config");
  const [capturedTask, launcher] = LEGACY_ALWAYS;
  const stopped = { loaded: false, running: false };
  for (const component of ["relay", "sidecar"]) {
    const service = spec({ kind: "always" }, `cairn.${component}`);
    const name = serviceName(service.target);
    const task = { ...capturedTask!, path: `windows-task:\\${name}` };
    const disabled = { ...task, text: task.text.replace("Task/Settings/Enabled=dHJ1ZQ==", "Task/Settings/Enabled=ZmFsc2U=") };
    const nextLauncher = { ...launcher!, text: HOST_ALWAYS[1]!.text };
    const entry = { target: service.target, recorded: [task, launcher!], pending: [task, nextLauncher], adopted: false, appliedDigest: configDigest };
    const install = { ...record(LEGACY_ALWAYS, configDigest), services: { [name]: entry }, pendingRestarts: [name] };
    const problems: string[] = [];
    const retry = await planService(manager(LEGACY_ALWAYS, present([disabled, launcher!], undefined, stopped)), service, configDigest, install, false, problems);
    assert.deepEqual(problems, []);
    assert.equal(retry?.operation, "replace");
    const interrupted = await planService(manager(LEGACY_ALWAYS, present([disabled, nextLauncher], undefined, stopped)), service, configDigest, install, false, problems);
    assert.equal(interrupted?.operation, "replace");
    assert.deepEqual(problems, []);
    const changed = await planService(manager(LEGACY_ALWAYS, present([disabled, { ...launcher!, text: "changed" }], undefined, stopped)), service, configDigest, install, true, problems);
    assert.equal(changed, undefined);
    assert.match(problems[0]!, /service-modified/u);
  }
});

void test("planService owns a drifted Windows task only while its action runs its launcher with the recorded program", async () => {
  const configDigest = digest("config");
  const service = spec({ kind: "always" }, "cairn.connector");
  const name = serviceName(service.target);
  const [capturedTask, launcher] = HOST_ALWAYS;
  const task = { ...capturedTask!, path: `windows-task:\\${name}` };
  const edit = (definition: ServiceDefinition, from: string, to: string): ServiceDefinition => {
    const text = definition.text.replace(from, to);
    assert.notEqual(text, definition.text);
    return { ...definition, text };
  };
  const command = task.text.split("\n").find(line => line.startsWith("Task/Actions/Exec/Command="))!;
  const install = { ...record(LEGACY_ALWAYS, configDigest), services: { [name]: { target: service.target, recorded: [task, launcher!], pending: null, adopted: false, appliedDigest: configDigest } } };
  const rows = [
    { edit: "launcher comment", live: [task, edit(launcher!, "# Launcher", "# Edited launcher")], refused: false },
    { edit: "another node", live: [task, edit(launcher!, "$program = 'C:\\Program Files\\nodejs\\node.exe'", "$program = 'D:\\other\\node.exe'")], refused: true },
    { edit: "action runs another program", live: [edit(task, command, `Task/Actions/Exec/Command=${Buffer.from("C:\\other\\app.exe").toString("base64")}`), launcher!], refused: true },
  ];
  for (const row of rows) {
    const problems: string[] = [];
    const plan = await planService(manager([task, launcher!], present(row.live, { host: "ok" })), service, configDigest, install, false, problems);
    assert.deepEqual({ edit: row.edit, refused: problems.map(problem => problem.startsWith(`service-modified ${name} `)), operation: plan?.operation, changed: plan?.changed },
      { edit: row.edit, refused: row.refused ? [true] : [], operation: row.refused ? undefined : "replace", changed: row.refused ? undefined : ["definition"] });
  }
});

/** The member's task scheduler, with every present task answering the given host health reading once `reading()` is true. */
function readingHealth(context: MemberInstallContext, health: AssetHealth, reading: () => boolean): MemberInstallContext {
  const inner = context.member!.manager!;
  const manager: ServiceManager = { ...inner, inspect: async (value) => {
    const inspected = await inner.inspect(value);
    return inspected.status === "present" && reading() ? { ...inspected, assetHealth: health } : inspected;
  } };
  return { ...context, member: { ...context.member, manager } };
}

void test("a Windows member's service check is done only while its tasks read healthy", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const fixture = await memberFixture("darwin");
  try {
    const windows = await windowsMember(fixture);
    fixture.control.admission = { kind: "admitted", nodeId: "member-node" };
    const installed = await runInstall(memberRequest, windows.context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const signal = new AbortController().signal;
    assert.equal((await checkSetupMember(memberRequest, windows.context, signal)).state, "done-and-ours", "the installed member with healthy tasks");
    for (const [label, health] of BAD_HEALTH) {
      if (health === undefined) continue;
      assert.equal((await checkSetupMember(memberRequest, readingHealth(windows.context, health, () => true), signal)).state, "absent", `a previous action that carries a ${label} host reading`);
      // The admission read comes after the services are planned and before they are checked, so the plan sees a healthy task and only the check sees the bad one.
      let planned = false;
      Object.defineProperty(fixture.control, "admission", { configurable: true, get: () => { planned = true; return { kind: "admitted", nodeId: "member-node" }; } });
      assert.equal((await checkSetupMember(memberRequest, readingHealth(windows.context, health, () => planned), signal)).state, "absent", `a ${label} reading that appears after planning`);
      Object.defineProperty(fixture.control, "admission", { configurable: true, writable: true, value: { kind: "admitted", nodeId: "member-node" } });
    }
  } finally { await fixture.close(); }
});

/** A live sidecar that serves the web build and the host feed, so only the services decide the readiness. */
async function withReadySidecar(signal: AbortSignal, body: (config: CairnConfig, root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cai3085-ready-"));
  const server = createServer((request, response) => response.end(request.url === "/" ? "<html>ready</html>" : '{"accessVerification":"local"}'));
  const sockets = new WebSocketServer({ server });
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const raw = buildHostInstallConfig({ nodeId: "smoke-host", browserOrigin: `https://${["browser", "example", "test"].join(".")}`, uplinkHostname: ["uplink", "example", "test"].join("."), tunnelName: "cairn", reviewResearchHostNodeId: "host", environment: { HOME: root }, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: ["cairn", "connector"].join(".") });
    const config = configSchema.parse({ ...raw, sidecar: { ...raw.sidecar, port: address.port, webBuildDirectory: root, authToken: "cai3085-readiness-token" } });
    await writeFile(join(root, "index.html"), "<html>ready</html>");
    const frames = JSON.parse(await readFile(new URL("fixtures/host-feed/available.json", import.meta.url), "utf8")) as unknown[];
    sockets.on("connection", (socket) => socket.on("message", (bytes) => {
      const message = parseClientMessage(JSON.parse(Array.isArray(bytes) ? Buffer.concat(bytes).toString("utf8") : bytes instanceof ArrayBuffer ? Buffer.from(bytes).toString("utf8") : bytes.toString("utf8")));
      if (message.type === "hello") socket.send(JSON.stringify({ type: "hello.ack", requestId: message.requestId, protocolVersion: PROTOCOL_VERSION_MAX, protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, ownerId: randomUUID(), capabilities: [] }));
      if (message.type === "agent.feed.subscribe") socket.send(JSON.stringify(frames[0]));
    }));
    await body(config, root);
  } finally {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((settle) => sockets.close(() => settle()));
    if (server.listening) await new Promise<void>((settle, reject) => server.close((error) => error === undefined ? settle() : reject(error)));
    await rm(root, { recursive: true, force: true });
  }
}

void test("host readiness waits on a bad host file and names the service", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async (context) => {
  await withReadySidecar(context.signal, async (config, root) => {
    for (const [label, definitions, health, healthy] of WORLDS) {
      // The ceiling fires only once the sidecar side has answered, so the services alone decide the outcome.
      let feedSeen = false;
      let retries = 0;
      const readinessClock = new SteppedAdmissionClock();
      const result = await checkHostReadiness({ config, manager: manager(definitions, present(definitions, health)), agentKinds: ["claude", "codex"],
        // The interval spec reads the same task, so a healthy world has nothing missing.
        services: [spec(), spec({ kind: "every", intervalSeconds: 60 })], logDirectory: root, print: () => {}, clock: readinessClock,
        onFeedStatus: () => { feedSeen = true; },
        waitForRetry: async () => { retries += 1; await new Promise<void>((resolve) => setImmediate(resolve)); if (feedSeen && retries >= 2) readinessClock.step(HOST_INSTALL_READINESS_CEILING_MILLISECONDS); } });
      if (healthy) {
        assert.deepEqual(result, { ready: true }, label);
        assert.equal(retries, 0, `${label}: a healthy task is not waited on`);
      } else {
        assert.equal(result.ready, false, label);
        if (!result.ready) assert.match(result.reason, new RegExp(`required services not running: ${TASK_NAME}`, "u"), label);
      }
    }
  });
});
