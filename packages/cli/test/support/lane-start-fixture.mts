import { privateTempDirectory } from "../../../../test-support/private-directory.mts";
import assert from "node:assert/strict";
import { SteppedAdmissionClock } from "../member-install-fixture.mts";
import { spawn } from "node:child_process";
import { once } from "node:events";
import os from "node:os";
import { syncBuiltinESMExports } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import { chmod, copyFile, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { AgentFeedStatusMessage, AgentStateMessage } from "@cairn/contract";
import { buildInstallConfig } from "@cairn/contract/install-config";
import { resolveConfigFilePath, resolveSpawnRelaySocketPath } from "@cairn/contract/config";
import { machineSubprotocols, type SpawnRelayReply, type SpawnRelayRequest } from "@cairn/contract/fleet";
import { startSpawnRelayListener, loadSpawnRelayKey, nodeLockPath } from "@cairn/connector";
import { secureWindowsDirectories, withSharedPowerShell } from "@cairn/host-service";
import { after, before } from "node:test";
import { openLaneStartJournal } from "../../src/lane-start-journal.ts";
import { runLaneStartCommand } from "../../src/lane-start.ts";
import { runLaneStartsCommand } from "../../src/lane-starts.ts";
import { startFakePlane, type FakePlaneOptions } from "./setup-plane.mts";

export const pins = { model: "gpt-test", effort: "high" } as const;
export const flags = ["start", "worker", "--machine", "member", "--kind", "codex", "--cwd", "C:\\work", "--model", pins.model, "--effort", pins.effort, "--brief", "brief.md"];
export const managed = ["--managed", "--parent", "crew-orch", "--ticket", "CAI-4200"];
export const MANAGED_TICKET_REFUSAL = "--managed takes CAI tickets only; use --parent without --managed for other teams";
export const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: "a".repeat(64) };

async function writeLaneStartConfig(root: string, environment: NodeJS.ProcessEnv, planeUrl: string) {
  const config = buildInstallConfig({ role: "member", nodeId: "host", uplinkUrl: new URL("/connector", planeUrl).href, environment });
  assert.ok(config.connector);
  const credentialPath = config.connector.uplink.credentialPath;
  const stateRoot = config.connector.paths.stateRoot;
  const configPath = resolveConfigFilePath(environment);
  await mkdir(join(root, "state", "cairn", "credentials"), { recursive: true, mode: 0o700 });
  await mkdir(stateRoot, { recursive: true, mode: 0o700 });
  await chmod(stateRoot, 0o700);
  if (process.platform === "win32") await secureWindowsDirectories([stateRoot, dirname(credentialPath)]);
  await mkdir(join(root, "config", "cairn"), { recursive: true });
  await writeFile(credentialPath, JSON.stringify({ nodeId: "host", secret: "PRIVATE-CREDENTIAL-CANARY" }), { mode: 0o600 });
  await writeFile(configPath, JSON.stringify({ ...config, fleet: { reviewResearchHostNodeId: "host" } }));
  return { config, configPath, credentialPath, stateRoot };
}

/** A member config, fake plane and spawn relay listener; `hooks` holds what each case swaps between runs. */
export async function startLaneStartFixture(planeOptions: Pick<FakePlaneOptions, "startManagement"> = {}) {
  const root = await realpath(await privateTempDirectory(join(process.platform === "darwin" ? "/tmp" : tmpdir(), "c2834-")));
  const cleanups: (() => Promise<unknown>)[] = [() => rm(root, { recursive: true, force: true })];
  const close = async () => {
    const failures: unknown[] = [];
    for (const cleanup of cleanups.splice(0).reverse()) {
      try { await cleanup(); } catch (error) { failures.push(error); }
    }
    if (failures.length > 0) throw new AggregateError(failures, "lane-start fixture cleanup failed");
  };
  const environment: NodeJS.ProcessEnv = { ...process.env, HOME: root, XDG_CONFIG_HOME: join(root, "config"), XDG_STATE_HOME: join(root, "state") };
  delete environment.HERDR_PANE_ID;
  // Every start asks the installed lane checker, so no case may see the developer's own agent-config.
  const machineUserInfo = os.userInfo;
  os.userInfo = (() => ({ ...machineUserInfo(), homedir: root })) as typeof os.userInfo;
  syncBuiltinESMExports();
  cleanups.push(() => { os.userInfo = machineUserInfo; syncBuiltinESMExports(); return Promise.resolve(); });
  const state = { type: "agent.state", state: "waiting", sessionId: "session", questionId: null, parentAgentId: null } as const;
  const parent = { ...state, nodeId: "host", name: "crew-orch", paneId: "p-orch", agentId: "parent", occurrenceId: "parent-occurrence" };
  const alternate = { ...parent, name: "another-orch", agentId: "other-parent", occurrenceId: "other-parent-occurrence" };
  const agents: AgentStateMessage[] = [parent, alternate];
  const facts = { relay: 1 as const, nodeId: "member", agentId: "cairn-agent", occurrenceId: "occurrence", paneId: "w1:p1" };
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const hooks = {
    reply: { ...facts, outcome: "started" } as SpawnRelayReply,
    onRelay: (): void => { clock.step(2_100); assert.match(progress.join(""), /starting lane \(2s\)/u); },
    fenceSettled: false,
    resumeNotice: undefined as "launch-settings-unavailable" | undefined,
    onFenceRead: (): void => undefined,
    refuseFeed: false,
    unauthorized: false,
    canarySupported: true,
  };
  try {
    const statuses: AgentFeedStatusMessage[] = ["host", "member"].map(nodeId => ({ type: "agent.feed.status", nodeId, status: "feed-available" }));
    const plane = await startFakePlane({ statuses, agents, feedError: () => hooks.refuseFeed, unauthorized: () => hooks.unauthorized,
      protocols: machineSubprotocols("PRIVATE-CREDENTIAL-CANARY"), ...planeOptions });
    cleanups.push(() => plane.close());
    const { config, configPath, credentialPath, stateRoot } = await writeLaneStartConfig(root, environment, plane.endpoint.url);
    const briefPath = join(root, "brief.md");
    const brief = "PRIVATE-BRIEF-CANARY";
    await writeFile(briefPath, brief);
    const args = flags.map(value => value === "brief.md" ? briefPath : value);
    const requests: SpawnRelayRequest[] = [];
    const key = await loadSpawnRelayKey(credentialPath, stateRoot);
    const resumes: unknown[] = [];
    const listener = await startSpawnRelayListener({ socketPath: resolveSpawnRelaySocketPath(stateRoot), privateWindowsPipe: {},
      key, relay: request => { requests.push(request); hooks.onRelay(); return Promise.resolve(hooks.reply); },
      startOnlyReady: () => hooks.canarySupported ? "ready" : "start-only-unsupported",
      resumeInPane: target => {
        resumes.push(target);
        return Promise.resolve(hooks.resumeNotice);
      },
      resumeReady: () => { hooks.onFenceRead(); return hooks.fenceSettled; },
    });
    cleanups.push(() => listener.close());
    const output: string[] = [];
    const warnings: string[] = [];
    const options = { environment, clock, checkPane: () => Promise.resolve(undefined), progress: { isTerminal: true, write: (text: string) => progress.push(text) },
      print: (line: string) => output.push(line), warn: (line: string) => warnings.push(line) };
    const accountHome = join(root, "account-home.mts");
    await writeFile(accountHome, `import os from "node:os"; import { syncBuiltinESMExports } from "node:module";\nos.userInfo = () => ({ homedir: ${JSON.stringify(root)} }); syncBuiltinESMExports();\n`);
    const runCli = async (extra: string[], command = args) => {
      const child = spawn(process.execPath, ["--import", pathToFileURL(accountHome).href, fileURLToPath(new URL("../../src/bin.ts", import.meta.url)), "lane", ...command, ...extra], { env: environment, windowsHide: true });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += String(chunk); });
      child.stderr.on("data", chunk => { stderr += String(chunk); });
      const [exit] = await once(child, "close") as [number | null];
      return { exit, stdout, stderr };
    };
    // Calls the command `cairn lane` dispatches to, with what a launch would give it: its own environment copy,
    // the fixture's account home, the system clock and non-terminal progress on stderr.
    const callCli = async (extra: string[], command = args) => {
      let stdout = "", stderr = "";
      // A launch has a start time of its own, after every earlier start settled; the next millisecond guarantees that here.
      const invokedAt = Math.floor(performance.timeOrigin + performance.now()) + 1;
      const commandOptions = { invokedAt, environment: { ...environment }, checkPane: options.checkPane, heartbeat: true, signal: new AbortController().signal,
        progress: { isTerminal: false, write: (text: string) => { stderr += text; } },
        print: (line: string) => { stdout += `${line}\n`; }, warn: (line: string) => { stderr += `${line}\n`; } };
      const [first, ...rest] = [...command, ...extra];
      const accountUserInfo = os.userInfo;
      os.userInfo = (() => ({ ...accountUserInfo(), homedir: root })) as typeof os.userInfo;
      syncBuiltinESMExports();
      try {
        const exit: number | null = first === "starts" ? await runLaneStartsCommand(rest, commandOptions)
          : await runLaneStartCommand([...command, ...extra], commandOptions);
        return { exit, stdout, stderr };
      } finally { os.userInfo = accountUserInfo; syncBuiltinESMExports(); }
    };
    const tooling = join(root, "Developer", "agent-config", "codex", "cairn-tooling");
    const cacheKey = createHash("sha256").update(basename(nodeLockPath(stateRoot, "host"))).digest("hex");
    const cache = join(stateRoot, "agent-profiles", cacheKey);
    const rules = "rules\n";
    const publishProfile = (revision: string, contents = [rules]) => writeFile(join(cache, "current.json"), JSON.stringify({
      desired: { outcome: "desired", identity: { ...identity, revision }, manifest: { version: 1,
        entries: contents.map(content => ({ path: "AGENTS.md", sha256: createHash("sha256").update(content).digest("hex") })) } }, contents,
    }));
    const placementOffer = (startId: string) => ({ startId, kind: "codex" as const, nodeId: facts.nodeId,
      route: { label: "Own login", revision: "f".repeat(64) } });
    const lastPlacement = () => {
      const request = requests.at(-1);
      assert.ok(request && "placement" in request);
      return request;
    };
    return {
      root, environment, state, parent, alternate, agents, statuses, facts, clock, progress, hooks, plane, config, configPath, credentialPath,
      stateRoot, brief, briefPath, args, requests, key, resumes, resumeSessionId: randomUUID(), output, warnings, options, runCli, callCli,
      tooling, cache, publishProfile, placementOffer, lastPlacement, close,
    };
  } catch (error) {
    await close().catch((cleanupError: unknown) => { throw new AggregateError([error, cleanupError], "lane-start fixture setup and cleanup failed"); });
    throw error;
  }
}

export type LaneStartFixture = Awaited<ReturnType<typeof startLaneStartFixture>>;

/** One fixture shared by a file's top-level cases; the getter throws if setup never finished. */
export function laneStartFixtureHooks(prepare?: (fixture: LaneStartFixture) => Promise<void>): () => LaneStartFixture {
  let fixture: LaneStartFixture | undefined;
  before(() => withSharedPowerShell(async () => {
    fixture = await startLaneStartFixture();
    await prepare?.(fixture);
  }));
  after(() => fixture?.close());
  return () => {
    if (fixture === undefined) throw new Error("lane-start fixture setup did not finish");
    return fixture;
  };
}

/**
 * A `herdr` that answers `agent get w1:p9` with CAIRN_TEST_PARENT_REPLY on every platform: a copy of node,
 * whose preload replies before node reads "agent" as a script. Returns the environment that finds it.
 */
export async function installFakeHerdr(root: string): Promise<NodeJS.ProcessEnv> {
  const directory = join(root, "fake-herdr");
  await mkdir(directory, { recursive: true });
  await copyFile(process.execPath, join(directory, process.platform === "win32" ? "herdr.exe" : "herdr"));
  const preload = join(directory, "reply.mjs");
  await writeFile(preload, `import { basename } from "node:path";
if (/^herdr(\\.exe)?$/.test(basename(process.execPath))) {
  const asked = JSON.stringify([basename(process.argv[1] ?? ""), ...process.argv.slice(2)]);
  if (asked !== '["agent","get","w1:p9"]') process.exit(2);
  process.stdout.write(process.env.CAIRN_TEST_PARENT_REPLY ?? "");
  process.exit(0);
}
`);
  return { HERDR_PANE_ID: "w1:p9", PATH: directory, NODE_OPTIONS: `--import=${pathToFileURL(preload).href}` };
}

/** Installs the approval checker that the managed-approval case builds step by step. */
export async function writeApprovalChecker(fixture: LaneStartFixture) {
  await mkdir(fixture.tooling, { recursive: true });
  await writeFile(join(fixture.tooling, "lane-ticket-check.mts"), "");
  await writeFile(join(fixture.tooling, "run.mts"), 'import { writeFileSync } from "node:fs";\n'
    + 'if (process.env.CAIRN_TEST_APPROVAL_ARGV !== undefined) writeFileSync(process.env.CAIRN_TEST_APPROVAL_ARGV, JSON.stringify(process.argv.slice(2)));\n'
    + 'process.stderr.write(process.env.CAIRN_TEST_APPROVAL_STDERR ?? "");\n'
    + 'const answer = process.argv.includes("--ticket") ? process.env.CAIRN_TEST_APPROVAL : "start approved\\n";\n'
    + 'if (answer === undefined) process.exitCode = 1; else process.stdout.write(answer);\n');
  fixture.environment.CAIRN_TEST_APPROVAL = "CAI-4200 approved\n";
}

/** The state a managed start meets after "managed starts report only observed grouping and brief delivery": approval, a verified profile and a moved HOME. */
export async function prepareManagedStarts(fixture: LaneStartFixture) {
  await writeApprovalChecker(fixture);
  await mkdir(fixture.cache, { recursive: true });
  await fixture.publishProfile(identity.revision);
  fixture.environment.HOME = join(fixture.root, "other-home");
}

export type RecordedGroupingMode = "grouped" | "unpinned" | "read-rejected" | "read-message" | "ungrouped"
  | "assigned-leader" | "assigned-elsewhere" | "unreadable" | "child-flag-receipt" | "child-flag-legacy"
  | "retry-receipt" | "retry-legacy";

export async function assertRecordedGrouping(fixture: LaneStartFixture, mode: RecordedGroupingMode, via: "runCli" | "callCli" = "callCli") {
  const { parent, alternate, state, facts, args, requests, agents, plane, hooks, lastPlacement, placementOffer, stateRoot, resumeSessionId } = fixture;
  const start = fixture[via];
  const leader = { ...parent, nodeId: "third", sessionId: "leader-session", agentKind: "codex" as const,
    parentRef: { kind: "name", node: alternate.nodeId, value: alternate.name } as const };
  const elsewhere = { ...alternate, sessionId: "elsewhere-session", agentKind: "codex" as const };
  const lane = { ...alternate, name: "plain-lane", agentId: "named-lane", occurrenceId: "named-lane-occurrence",
    paneId: "named-lane-pane", ...(mode === "unpinned" ? { parentLinksUnavailable: true } : {}), parentRef: { kind: "name", node: leader.nodeId, value: leader.name } as const };
  const before = requests.length;
  const candidate = [...flags.slice(0, 1), `test-${mode}`, ...args.slice(2)];
  const assignedElsewhere = mode === "assigned-elsewhere" || mode === "unreadable";
  const resumed = mode === "assigned-leader" || assignedElsewhere;
  const assigned = assignedElsewhere ? elsewhere : leader;
  const parentRef = resumed ? { kind: "session", node: assigned.nodeId, value: JSON.stringify(["codex", assigned.sessionId]) } as const : lane.parentRef;
  const grouped = mode !== "ungrouped";
  const readFailure = mode === "read-rejected" ? "lane-placement-unexpected-node"
    : mode === "read-message" ? "Previous result unavailable"
    : mode === "unreadable" ? "machine-not-connected" : undefined;
  const retry = mode === "retry-receipt" || mode === "retry-legacy";
  function recordedGroupingReply(count: number): SpawnRelayReply {
    const { placement } = lastPlacement();
    if (count === 1) return { relay: 1, outcome: "placement", status: "confirm", offer: placementOffer(placement.startId),
      ...(resumed ? { resumeOfferProof: "a".repeat(64) } : {}) };
    if (count === 2) return { ...facts, outcome: "started" };
    if (mode === "unreadable") return { relay: 1, outcome: "refused", code: "machine-not-connected" };
    if (readFailure !== undefined) return { relay: 1, outcome: "placement", status: "replay", ...(mode === "read-rejected"
      ? { nodeId: "wrong-node" } : { message: readFailure }) };
    if (retry && count === 3) return { relay: 1, outcome: "placement", status: "replay", message: "Previous result unavailable" };
    if (mode === "child-flag-legacy" || mode === "retry-legacy") return { relay: 1, outcome: "placement", status: "replay" };
    return { relay: 1, outcome: "placement", status: "replay", result: {
      nodeId: facts.nodeId, paneId: facts.paneId, occurrenceId: facts.occurrenceId, agentId: "terminal",
      cairnAgentId: facts.agentId, name: lastPlacement().name, sessionId: null,
      groupingStatus: grouped ? "grouped" : "ungrouped", parentAgentId: grouped ? leader.agentId : null,
      ...(grouped ? { parentRef: lane.parentRef } : {}),
    } };
  }
  const beforeRoster = agents.length;
  agents.push(lane, ...(mode === "unpinned" ? [] : [leader]), elsewhere);
  try {
    hooks.onRelay = () => {
      const count = requests.length - before;
      hooks.reply = recordedGroupingReply(count);
      if (count !== 2) return;
      if (grouped) plane.broadcast({ ...state, ...facts, name: lastPlacement().name, cairnAgentIdStatus: "bound",
        cairnAgentId: facts.agentId, parentRef,
        ...(mode === "child-flag-receipt" || mode === "child-flag-legacy" ? { parentLinksUnavailable: true } : {}) });
      if (mode === "unpinned") plane.broadcast(leader);
      if (mode === "unpinned" || mode === "assigned-elsewhere" || mode.startsWith("child-flag-")) plane.closePeers();
    };
    const options = managed.map(value => value === "crew-orch" ? lane.name : value);
    const result = await start(resumed ? [...options, "--resume", resumeSessionId] : options, candidate);
    assert.equal(requests.length, before + (readFailure !== undefined || retry ? 4 : 3));
    if (readFailure !== undefined || retry) assert.deepEqual(requests[before + 3], requests[before]);
    assert.deepEqual(requests[before + 2], requests[before]);
    if (mode === "assigned-elsewhere" || mode === "child-flag-legacy" || readFailure !== undefined) {
      assert.equal(result.exit, 1, result.stdout);
      if (readFailure !== undefined) assert.ok(result.stderr.includes(`cairn: grouping reread failed: ${readFailure}`), result.stderr);
      assert.match(result.stderr, /grouping unconfirmed[\s\S]*cairn: do not retry/u);
    } else if (grouped) {
      assert.equal(result.exit, 0, result.stderr);
      assert.doesNotMatch(result.stderr, /grouping reread failed/u);
      assert.match(result.stdout, /under crew-orch on third \(leader of plain-lane\)/u);
    } else {
      assert.equal(result.exit, 1);
      assert.match(result.stdout, /started, not grouped.*test-ungrouped-cai-4200 on member in w1:p1/u);
      assert.match(result.stderr, /do not retry/u);
      assert.doesNotMatch(result.stderr, /grouping unconfirmed/u);
      const journal = openLaneStartJournal(stateRoot, "host", lastPlacement(), "CAI-4200", Number.MAX_SAFE_INTEGER);
      try { assert.equal(journal.saved, undefined); } finally { journal.close(); }
    }
  } finally { agents.splice(beforeRoster); }
}
