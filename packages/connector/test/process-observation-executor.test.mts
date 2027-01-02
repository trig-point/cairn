import { GEMINI_GATEWAY_ROUTE_LABEL } from "@cairn/contract/fleet";
import { LaunchRouteTable } from "../src/launch-routes.ts";
import { AGENT_SWITCH_REFUSALS } from "@cairn/contract/fleet";
import { SessionListRefusal } from "../src/sessions/types.ts";
import { SWITCH_ASKS_ABOUT_BACKGROUND_WORK } from "@cairn/contract";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { link, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { syncBuiltinESMExports } from "node:module";
import { promises as fsPromises } from "node:fs";
import test from "node:test";
import { herdrSessionSourceFor } from "@cairn/contract";
import { Deadline, HerdrDaemonResponseError, type DaemonRequestOptions } from "@cairn/herdr-client";
import { runScript, withSharedPowerShell } from "@cairn/host-service";
import {
  parseConnectorFrame,
  parseSidecarFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type ReReadProcessRow,
  type RawAgentSnapshot,
} from "@cairn/contract/fleet";
import {
  ActionExecutor,
  type ActionControlLink,
  type ActionDaemonRequestClient,
  type ActionTimer,
  type ProcessTablePort,
} from "../src/actions/executor.ts";
import { SWITCH_STOP_DEADLINE_MS } from "../src/agent-switch-action.ts";
import { StartAttempts } from "../src/actions/start-attempts.ts";
import { UnroutedGemini, WINDOWS_GEMINI_LIST_PROOF_MS } from "../src/actions/unrouted-gemini.ts";
import { createAgentIdentities } from "../src/agent-identity-runtime.ts";
import { readAgentIdentities, recordAgentIdentity, saveAgentSwitch, updateAgentSwitch } from "../src/agent-identities.ts";
import { AgentProcessReader, type ProcessReadBounds } from "../src/agent-process-reader.ts";
import { isMarkedGeminiAgent, windowsHerdrIdentity } from "../src/gemini-agent-proof.ts";
import { takeGeminiArguments } from "../src/gemini-launch-claim.ts";
import { runGeminiStarter } from "../src/gemini-starter.ts";
import { expireGeminiLaunches, prepareGeminiWindowsLauncher } from "../src/gemini-windows-launcher.ts";
import { geminiChildEnvironment, type GeminiChildEnvironment } from "../src/gemini-launch-env.ts";
import type { LaunchMarker } from "../src/managed-pane-launch.ts";
import type { ProcessTableRead, ProcessTableRow } from "../src/process-table.ts";
import { readWindowsProcessStatuses, type WindowsStatusRead } from "../src/windows-process-end.ts";
import { seedCodexTrust } from "../src/trust/codex-trust.ts";
import { ManualTimer } from "./support/manual-timer.mts";
import { expectedGetterRows, statusScriptWithUncertainGetters } from "./support/windows-status-fixture.mts";
import { CONNECTOR_TEST_HANG_CEILING_MILLISECONDS } from "./support/await-with-deadline.mts";

const NODE_ID = "node-a";

/** The Mac Claude install path, taken from the committed capture rather than written out here. */
const MAC_CLAUDE_ARGV = (JSON.parse(readFileSync(new URL("./fixtures/process-info-mac-claude-cli.json", import.meta.url), "utf8")) as {
  result: { process_info: { foreground_processes: Array<{ pid: number; argv: string[] }> } };
}).result.process_info.foreground_processes.find((process) => process.pid === 45428)?.argv ?? [];

type HeldCall = Readonly<{
  method: string;
  options: DaemonRequestOptions;
  resolve(result: Readonly<Record<string, unknown>>): void;
  reject(error: Error): void;
}>;

/** Every daemon call is admitted at once and held until the test answers it. */
class HeldDaemonClient implements ActionDaemonRequestClient {
  public readonly calls: HeldCall[] = [];

  public request(
    _nodeId: string,
    method: string,
    _params: Readonly<Record<string, unknown>>,
    _expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<Readonly<Record<string, unknown>>> {
    const { promise, resolve, reject } = Promise.withResolvers<Readonly<Record<string, unknown>>>();
    const write = (): void => {
      const verdict = options.admission?.admit();
      if (verdict !== undefined && verdict.kind !== "ok") {
        reject(new Error(`admission refused: ${verdict.kind}`));
        return;
      }
      options.onAdmitted?.(7);
      this.calls.push({ method, options, resolve, reject });
    };
    // As the real client does, nothing is written until the last check passes.
    if (options.beforeWrite === undefined) write();
    else void options.beforeWrite().then(write, reject);
    return promise;
  }
}

class StepClock {
  public nowMs = 0;
  private readonly timers: Array<{ dueMs: number; callback: () => void; cancelled: boolean }> = [];
  public readonly clock = (): number => this.nowMs;
  public readonly timer: ActionTimer = (callback, delayMs) => {
    const entry = { dueMs: this.nowMs + delayMs, callback, cancelled: false };
    this.timers.push(entry);
    return () => {
      entry.cancelled = true;
    };
  };

  public advance(milliseconds: number): void {
    this.nowMs += milliseconds;
    for (const entry of this.timers) {
      if (!entry.cancelled && entry.dueMs <= this.nowMs) {
        entry.cancelled = true;
        entry.callback();
      }
    }
  }
}

type TableRead = Readonly<{ timeoutMs: number; resolve(read: ProcessTableRead): void }>;
type StatusRead = Readonly<{ pids: readonly number[]; signal: AbortSignal; resolve(read: WindowsStatusRead): void }>;

function world(options: Readonly<{
  maxOutstandingActions?: number;
  maxObservationActions?: number;
  processTable?: boolean;
  wallClockIso?: string;
  wallClock?: () => Date;
  windows?: boolean;
  onReply?: (reply: ConnectorActionReplyFrame) => void;
  startAttempts?: StartAttempts;
}> = {}) {
  const client = new HeldDaemonClient();
  const clock = new StepClock();
  const replies: ConnectorActionReplyFrame[] = [];
  const tableReads: TableRead[] = [];
  const statusReads: StatusRead[] = [];
  const ended: Readonly<{ pid: number; startedAtMs: number }>[] = [];
  const diagnostics: string[] = [];
  const link = {
    send: (text: string) => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") {
        replies.push(frame);
        options.onReply?.(frame);
      }
    },
  };
  const holdRead: NonNullable<ProcessTablePort["read"]> = (timeoutMs) => {
    const { promise, resolve } = Promise.withResolvers<ProcessTableRead>();
    tableReads.push({ timeoutMs, resolve });
    return promise;
  };
  const processTable: ProcessTablePort = {
    platform: options.windows === true ? "windows" : "posix",
    identityPlatform: options.windows === true ? "windows" : "mac",
    maxBufferBytes: 1_000_000,
    read: holdRead,
    readStatuses: (pids, signal) => {
      const { promise, resolve } = Promise.withResolvers<WindowsStatusRead>();
      statusReads.push({ pids, signal, resolve });
      return promise;
    },
  };
  const executor = new ActionExecutor({
    ...(options.startAttempts === undefined ? {} : { startAttempts: options.startAttempts }),
    nodeId: NODE_ID,
    client,
    maxBudgetMilliseconds: 10_000,
    maxOutstandingActions: options.maxOutstandingActions ?? 4,
    ...(options.maxObservationActions === undefined ? {} : { maxObservationActions: options.maxObservationActions }),
    ...(options.processTable === false ? {} : { processTable }),
    endProcesses: (targets) => { ended.push(...targets); return Promise.resolve({ ended: targets.map((target) => target.pid), failures: [] }); },
    isCurrentLink: (candidate) => candidate === link,
    clock: clock.clock,
    timer: clock.timer,
    wallClock: options.wallClock ?? (() => new Date(options.wallClockIso ?? "2026-09-27T21:00:00.000Z")),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { client, clock, replies, tableReads, statusReads, link, executor, ended, diagnostics };
}

let requestCounter = 0;

function request(action: ConnectorActionRequestFrame["action"], payload: unknown, budgetMs = 2_000): ConnectorActionRequestFrame {
  requestCounter += 1;
  return {
    type: "connector.action.request",
    requestId: `request-${String(requestCounter)}`,
    nodeId: NODE_ID,
    budgetMs,
    fence: 1,
    daemonGeneration: 7,
    action,
    payload,
  } as ConnectorActionRequestFrame;
}

const captureRequest = (budgetMs = 2_000): ConnectorActionRequestFrame =>
  request("pane.processes", { paneId: "w1:p1", agentKind: "claude", maxProcesses: 16 }, budgetMs);

function row(pid: number, parentPid: number, basename: string, startedAtMs = pid * 1_000): ProcessTableRow {
  return { kind: "valid", pid, parentPid, startedAtMs, state: "S", basename };
}

const tableOk = (rows: readonly ProcessTableRow[]): ProcessTableRead => ({ kind: "ok", rows, durationMs: 40 });

async function turns(count = 5): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    await Promise.resolve();
  }
}

/** As Claude 2.1.358 asked on Windows, with its own marker on the given line. */
function backgroundWork(marked: "1" | "2"): string {
  const option = (number: string, words: string) => `${number === marked ? "  ❯ " : "    "}${number}. ${words}`;
  return ["──────────────", "  Background work is running", "  The following will stop when you exit:", "",
    "  scheduled task · every day at 3:07 AM · say lor-task-one", "", option("1", "Exit and stop tasks"),
    option("2", "Move to background and exit"), option("3", "Stay"), "", "  enter to confirm · esc to cancel"].join("\n");
}

/** What the pane shows, going by how many keys went into it. */
function switchScreen(keys: number, { typed, lostKeys, after }: Readonly<{ typed?: string; lostKeys?: boolean; after?: string }>) {
  if (keys >= 2 && after === "background work") return Promise.resolve({ read: { text: backgroundWork("1") } });
  if (keys >= 2 && after === "quoted above") {
    return Promise.resolve({ read: { text: `  ❯ 1. Exit and stop tasks\n${backgroundWork("2")}` } });
  }
  if (keys >= 2 && after === "another option") return Promise.resolve({ read: { text: backgroundWork("2") } });
  if (keys >= 2 && after === "quoted") {
    return Promise.resolve({ read: { text: `${backgroundWork("1")}\n──────────────\n❯\u00a0a draft\n──────────────` } });
  }
  if (keys >= 2 && after === "read fails") return Promise.reject(new Error("no reply"));
  if (keys >= 2 && after === "menu open") return Promise.resolve({ read: { text: "Select model\n❯ 1. Opus\n  2. Sonnet\nEsc to cancel" } });
  const hint = keys === 1 && lostKeys !== true ? "\n  ctrl+c again to exit" : "";
  return Promise.resolve({ read: { text: `──────────────\n❯${keys > 0 ? typed ?? "" : ""}\n──────────────${hint}` } });
}

/** The offered route under a revision of its own, as after the connector started again. */
function offeredRoute(label: string | undefined) {
  if (label === undefined) return {};
  return { switchRoute: () => ({ managed: { label, revision: "f".repeat(64) }, current: { route: "configured" as const, label } }) };
}

function codexRouteOption(route: "configured" | undefined) {
  return route === undefined ? {} : { switchRoute: (kind: "claude" | "codex") => ({
    managed: undefined, current: kind === "codex" ? { route, label: "New Codex route" } : undefined,
  }) };
}

/** agy's screen: the box holds what was sent, and its slash menu may stand under it. */
function agyScreen(agy: Readonly<{ box?: string; menu?: true; emptiesOnEnter?: true; asking?: true; busyAfterSave?: "task" | "working" }>,
  sent: readonly string[], keys: readonly string[], saved: boolean): string {
  if (agy.asking === true) return "Requesting permission for:\n   ping\nRun this command?\n> 1. Yes, run command\n  4. No, cancel";
  const rule = "─".repeat(40);
  const typed = sent.length > 0 && !(agy.emptiesOnEnter === true && keys.length > 0);
  const box = typed ? ` ${agy.box ?? sent[0]!}` : "";
  const below = agy.menu === true && sent.length > 0 ? ["> /exit              Exit the CLI",
    "  /explain-adjacent  Explain a new field to an expert", "", "  ↑/↓ Navigate · enter Select · tab Complete",
    "esc to cancel  Gemini 4 Neon"].join("\n") : "? for shortcuts          Gemini 4 · high";
  const strip = saved && agy.busyAfterSave === "task" ? `  ● [06:30:07] sleep 7171 running\n${rule}\n` : "";
  return `  done\n${rule}\n>${box}\n${rule}\n${strip}${below}`;
}

/** The pane's agent as Herdr reads it back: on another conversation, or back at work, where the case says so. */
function readAgent<Listed extends Readonly<{ agent_session: object }>>(listed: Listed, moved: boolean, working: boolean) {
  const agent = moved ? { ...listed, agent_session: { ...listed.agent_session, value: "another" } } : listed;
  return working ? { ...agent, agent_status: "working" } : agent;
}

/** Codex's ruled box as 0.179.0 paints it: a grey example in the empty line, plain text once typed. */
function codexScreen({ box, asking, queued }: Readonly<{ box?: string; asking?: true; queued?: boolean }>, sent: readonly string[]): string {
  if (asking === true) return "  Allow command?\n› 1. Yes, proceed\n  Press enter to confirm or esc to cancel";
  const line = sent[0] ?? box ?? "\x1b[2mAsk Codex to do anything\x1b[0m";
  // A typed command opens its menu above the box.
  const menu = line === "/exit" ? ["› /exit  exit Codex"] : [];
  const queue = queued === true ? ["• Queued follow-up inputs", "  ↳ Next message", ""] : [];
  return [...menu, ...queue, "─".repeat(60), `\x1b[1m› \x1b[0m${line}`, "─".repeat(60), "  GPT-6-Luna low · /work"].join("\n");
}

/** The screen of an agent that is asked to leave by typing; a Claude's is scripted by its own reads. */
function typedScreen({ agy, codex }: Readonly<{ agy?: Parameters<typeof agyScreen>[0] | undefined;
  codex?: Parameters<typeof codexScreen>[0] & { speed?: { draftAfterSave?: string; queueAfterSave?: true } } }>,
  sent: readonly string[], keys: readonly string[], saved: boolean): string | undefined {
  if (agy !== undefined) return agyScreen(agy, sent, keys, saved);
  const draft = saved ? codex?.speed?.draftAfterSave : undefined;
  if (saved && codex?.speed?.queueAfterSave === true) return codexScreen({ queued: true }, sent);
  return codex === undefined ? undefined : codexScreen(draft === undefined ? codex : { box: draft }, sent);
}

function fixtureSwitchAim({ codex, agy }: NonNullable<Parameters<typeof switchEndFixture>[1]>) {
  if (codex?.speed !== undefined) return { codexSpeed: "priority" };
  if (codex?.switchTo !== undefined) return { permissionMode: codex.switchTo };
  return {
    ...(agy?.model === undefined ? { permissionMode: "default" } : { launch: { to: { model: agy.model, effort: null } } }),
    ...(codex === undefined && agy?.forRole !== true ? {} : { forRole: true as const }),
  };
}

async function switchFixtureProgram(folder: string, sessionId: string, options: Readonly<{ agy?: object; codex?: Readonly<{ bareProgram?: true; realTrust?: true }> }>) {
  const codexProgram = join(folder, "codex");
  if (options.codex?.bareProgram === true) await symlink(process.execPath, codexProgram);
  const codexHome = join(folder, ".codex");
  const config = join(codexHome, "config.toml");
  const contents = "# untouched\n";
  if (options.codex?.realTrust === true) {
    await mkdir(codexHome);
    await writeFile(config, contents);
  }
  const program = options.agy !== undefined ? "agy.exe" : options.codex !== undefined ? codexProgram : "claude.exe";
  const argv = options.codex?.bareProgram === true ? ["codex", "resume", sessionId] : [program];
  return { codexProgram, config, contents, argv };
}

async function switchEndFixture(context: test.TestContext, options: {
  platform?: NodeJS.Platform;
  /** Another Claude stands in the pane once the switch is saved. */
  replaced?: boolean;
  /** The route the switch was saved on, and the label the connector offers at the End. */
  offered?: string;
  codexRoute?: "configured";
  extraRows?: readonly ProcessTableRow[]; leaves?: boolean; typed?: string; lostKeys?: boolean;
  /** What the look after the keys meets, and a Claude that dies of the first key. */
  after?: "background work" | "another option" | "quoted" | "quoted above" | "read fails" | "fence up" | "menu open" | "other conversation"; diesAtFirstKey?: boolean; lookTakesMs?: number; alive?: () => boolean; stepped?: boolean;
  answer?: NonNullable<ConstructorParameters<typeof ActionExecutor>[0]["endProcesses"]>;
  /** A stopped switch of another conversation holds the pane, already at the save or only afterwards. */
  held?: "before the save" | "after the save";
  /** Claude's session files do not give the process, as with a folder that cannot be read. */
  sessionsUnread?: boolean;
  /** Herdr does not answer this read of the pane. */
  unread?: "pane.get" | "agent.get";
  /** An agy in the pane: what its box holds once text was sent, and whether Enter ends it. */
  agy?: { box?: string; stays?: boolean; conversation?: "not held" | "unlisted"; menu?: true; stopsUntrusted?: true | "not-applicable"; emptiesOnEnter?: true; asking?: true; gateway?: true; slowBox?: true; unlocked?: true; others?: readonly string[];
    /** A model switch to this model: agy's own list, and a task strip or a working agent once it is saved. */
    model?: string; savedModel?: string; forRole?: true; listedModels?: readonly string[]; busyAfterSave?: "task" | "working" };
  /** A Codex in the pane: the line its box holds instead of being empty, and a question over it. */
  codex?: { box?: string; asking?: true; stays?: true; bareProgram?: true; realTrust?: true;
    switchTo?: "default" | "bypass"; modeAfterSave?: "default" | "bypass" | "unread";
    speed?: { draftAfterSave?: string; queueAfterSave?: true }; refusal?: "review" | "unread" | "gateway" | "cmd" };
} = {}) {
  const folder = await mkdtemp(join(tmpdir(), "cairn-switch-end-"));
  context.after(() => rm(folder, { recursive: true, force: true }));
  const clock = new StepClock();
  clock.advance(20_000);
  const sessionId = "c0d0a14e-6c83-4ecd-9135-10f472c5874d";
  const wish = { step: "save", switchId: "switch-one", paneId: "w1:p1", terminalId: "term-1", sessionId,
    ...fixtureSwitchAim(options),
    ...(options.offered === undefined ? {} : { expectedRoute: { label: "Work route", revision: "e".repeat(64) } }) } as const;
  const listed = { agent: "claude", name: "worker", pane_id: wish.paneId, terminal_id: wish.terminalId,
    workspace_id: "w1", cwd: folder, agent_status: "idle",
    agent_session: { agent: "claude", source: "herdr:claude", kind: "id", value: sessionId },
    ...(options.agy === undefined ? {} : { agent: "agy", agent_session: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: sessionId } }),
    ...(options.codex === undefined ? {} : { agent: "codex", agent_session: { agent: "codex", source: "herdr:codex", kind: "id", value: sessionId } }) };
  const { codexProgram, config, contents, argv } = await switchFixtureProgram(folder, sessionId, options);
  const info = { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, argv }] };
  const sent: string[] = [];
  let reply = Promise.withResolvers<ConnectorActionReplyFrame>();
  const link = { send: (text: string) => {
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.action.reply") reply.resolve(frame);
  } };
  let claudePid = 11;
  let wallAheadMs = 0;
  let saveAnswered = false;
  const calls: number[][] = [];
  const reads: string[] = [];
  const keys: string[] = [];
  const diagnostics: string[] = [];
  const executor = new ActionExecutor({
    platform: options.platform ?? "win32", nodeId: NODE_ID, maxBudgetMilliseconds: 60_000, maxOutstandingActions: 1,
    isCurrentLink: (candidate) => candidate === link, clock: clock.clock, timer: clock.timer, wallClock: () => new Date(clock.nowMs + wallAheadMs),
    processAlive: () => {
      const typedTo = options.agy ?? options.codex;
      if (typedTo !== undefined) return typedTo.stays === true || !keys.includes("enter");
      if (options.leaves === true) return keys.length < 2;
      if (options.alive !== undefined) return options.alive();
      return !(options.diesAtFirstKey === true && keys.length > 0);
    },
    client: { request: (_node, method, params) => {
      reads.push(method);
      if (method === "agent.list") return Promise.resolve({ agents: [listed] });
      if (method === options.unread) return Promise.reject(new Error("no answer"));
      if (method === "agent.get") {
        return Promise.resolve({ agent: readAgent(listed, keys.length > 0 && options.after === "other conversation",
          saveAnswered && options.agy?.busyAfterSave === "working") });
      }
      if (method === "pane.get") return Promise.resolve({ pane: listed });
      if (method === "pane.send_text") {
        sent.push((params as { text: string }).text);
        return Promise.resolve({});
      }
      // Only the wall clock moves, so the waits still have time and the switch's own deadline is what has passed.
      if (method === "pane.read" && options.agy?.slowBox === true && sent.length > 0) wallAheadMs = SWITCH_STOP_DEADLINE_MS;
      const painted = method === "pane.read" ? typedScreen(options, sent, keys, saveAnswered) : undefined;
      if (painted !== undefined) return Promise.resolve({ read: { text: painted } });
      if (method === "pane.read") {
        clock.advance(2_000);
        if (keys.length >= 2) clock.advance(options.lookTakesMs ?? 0);
        return switchScreen(keys.length, options);
      }
      if (method === "pane.send_keys") {
        keys.push(String((params as { keys: string[] }).keys));
        if (options.lostKeys === true) return Promise.reject(new Error("no pane"));
        return Promise.resolve({});
      }
      assert.equal(method, "pane.process_info");
      return Promise.resolve({ process_info: claudePid === 11 ? info
        : { ...info, foreground_process_group_id: claudePid, foreground_processes: [{ pid: claudePid, argv: ["claude.exe"] }] } });
    } },
    identities: { ...createAgentIdentities({ path: join(folder, "identities.json"), herdrSession: "default",
      timer: new ManualTimer(), onDiagnostic: () => undefined, startCodexThreadServer: () => assert.fail("no Codex"),
      startMuseSessionServer: () => assert.fail("no Muse") }).port,
      codexHookTrust: (launch, args) => {
        assert.equal(launch.executable, options.codex?.bareProgram === true ? realpathSync(process.execPath) : codexProgram);
        assert.equal(launch.cwd, folder);
        assert.equal(launch.environment.CODEX_HOME, folder);
        assert.deepEqual(args, ["-c", "check_for_update_on_startup=false", "-c", "features.plugins=false",
          ...(options.codex?.switchTo === "default" ? ["--ask-for-approval", "on-request", "--sandbox", "workspace-write"]
            : options.codex?.switchTo === "bypass" ? ["--dangerously-bypass-approvals-and-sandbox"] : []),
          ...(options.codex?.speed === undefined ? [] : ["-c", "service_tier=fast"])]);
        return Promise.resolve(options.codex?.refusal === "review"
          ? { flags: [], message: "Codex hook trust: project hook needs review" }
          : options.codex?.refusal === "unread" ? { flags: [], message: "Codex hook trust: listing unread", unread: true }
            : { flags: [], message: "Codex hook trust: no hooks need review", reviewNotNeeded: true });
      },
    },
    ...(options.codex?.refusal !== "gateway" ? {} : {
      launchRoute: () => ({ accepted: false, code: "gateway-unreachable", gatewayFailure: "unavailable", reason: "model gateway unreachable" }),
    }),
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info), readStartedAtMs: () => Promise.resolve(11_000) }),
    switchClaudeSessions: () => Promise.resolve(new Map(options.sessionsUnread === true ? [] : [[11, sessionId]])),
    seedTrust: request => options.codex?.realTrust === true
      ? seedCodexTrust({ ...request, spawnRoot: dirname(folder), homeDirectory: folder })
      : Promise.resolve(options.agy?.stopsUntrusted === "not-applicable" ? "not-applicable"
        : options.agy?.stopsUntrusted === true ? "outside-spawn-root" : "already-trusted"),
    switchGeminiConversation: () => Promise.resolve(options.agy?.unlocked === true ? undefined : sessionId),
    agyProcesses: () => Promise.resolve((options.agy?.others ?? []).map((line, index) => ({ pid: 900 + index, line }))),
    ...(options.agy?.gateway === true ? { startAttempts: { geminiConversationRoute: () => "gateway", close: () => undefined } as never,
      switchGeminiRoute: () => new LaunchRouteTable(undefined).managedSelection("gemini")?.route } : {}),
    sessionLister: { find: () => options.agy?.conversation === "unlisted" ? Promise.reject(new SessionListRefusal("unread"))
      : Promise.resolve(options.agy?.conversation !== "not held"), list: () => Promise.reject(new Error("Unexpected conversation list")) },
    geminiModels: () => Promise.resolve(options.agy?.listedModels),
    ...(options.agy?.gateway !== true || (options.agy.model === undefined && options.agy.savedModel === undefined) ? {}
      : { launchRoute: (() => ({ accepted: true, flags: [], childEnv: {}, verify: () => Promise.resolve(undefined) })) as never }),
    ownSignIn: () => true, ...offeredRoute(options.offered), ...codexRouteOption(options.codexRoute),
    agentCliPresence: () => ({ claude: "present", gemini: "present", codex: "present" }),
    ...(options.codex === undefined ? {} : {
      environment: { USERPROFILE: folder, CODEX_HOME: folder },
      readSwitchProcessEnvironment: () => Promise.resolve([`HOME=${folder}`, `CODEX_HOME=${folder}`, `PATH=${folder}`]),
    }),
    codexPermissionMode: () => {
      const mode = saveAnswered && options.codex?.modeAfterSave !== undefined ? options.codex.modeAfterSave
        : options.codex?.switchTo === "default" ? "bypass" : "default";
      return Promise.resolve(mode === "unread" ? { kind: "unread" as const } : { kind: "mode" as const, mode, atMs: 11_000 });
    },
    codexSpeed: () => Promise.resolve("default"),
    processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4096,
      read: () => Promise.resolve(tableOk([row(10, 1, options.codex?.refusal === "cmd" ? "cmd.exe" : "pwsh"), row(claudePid, 10, "claude"), row(12, claudePid, "helper"), ...(options.extraRows ?? [])])) },
    endProcesses: (targets, bounds) => {
      calls.push(targets.map(({ pid }) => pid));
      if (options.answer !== undefined) return options.answer(targets, bounds);
      return Promise.resolve({ ended: [11], failures: ["12: no process"] });
    },
    onDiagnostic: (message) => diagnostics.push(message),
  });
  context.after(() => executor.stop());
  // Each wait is stepped, so the exit's time runs out without a clock.
  if (options.alive === undefined || options.stepped === true) context.mock.method(executor as unknown as { waitForLaunchPoll(): Promise<void> }, "waitForLaunchPoll", () => {
    clock.advance(1_000);
    return Promise.resolve();
  });
  if (options.after === "fence up") {
    executor.setFence({ admit: () => ({ kind: keys.length >= 2 ? "fenced" : "ok" }), outstandingChanged: () => undefined });
  }
  const ask = (payload: unknown) => {
    reply = Promise.withResolvers();
    executor.receive(request("agent.switch", payload, 60_000), link);
    return reply.promise;
  };
  const hold = async () => {
    const other = "0f7f3b54-5a52-4d4e-9d0e-3a1f6f0f2b11";
    const path = join(folder, "identities.json");
    const outcome = await saveAgentSwitch(path, { cairnAgentId: "9b0c3c3e-6c1f-4f43-9a0e-2d8a1d2f7a10", herdrSession: "default", agentKind: "claude",
      tuple: { agent: "claude", source: "herdr:claude", kind: "id", value: other },
      switch: { id: "switch-a", permissionMode: "default", state: "stopped", reason: "start-refused", sessionId: other, goneAtMs: 1,
        process: { pid: 99, startedAtMs: 1 }, deadlineAtMs: 1, home: { paneId: "w9:p9", terminalId: "term-9", cwd: folder } } });
    assert.equal(outcome.kind, "saved");
    await updateAgentSwitch(path, "switch-a", (saved) => ({ ...saved, home: { ...saved.home, paneId: wish.paneId, terminalId: wish.terminalId } }));
  };
  if (options.held === "before the save") await hold();
  if (options.agy?.savedModel !== undefined) {
    const recorded = await recordAgentIdentity(join(folder, "identities.json"), {
      cairnAgentId: "82222222-2222-4222-8222-222222222222", herdrSession: "default", lastName: listed.name, agentKind: "gemini",
      tuple: { agent: "agy", source: "herdr:antigravity_cli", kind: "id", value: sessionId },
      launchSettings: { permissionMode: "default", model: options.agy.savedModel },
    }, []);
    assert.equal(recorded.kind, "recorded");
  }
  const first = await ask(wish);
  saveAnswered = true;
  if (options.held !== "before the save" && options.codex?.refusal === undefined) assert.equal(first.outcome, "ok");
  if (options.held === "after the save") await hold();
  if (options.replaced === true) claudePid = 14;
  const saved = async () => {
    const stored = await readAgentIdentities(join(folder, "identities.json"));
    assert.ok(stored.kind === "ok");
    return stored.records.find((record) => record.switch !== undefined)?.switch;
  };
  return { executor, saved, first, end: () => ask({ step: "end", switchId: wish.switchId }),
    cancel: () => ask({ step: "cancel", switchId: wish.switchId }), saveAgain: () => ask({ ...wish, switchId: "switch-two" }),
    calls, diagnostics, reads, keys, sent, clock, config, contents };
}

// From the first key on the answer is never a refusal, and the mark keeps Cancel off until the process has had its time.
// The sweep's one start of a switch found gone is proved in restart-sweep.test.mts.
void test("an end that did not finish after a key answers unknown, and the switch then follows the process", async (context) => {
  const nothingEnded = () => Promise.resolve({ ended: [], failures: ["11: Kill failed"] });
  let alive = true;
  // Settling asks the system itself whether the process is there.
  context.mock.method(process, "kill", () => {
    if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  for (const [failure, leaves] of [[{ lookTakesMs: 6_000 }, true], [{ lookTakesMs: 6_000 }, false],
    [{ after: "read fails" }, true], [{ answer: nothingEnded }, false]] as const) {
    alive = true;
    const made = await switchEndFixture(context, { ...failure, stepped: true, alive: () => alive });
    assert.equal((await made.end()).outcome, "unknown");
    assert.equal(made.keys.length, 2);
    const marked = await made.saved();
    assert.deepEqual([marked?.state, typeof marked?.endSentAtMs], ["waiting", "number"]);
    assert.equal((await made.cancel()).outcome, "refused");
    const killed = made.calls.length;
    alive = !leaves;
    if (!leaves) made.clock.advance(SWITCH_STOP_DEADLINE_MS);
    await made.executor.settleSwitches(1, () => 1);
    await made.executor.settleSwitches(2, () => 2);
    const now = await made.saved();
    assert.deepEqual([now?.state, now?.reason, typeof now?.goneAtMs], leaves ? ["waiting", undefined, "number"] : ["closed", "not-stopped", "undefined"]);
    assert.deepEqual([made.keys.length, made.calls.length], [2, killed], "settling touches nothing");
  }
});

void test("a Mac end whose SIGTERM went out as the action's time ran out is unconfirmed, and keeps its mark", async (context) => {
  let advance = () => {};
  const signal = context.mock.method(process, "kill", () => { advance(); return true; });
  const made = await switchEndFixture(context, { platform: "darwin" });
  advance = () => made.clock.advance(120_000);
  assert.equal((await made.end()).outcome, "unknown");
  assert.equal(signal.mock.calls.length, 1);
  assert.equal(typeof (await made.saved())?.endSentAtMs, "number");
});

void test("a switch is neither saved nor ended where another open switch holds the pane", async (context) => {
  const words = { code: "launch-precondition-failed", cause: "A switch is already open" };
  const before = await switchEndFixture(context, { held: "before the save" });
  assert.deepEqual(before.first.outcome === "refused" && before.first.reason, { code: "busy", cause: "A switch is already open" });
  assert.equal((await before.end()).outcome, "refused");
  const after = await switchEndFixture(context, { held: "after the save" });
  const refused = await after.end();
  assert.deepEqual(refused.outcome === "refused" && refused.reason, { ...words, code: "source-held" });
  assert.deepEqual([before.keys, before.calls, after.keys, after.calls], [[], [], [], []]);
});

void test("an end refused before any key is cancelled at once, and the next save is taken", async (context) => {
  const made = await switchEndFixture(context, { extraRows: [row(13, 10, "editor")] });
  assert.equal((await made.end()).outcome, "refused");
  assert.equal((await made.cancel()).outcome, "ok");
  assert.deepEqual([made.keys, made.calls], [[], []]);
  assert.equal((await made.saveAgain()).outcome, "ok");
});

void test("a Windows end refuses another child of the shell before dispatching any signal", async (context) => {
  const { end, calls } = await switchEndFixture(context, { extraRows: [row(13, 10, "editor")] });
  const reply = await end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason, {
    code: "launch-precondition-failed", cause: "Shell has another child",
  });
  assert.deepEqual(calls, []);
});

void test("a Windows end says that the process changed when Claude was replaced in the pane", async (context) => {
  const { end, calls } = await switchEndFixture(context, { replaced: true });
  const reply = await end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause: "Process changed" });
  assert.deepEqual(calls, []);
});

void test("a switch ends on its route under a new revision, and not on another route", async (context) => {
  for (const [offered, outcome] of [["Work route", "ok"], ["Another route", "refused"]] as const) {
    const { end } = await switchEndFixture(context, { offered, leaves: true });
    assert.equal((await end()).outcome, outcome, offered);
  }
});

void test("a Windows end asks an idle Claude to leave after the last look and ends only what is left of its tree", async (context) => {
  const { end, calls, keys, reads } = await switchEndFixture(context, { leaves: true });
  assert.equal((await end()).outcome, "ok");
  assert.deepEqual([keys.length, calls], [2, [[12]]]);
  assert.deepEqual(reads.slice(reads.indexOf("pane.send_keys") - 2, reads.indexOf("pane.send_keys")), ["agent.get", "pane.read"]);
});

void test("a Windows end does not kill a Claude that stayed and holds typed text", async (context) => {
  const { end, calls, keys } = await switchEndFixture(context, { typed: "\u00a0hello" });
  // Test contract corrected because: CAI-7280 a process that got a key may still leave, so the end is not refused.
  assert.equal((await end()).outcome, "unknown");
  assert.deepEqual([keys.length, calls], [2, []]);
});

void test("a Windows end kills nothing when its look after the keys fails or shows anything but this idle Claude", async (context) => {
  for (const after of ["read fails", "fence up", "menu open", "other conversation"] as const) {
    const { end, calls, keys } = await switchEndFixture(context, { after });
    // Test contract corrected because: CAI-7280 a process that got a key may still leave, so the end is not refused.
    assert.equal((await end()).outcome, "unknown", after);
    assert.deepEqual([keys.length, calls], [2, []], after);
  }
});

void test("a Windows end answers Claude's question about background work, and says so on the row where it stays", async (context) => {
  for (const leaves of [true, false]) {
    const made = await switchEndFixture(context, { after: "background work", stepped: true, alive: () => !leaves || !made.keys.includes("enter") });
    assert.equal((await made.end()).outcome, leaves ? "ok" : "unknown");
    assert.deepEqual(made.keys, ["ctrl+c", "ctrl+c", "enter"]);
    assert.equal((await made.saved())?.detail === SWITCH_ASKS_ABOUT_BACKGROUND_WORK, !leaves);
  }
});

void test("a Windows end presses Enter only on Claude's active question with the first option marked, read just now", async (context) => {
  for (const [name, options, keys, named] of [
    ["the words stand above an input box", { after: "quoted" }, 2, false],
    ["another option is marked", { after: "another option" }, 2, true],
    ["a marked line is quoted above the question, which has another option marked", { after: "quoted above" }, 2, true],
    ["the screen is old", { after: "background work", lookTakesMs: 6_000 }, 2, true],
  ] as const) {
    const made = await switchEndFixture(context, { ...options, stepped: true, alive: () => true });
    assert.equal((await made.end()).outcome, "unknown", name);
    assert.equal(made.keys.length, keys, name);
    assert.equal((await made.saved())?.detail === SWITCH_ASKS_ABOUT_BACKGROUND_WORK, named, name);
  }
});

void test("an end that could not read Claude's session says so, and never calls it a changed conversation", async (context) => {
  const made = await switchEndFixture(context, { sessionsUnread: true });
  const reply = await made.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause: "Process unread" });
  assert.deepEqual([made.keys, made.calls, (await made.cancel()).outcome], [[], [], "ok"]);
});

void test("a read of the pane that failed says so, and never calls it a changed conversation", async (context) => {
  for (const unread of ["pane.get", "agent.get"] as const) {
    const made = await switchEndFixture(context, { unread, stepped: true });
    const reply = await made.end();
    assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause: "Pane unread" }, unread);
    assert.deepEqual(made.keys, [], unread);
  }
});

void test("a Windows end presses no second key once Claude died of the first", async (context) => {
  const { end, calls, keys } = await switchEndFixture(context, { diesAtFirstKey: true });
  assert.equal((await end()).outcome, "ok");
  assert.deepEqual([keys.length, calls], [1, [[12]]]);
});

void test("a Windows end kills nothing when its look after the keys took longer than the screen may be old", async (context) => {
  const { end, calls } = await switchEndFixture(context, { lookTakesMs: 6_000 });
  // Test contract corrected because: CAI-7280 a process that got a key may still leave, so the end is not refused.
  assert.equal((await end()).outcome, "unknown");
  assert.deepEqual(calls, []);
});

void test("a Windows end counts a Claude that left during the hard end as ended, and leaves one still alive unconfirmed", async (context) => {
  for (const [ended, leaves, outcome, calls] of [[[], true, "ok", [[11, 12], [12]]], [[12], true, "ok", [[11, 12]]],
    [[], false, "unknown", [[11, 12]]], [[12], false, "unknown", [[11, 12]]]] as const) {
    let gone = false;
    const made = await switchEndFixture(context, { stepped: true, alive: () => !gone, answer: (targets) => {
      if (targets.some((target) => target.pid === 11)) gone = leaves;
      return Promise.resolve({ ended: [...ended], failures: [] });
    } });
    const reply = await made.end();
    assert.deepEqual([reply.outcome, made.calls], [outcome, calls], `${ended.join()} ${leaves}`);
  }
});

void test("a Windows end still ends Claude hard when its keys do not arrive", async (context) => {
  const { end, calls } = await switchEndFixture(context, { lostKeys: true });
  assert.equal((await end()).outcome, "ok");
  assert.deepEqual(calls, [[11, 12]]);
});

void test("a Windows end succeeds when Claude ended and a captured child was already gone", async (context) => {
  const { end, calls, diagnostics } = await switchEndFixture(context);
  assert.equal((await end()).outcome, "ok");
  assert.deepEqual(calls, [[11, 12]]);
  assert.equal(diagnostics.some((message) => message.includes("descendant") && message.includes("12")), true);
});

void test("a Windows end that waits for Claude to leave is not called over by a list, and presses nothing twice", async (context) => {
  let alive = true;
  let looks = 0;
  context.mock.method(process, "kill", () => {
    if (!alive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
    return true;
  });
  const { executor, end, saved, calls, keys, clock } = await switchEndFixture(context, { alive: () => { looks += 1; return alive; } });
  const until = async (seen: () => boolean) => { while (!seen()) await new Promise<void>((resolve) => setImmediate(resolve)); };
  void end();
  await until(() => looks > 0);
  const before = looks;
  clock.advance(6_000);
  await until(() => looks > before);
  await executor.settleSwitches(1, () => 1);
  assert.equal((await saved())?.endSettled, undefined);
  await end();
  assert.deepEqual([keys.length, calls], [2, []]);
  alive = false;
  clock.advance(50);
  await until(() => calls.length > 0);
  await executor.settleSwitches(2, () => 2);
  await executor.settleSwitches(3, () => 3);
  assert.equal(typeof (await saved())?.goneAtMs, "number");
  assert.deepEqual(calls, [[12]]);
});

void test("a POSIX end reads the screen last and sends one SIGTERM to Claude", async (context) => {
  const signal = context.mock.method(process, "kill", () => true);
  const { end, reads } = await switchEndFixture(context, { platform: "darwin" });
  assert.equal((await end()).outcome, "ok");
  assert.equal((await end()).outcome, "ok");
  assert.deepEqual(reads.slice(-2), ["agent.get", "pane.read"]);
  assert.deepEqual(signal.mock.calls.map(({ arguments: args }) => args), [[11, "SIGTERM"]]);
});

void test("a Windows end whose helper ended nothing keeps the saved reservation until a list after its time", async (context) => {
  context.mock.method(process, "kill", () => true);
  // Test contract corrected because: CAI-7280 a process that got a key may still leave, so the end is not refused.
  const { executor, clock, end, cancel, calls } = await switchEndFixture(context,
    { answer: () => Promise.resolve({ ended: [], failures: ["11: Kill failed"] }) });
  assert.equal((await end()).outcome, "unknown");
  await end();
  assert.deepEqual(calls, [[11, 12]], "nothing is pressed or ended twice");
  assert.equal((await cancel()).outcome, "refused");
  clock.advance(120_000);
  await executor.settleSwitches(1, () => 1);
  assert.equal((await cancel()).outcome, "ok");
});

void test("a Windows end that starts after the screen deadline keeps Cancel off until a list after its time", async (context) => {
  context.mock.method(process, "kill", () => true);
  let deadline: number | undefined;
  const { executor, end, cancel, clock, reads } = await switchEndFixture(context, { answer: (_targets, bounds) => {
    deadline = bounds !== undefined && "deadlineAtMs" in bounds ? bounds.deadlineAtMs : undefined;
    clock.advance(5_000);
    return Promise.resolve({ ended: [], failures: [], late: true as const });
  } });
  // Test contract corrected because: CAI-7280 a process that got a key may still leave, so the end is not refused.
  assert.equal((await end()).outcome, "unknown");
  assert.deepEqual([deadline, reads.slice(-2)], [39_000, ["agent.get", "pane.read"]]);
  assert.equal((await cancel()).outcome, "refused");
  clock.advance(120_000);
  await executor.settleSwitches(1, () => 1);
  assert.equal((await cancel()).outcome, "ok");
});

void test("a capture runs in its own pool: a full main pool does not refuse it, and a full pool does not refuse a close", async () => {
  const { executor, link, replies, client } = world({ maxOutstandingActions: 1, maxObservationActions: 1 });
  executor.receive(request("pane.close", { paneId: "w1:p9" }), link);
  executor.receive(captureRequest(), link);
  assert.equal(executor.outstandingCount, 1);
  assert.equal(executor.observationCount, 1);
  executor.receive(captureRequest(), link);
  await turns();
  assert.deepEqual(replies.map((reply) => [reply.action, reply.outcome]), [["pane.processes", "refused"]]);
  assert.deepEqual(replies[0]?.outcome === "refused" ? replies[0].reason : undefined, { code: "busy" });
  assert.deepEqual(client.calls.map((call) => call.method), ["pane.close", "pane.process_info"]);
});

void test("the observation slot is held until the table command ends, even after the reply went out", async () => {
  const { executor, link, replies, clock, tableReads, client } = world({ maxObservationActions: 1 });
  executor.receive(captureRequest(1_000), link);
  assert.equal(tableReads[0]?.timeoutMs, 1_000);
  client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [] } });
  clock.advance(1_000);
  await turns();
  assert.deepEqual(replies.map((reply) => reply.outcome), ["unknown"]);
  assert.equal(executor.observationCount, 1);
  executor.receive(captureRequest(), link);
  await turns();
  assert.deepEqual(replies.at(-1)?.outcome === "refused" ? replies.at(-1) : undefined, {
    type: "connector.action.reply",
    requestId: replies.at(-1)?.requestId,
    action: "pane.processes",
    outcome: "refused",
    reason: { code: "busy" },
  });
  tableReads[0]?.resolve({ kind: "failed", reason: "timeout", detail: "killed", durationMs: 1_000 });
  await turns(10);
  assert.equal(executor.observationCount, 0);
  assert.equal(replies.length, 2);
});

void test("a capture labels the pane's tree and reports the command time as execution", async () => {
  const { executor, link, replies, clock, tableReads, client } = world();
  executor.receive(captureRequest(), link);
  clock.advance(30);
  client.calls[0]?.resolve({
    process_info: {
      shell_pid: 10,
      foreground_processes: [
        { pid: 11, name: "2.1.282", argv: MAC_CLAUDE_ARGV },
      ],
    },
  });
  tableReads[0]?.resolve(tableOk([row(1, 1, "init"), row(10, 1, "zsh"), row(11, 10, "2.1.282"), row(12, 11, "node")]));
  await turns(10);
  const reply = replies[0];
  assert.equal(reply?.outcome, "ok");
  assert.ok(reply?.outcome === "ok" && reply.action === "pane.processes");
  assert.deepEqual(reply.result, {
    status: "observed",
    sampledAt: "2026-09-27T21:00:00.000Z",
    shellPid: 10,
    agent: { kind: "identified", pid: 11 },
    processes: [
      { pid: 10, parentPid: 1, identity: { kind: "valid", startedAtMs: 10_000, state: "S", basename: "zsh" }, label: "other-process-in-pane" },
      { pid: 11, parentPid: 10, identity: { kind: "valid", startedAtMs: 11_000, state: "S", basename: "2.1.282" }, label: "agent", foregroundName: "2.1.282" },
      { pid: 12, parentPid: 11, identity: { kind: "valid", startedAtMs: 12_000, state: "S", basename: "node" }, label: "started-by-agent" },
    ],
  });
  assert.ok((reply.executionDurationMs ?? 0) >= 30);
});

void test("Gemini process capture reports bypass from argv", async () => {
  const { executor, link, replies, tableReads, client } = world({ windows: true });
  const executable = join(tmpdir(), "AppData", "Local", "agy", "bin", "agy.exe");
  executor.receive(request("pane.processes", { paneId: "w1:p1", agentKind: "gemini", maxProcesses: 16 }, 1_000), link);
  client.calls[0]?.resolve({ process_info: { shell_pid: 10,
    foreground_processes: [{ pid: 11, name: "agy.exe", argv: [executable, "--dangerously-skip-permissions"] }] } });
  tableReads[0]?.resolve(tableOk([row(10, 1, "pwsh.exe"), row(11, 10, "agy.exe")]));
  await turns(10);
  const reply = replies[0];
  assert.ok(reply?.action === "pane.processes" && reply.outcome === "ok" && reply.result.status === "observed");
  assert.deepEqual(reply.result.agent, { kind: "identified", pid: 11, provider: "antigravity", permissionMode: "bypass" });
});

void test("a permission switch is told which login began the Gemini conversation it asks about", async context => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const root = await mkdtemp(join(tmpdir(), "cairn-conversation-route-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const capture = async (options: Parameters<typeof world>[0], asked: string | undefined) => {
    const { executor, link, replies, tableReads, client } = world({ windows: true, ...options });
    executor.receive(request("pane.processes", { paneId: "w1:p1", agentKind: "gemini", maxProcesses: 16,
      ...(asked === undefined ? {} : { conversationId: asked }) }, 1_000), link);
    client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [] } });
    tableReads[0]?.resolve(tableOk([row(10, 1, "pwsh.exe")]));
    await turns(20);
    const reply = replies[0];
    assert.ok(reply?.action === "pane.processes" && reply.outcome === "ok" && reply.result.status === "observed");
    return reply.result.geminiConversation;
  };
  assert.equal(await capture({}, conversationId), "own-login");
  assert.equal(await capture({}, undefined), undefined);
  attempts.consumeCreate("start", 7);
  attempts.bind("start", 7, { workspaceId: "w1", paneId: "w9:p9", terminalId: "term-9" });
  attempts.consumeStart("start", 7, "w9:p9", "term-9", { result: { sessionId: conversationId },
    launch: { childEnv: { set: {}, unset: [] } } } as unknown as Parameters<StartAttempts["consumeStart"]>[4]);
  assert.equal(await capture({ startAttempts: attempts }, conversationId), "gateway");
  context.mock.method(attempts, "rememberedGeminiRoute", () => { throw new Error("database disk image is malformed"); });
  assert.equal(await capture({ startAttempts: attempts }, conversationId), "unreadable");
});

void test("a permission switch matches an unsaved gateway start by the pane's folder", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-conversation-folder-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  attempts.consumeCreate("start", 7);
  attempts.bind("start", 7, { workspaceId: "w1", paneId: "w9:p9", terminalId: "term-9" });
  attempts.consumeStart("start", 7, "w9:p9", "term-9", { result: { sessionId: null },
    launch: { childEnv: { set: {}, unset: [] }, folder: "/work/repo" } } as unknown as Parameters<StartAttempts["consumeStart"]>[4]);
  const { executor, link, replies, tableReads, client } = world({ windows: true, startAttempts: attempts });
  executor.receive(request("pane.processes", { paneId: "w1:p1", agentKind: "gemini", maxProcesses: 16,
    conversationId: "22222222-2222-4222-8222-222222222222" }, 1_000), link);
  client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [] } });
  tableReads[0]?.resolve(tableOk([row(10, 1, "pwsh.exe")]));
  await turns(20);
  client.calls[1]?.resolve({ pane: { pane_id: "w1:p1", terminal_id: "term-1", cwd: "/work/./repo" } });
  await turns(20);
  const reply = replies[0];
  assert.ok(reply?.action === "pane.processes" && reply.outcome === "ok" && reply.result.status === "observed");
  assert.equal(reply.result.geminiConversation, "unreadable");
});

for (const outcome of ["refused", "fenced", "no-write"] as const) void test(`a gateway start that was ${outcome} refuses no resume`, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-agy-unrun-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  attempts.consumeCreate("start", 7);
  attempts.bind("start", 7, { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" });
  attempts.journalLaunch("request", 7, "w1:p1", "test", () => attempts.consumeStart("start", 7, "w1:p1", "term-1",
    { result: { sessionId: null }, launch: { childEnv: { set: {}, unset: [] } } } as unknown as
      Parameters<StartAttempts["consumeStart"]>[4]), "start");
  const route = () => attempts.geminiConversationRoute("22222222-2222-4222-8222-222222222222", "w1:p1");
  assert.equal(route(), "unrecorded");
  if (outcome === "refused") attempts.refuse("start", 7, false, "invalid-payload");
  else attempts.settleLaunch("request", outcome);
  assert.equal(route(), "own-login");
});

void test("a failed pane read in the capture is bounded and named", async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-conversation-pane-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  attempts.consumeCreate("start", 7);
  attempts.bind("start", 7, { workspaceId: "w1", paneId: "w9:p9", terminalId: "term-9" });
  attempts.consumeStart("start", 7, "w9:p9", "term-9", { result: { sessionId: null },
    launch: { childEnv: { set: {}, unset: [] }, folder: "/work/repo" } } as unknown as Parameters<StartAttempts["consumeStart"]>[4]);
  const { executor, link, replies, tableReads, client, diagnostics } = world({ windows: true, startAttempts: attempts });
  executor.receive(request("pane.processes", { paneId: "w1:p1", agentKind: "gemini", maxProcesses: 16,
    conversationId: "22222222-2222-4222-8222-222222222222" }, 1_000), link);
  client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [] } });
  tableReads[0]?.resolve(tableOk([row(10, 1, "pwsh.exe")]));
  await turns(20);
  assert.equal(client.calls[1]?.options.deadline?.remainingMs(), 500);
  client.calls[1]?.reject(new Error("pane unavailable"));
  await turns(20);
  const reply = replies[0];
  assert.ok(reply?.action === "pane.processes" && reply.outcome === "ok" && reply.result.status === "observed");
  assert.equal(reply.result.geminiConversation, "unreadable");
  assert.deepEqual(diagnostics, ["Gemini capture could not read the pane's folder"]);
});

void test("a recorded gateway conversation is captured without reading the pane", async context => {
  const conversationId = "22222222-2222-4222-8222-222222222222";
  const root = await mkdtemp(join(tmpdir(), "cairn-conversation-known-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  for (const [id, paneId, sessionId] of [["known", "w8:p8", conversationId], ["unsaved", "w9:p9", null]] as const) {
    attempts.consumeCreate(id, 7);
    attempts.bind(id, 7, { workspaceId: "w1", paneId, terminalId: `term-${id}` });
    attempts.consumeStart(id, 7, paneId, `term-${id}`, { result: { sessionId },
      launch: { childEnv: { set: {}, unset: [] } } } as unknown as Parameters<StartAttempts["consumeStart"]>[4]);
  }
  const { executor, link, replies, tableReads, client } = world({ windows: true, startAttempts: attempts });
  executor.receive(request("pane.processes", { paneId: "w1:p1", agentKind: "gemini", maxProcesses: 16, conversationId }, 1_000), link);
  client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [] } });
  tableReads[0]?.resolve(tableOk([row(10, 1, "pwsh.exe")]));
  await turns(20);
  client.calls[1]?.reject(new Error("pane unavailable"));
  await turns(20);
  const reply = replies[0];
  assert.ok(reply?.action === "pane.processes" && reply.outcome === "ok" && reply.result.status === "observed");
  assert.equal(reply.result.geminiConversation, "gateway");
});

void test("a second conversation is recorded as a gateway one only inside a verified gateway lane", async context => {
  const [first, second, unverified, ownLogin, unread] = [1, 2, 3, 4, 5].map(n => `${n}1111111-1111-4111-8111-111111111111`) as [string, string, string, string, string];
  const root = await mkdtemp(join(tmpdir(), "cairn-agy-second-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const current = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
  const link = join(root, "agy");
  const argv = [link];
  const baseUrl = "http://127.0.0.1:18470";
  const childEnv = geminiChildEnvironment(baseUrl);
  const start = (id: string, pane: typeof current, sessionId: string | null, launch: object, expectedSessionId?: string) => {
    attempts.consumeCreate(id, 7);
    attempts.bind(id, 7, pane);
    assert.equal(attempts.consumeStart(id, 7, pane.paneId, pane.terminalId,
      { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId }, launch, daemonIdentity: "daemon", expectedSessionId } as unknown as
        Parameters<StartAttempts["consumeStart"]>[4]), true);
  };
  start("own", { ...current, paneId: "w9:p9", terminalId: "term-9" }, ownLogin, {});
  // As the real writer saves a start that names its conversation: in expectedSessionId, the result's ID still null.
  start("gateway", current, null, { link, script: join(root, "launch"), leg: "leg", childEnv, notBeforeMs: 0,
    argvDigest: createHash("sha256").update(JSON.stringify(argv)).digest("hex") }, first);
  await writeFile(join(root, "pid"), "11\n");
  let conversation = first;
  let marked: boolean | undefined = true;
  let shellOnly = false;
  let child = "zsh";
  let identity: string | undefined = "daemon";
  let listed = true;
  let processesRead = true;
  const clock = new StepClock();
  const detector = new UnroutedGemini({
    attempts, clock: clock.clock, timer: clock.timer, generation: () => 7, processStartResolutionMs: 1_000,
    coverage: () => ({ served: true, baseUrl }), daemonIdentity: () => identity, listedAgent: () => undefined,
    readBirth: pid => Promise.resolve({ pid, startedAtMs: 1 }), readEnvironment: () => Promise.resolve(marked),
    diagnose: () => {}, signal: () => { throw new Error("nothing is stopped"); },
    readTable: () => Promise.resolve({ kind: "ok", durationMs: 0, rows: [{ kind: "valid", pid: 10, parentPid: 1, basename: "zsh", startedAtMs: 1, state: "S" },
      { kind: "valid", pid: 12, parentPid: 10, basename: child, startedAtMs: 1, state: "S" }] }),
    read: (method) => method !== "pane.get" && !processesRead ? Promise.reject(new Error("processes unread")) : Promise.resolve(method === "pane.get"
      ? { pane: { pane_id: current.paneId, terminal_id: current.terminalId, workspace_id: current.workspaceId, ...(shellOnly ? {} : { agent: "agy" }),
          ...(listed ? { agent_session: { agent: "agy", kind: "id", source: herdrSessionSourceFor("gemini"), value: conversation } } : {}) } }
      : { process_info: shellOnly ? { shell_pid: 10, foreground_process_group_id: 10, foreground_processes: [{ pid: 10, name: "zsh", argv: ["-zsh"] }] }
        : { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, name: "agy", argv }] } }),
  });
  const check = (next: string) => {
    conversation = next;
    return detector.refusal(current.paneId, 7, Deadline.after(5_000, clock.clock));
  };
  assert.equal(await check(first), undefined);
  assert.equal(await check(second), undefined);
  assert.equal(await check(ownLogin), "unrouted-agy");
  marked = false;
  const unwritten = context.mock.method(attempts, "recordUnclearGeminiConversation", () => { throw new Error("disk full"); });
  assert.equal(await check(unverified), "unrouted-agy");
  unwritten.mock.restore();
  assert.equal(await check(unverified), "unrouted-agy");
  marked = true;
  assert.equal(await check(unverified), undefined);
  marked = undefined;
  assert.equal(await check(unread), "agy-could-not-check");
  assert.equal(attempts.geminiConversationRoute(unread, "w2:p2"), "unrecorded");
  marked = true;
  assert.equal(await check(unread), undefined);
  assert.equal(attempts.geminiConversationRoute(unread, "w2:p2"), "gateway");
  attempts.settleStart("gateway", { paneId: current.paneId, agentId: current.terminalId, sessionId: null });
  assert.deepEqual([first, second, unverified, ownLogin].map(id => attempts.geminiConversationRoute(id, "w2:p2")),
    ["gateway", "gateway", "unrecorded", "own-login"]);
  assert.equal(attempts.geminiGatewayLane({ ...current, terminalId: "restored" }, "daemon", second)?.id, "gateway");
  // A plain shell in a gateway lane's pane has nothing to refuse, unless a suspended agy is its child.
  shellOnly = true;
  assert.equal(await check(second), undefined);
  child = "agy";
  assert.equal(await check(second), "unrouted-agy");
  // A shell whose lane cannot be told and that lists no conversation is clear without reading processes.
  identity = undefined;
  listed = false;
  processesRead = false;
  assert.equal(await check(second), undefined);
});

void test("marked Gemini capture survives reconnect while recovery requires the launch leg", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-agent-a1-"));
  const attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const pane = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
  const generation = 7;
  const identity = { pid: 11, startedAtMs: 11_000 };
  const argv = [join(root, "agy"), "--model", "gemini"];
  const childEnv = geminiChildEnvironment("http://127.0.0.1:18470");
  const launch = { link: argv[0]!, script: join(root, "launch"), childEnv, leg: "original-leg",
    argvDigest: createHash("sha256").update(JSON.stringify(argv)).digest("hex"), notBeforeMs: identity.startedAtMs };
  assert.equal(attempts.consumeCreate("attempt", generation), true);
  attempts.bind("attempt", generation, pane);
  assert.equal(attempts.consumeStart("attempt", generation, pane.paneId, pane.terminalId,
    { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch }), true);
  let daemonIdentity = "16777231:148652560:1797211873161958255";
  attempts.sampleStart("attempt", generation, pane.paneId, identity, true, undefined, daemonIdentity);
  await writeFile(join(root, "pid"), String(identity.pid));
  const info = { shell_pid: 10, foreground_process_group_id: identity.pid, foreground_processes: [{ pid: identity.pid, name: "agy", argv }] };
  const clock = new StepClock();
  const diagnostics: string[] = [];
  const requestBounds: number[] = [];
  const processBounds: ProcessReadBounds[] = [];
  const canary = "test-machine-client-key-5996";
  let failCall: number | undefined;
  let currentGeneration = generation;
  let link: ActionControlLink = { send() {} };
  const executor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 1, platform: "darwin", startAttempts: attempts,
    clock: clock.clock, timer: clock.timer, onDiagnostic: message => diagnostics.push(message),
    isCurrentLink: candidate => candidate === link, currentLaunchConnection: () => ({ link, generation: currentGeneration }),
    client: { readSocketIdentity: () => daemonIdentity, request: (_node, method, _params, _replyType, options) => {
      requestBounds.push(options?.deadline?.atMs ?? -1);
      if (requestBounds.length === failCall) return Promise.reject(new Error(canary));
      if (requestBounds.length === 1) clock.advance(100);
      return Promise.resolve(method === "pane.get"
        ? { pane: { workspace_id: pane.workspaceId, terminal_id: pane.terminalId } } : { process_info: info });
    } },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info),
      readStartedAtMs: (pid, bounds) => {
        if (bounds !== undefined) processBounds.push(bounds);
        return Promise.resolve(pid === identity.pid ? identity.startedAtMs : undefined);
      } }),
    hasGeminiChildEnvironment: (pid, expected, bounds) => {
      if (bounds !== undefined) processBounds.push(bounds);
      assert.equal(pid, identity.pid);
      assert.deepEqual(expected, childEnv);
      return Promise.resolve(true);
    },
    processTable: { platform: "posix", identityPlatform: "mac", maxBufferBytes: 1_000_000,
      read: () => Promise.resolve(tableOk([row(10, 1, "zsh"), row(identity.pid, 10, "agy")])) },
  });
  executor["managedLaunchLegs"].set(link, launch.leg);
  assert.deepEqual(await executor.readLaunchProof(pane), { ...pane, attemptId: "attempt" });
  link = { send() {} };
  assert.equal(await executor.readLaunchProof(pane), undefined);
  executor["managedLaunchLegs"].set(link, launch.leg);
  currentGeneration += 1;
  assert.equal(await executor.readLaunchProof(pane), undefined);
  const capture = async () => {
    requestBounds.length = 0;
    const reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
    link = { send: text => reply.resolve(parseConnectorFrame(text)) };
    const action = request("pane.processes", { paneId: pane.paneId, agentKind: "gemini", maxProcesses: 16 }, 1_000);
    executor.receive({ ...action, daemonGeneration: currentGeneration }, link);
    const frame = await reply.promise;
    assert.ok(frame.type === "connector.action.reply" && frame.action === "pane.processes" && frame.outcome === "ok");
    return frame.result;
  };
  const captured = await capture();
  assert.equal(captured.status, "observed");
  assert.deepEqual(captured.agent, { kind: "identified", pid: identity.pid, provider: "antigravity", permissionMode: "default" });
  await context.test("Gemini capture spends the remaining action deadline", () => {
    assert.equal(requestBounds.length, 6);
    assert.ok(requestBounds.every(bound => bound === requestBounds[0]));
    assert.deepEqual(processBounds.map(bounds => bounds.timeoutMs), [900, 900]);
    assert.ok(processBounds.every(bounds => bounds.signal?.aborted === true));
  });
  await context.test("Gemini capture reports redacted diagnostics for each failed daemon read stage", async () => {
    for (const [call, message] of [[2, "Gemini capture could not read the pane"], [3, "Gemini capture proof could not be read"]] as const) {
      failCall = call;
      diagnostics.length = 0;
      const result = await capture();
      assert.equal(result.status, "observed");
      assert.deepEqual(result.agent, { kind: "unknown", reason: "no-match" });
      assert.deepEqual(diagnostics, [message]);
      assert.equal(JSON.stringify(result).includes(canary), false);
    }
    failCall = undefined;
  });
  await context.test("Gemini capture rejects a reused pane after a daemon restart", async () => {
    daemonIdentity = "16777231:148652569:1797211873755148812";
    currentGeneration += 1;
    const afterRestart = await capture();
    assert.equal(afterRestart.status, "observed");
    assert.deepEqual(afterRestart.agent, { kind: "unknown", reason: "no-match" });
  });
});

void test("Gemini gateway detector refuses and stops only a session-matched unrouted agy", {
  skip: process.platform === "win32", timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-agy-detector-"));
  const attempts = new StartAttempts(root, NODE_ID);
  const detectorAttempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { detectorAttempts.close(); attempts.close(); await rm(root, { recursive: true, force: true }); });
  const current = { workspaceId: "work", paneId: "w1:p1", terminalId: "original-terminal" };
  const sessionId = "11111111-1111-4111-8111-111111111111";
  const foreignSession = "22222222-2222-4222-8222-222222222222";
  const session = { agent: "agy", kind: "id", source: herdrSessionSourceFor("gemini"), value: sessionId } as const;
  const markerPath = join(root, "agy");
  const markedArgv = [markerPath, "--model", "gemini-3.1-pro"];
  const baseUrl = "http://127.0.0.1:18470";
  const launch = { link: markerPath, script: join(root, "launch"), leg: "leg",
    childEnv: geminiChildEnvironment(baseUrl), notBeforeMs: 1_000,
    argvDigest: createHash("sha256").update(JSON.stringify(markedArgv)).digest("hex") };
  const daemonIdentity = "16777231:148652560:1797211873161958255";
  const readLane = () => attempts.geminiGatewayLane(current, daemonIdentity, sessionId);
  for (let index = 0; index < 18; index += 1) {
    const id = "old-" + index;
    assert.equal(attempts.consumeCreate(id, 7), true);
    attempts.bind(id, 7, { ...current, terminalId: id });
    assert.equal(attempts.consumeStart(id, 7, current.paneId, id,
      { result: { paneId: current.paneId, agentId: id, sessionId: foreignSession }, launch, daemonIdentity: "old" }), true);
  }
  assert.equal(attempts.consumeCreate("gateway", 7), true);
  attempts.bind("gateway", 7, current);
  assert.equal(attempts.consumeStart("gateway", 7, current.paneId, current.terminalId,
    { result: { paneId: current.paneId, agentId: current.terminalId, sessionId: null }, launch, daemonIdentity }), true);
  await writeFile(join(root, "pid"), "11\n");
  const clock = new StepClock();
  const signalLog: [number, string][] = [];
  const diagnoses: string[] = [];
  let coverage: boolean | undefined = true;
  let birthChecks = 0;
  let listedAgent: string | undefined;
  let processReads = 0;
  let paneReads = 0;
  let paneReadable = true;
  let socketReadable = true;
  let pane: RawAgentSnapshot = { pane_id: current.paneId, workspace_id: current.workspaceId,
    terminal_id: current.terminalId, agent: "agy", agent_status: "idle" as const, agent_session: session, interactive_ready: true };
  let processPid = 11;
  let processArgv = markedArgv;
  let birthMs = -11_000;
  let changingBirth = false;
  let unread = false;
  let present = true;
  let generation = 7;
  let oldPaneRead: ReturnType<typeof Promise.withResolvers<{ pane: RawAgentSnapshot }>> | undefined;
  const stopDelays: number[] = [];
  const term = Promise.withResolvers<void>();
  const kill = Promise.withResolvers<void>();
  const exited = Promise.withResolvers<void>();
  let unconfirmed = Promise.withResolvers<void>();
  let reply = Promise.withResolvers<ConnectorActionReplyFrame>();
  const link = { send: (text: string) => {
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.action.reply") reply.resolve(frame);
  } };
  const processInfo = () => ({ shell_pid: 10, foreground_process_group_id: processPid,
    foreground_processes: [{ pid: processPid, name: "agy", argv: processArgv }] });
  const client: ActionDaemonRequestClient = { request: async (_node, method, _params, _replyType, options) => {
    if (method === "pane.get") {
      paneReads += 1;
      if (!paneReadable) throw new Error("pane unavailable");
      return oldPaneRead !== undefined && options?.expectedGeneration === 7 ? oldPaneRead.promise : { pane };
    }
    if (method === "pane.process_info") {
      processReads += 1;
      if (unread) throw new Error("test-key-canary");
      return { process_info: processInfo() };
    }
    if (method === "agent.prompt") {
      await options?.beforeWrite?.();
      return { agent: pane };
    }
    throw new Error("Unexpected action " + method);
  } };
  const detector = new UnroutedGemini({
    attempts: detectorAttempts, clock: clock.clock, generation: () => generation, processStartResolutionMs: 1_000,
    timer: (callback, delay) => { stopDelays.push(delay); return clock.timer(callback, delay); },
    read: (method, params, expected, bounds) => client.request(NODE_ID, method, params, expected, bounds),
    coverage: () => ({ served: coverage, baseUrl }), daemonIdentity: () => socketReadable ? daemonIdentity : undefined,
    listedAgent: () => listedAgent === undefined ? undefined : { agent: listedAgent },
    wallClock: clock.clock,
    readBirth: pid => {
      birthChecks += 1;
      return Promise.resolve(pid !== processPid ? undefined : { pid, startedAtMs: changingBirth ? ++birthMs : birthMs });
    },
    diagnose: message => {
      diagnoses.push(message);
      if (message.endsWith("exit unconfirmed")) unconfirmed.resolve();
    },
    readEnvironment: () => Promise.resolve(true),
    signal: (pid, signal) => {
      if (signal !== 0) signalLog.push([pid, signal]);
      if (signal === "SIGTERM") term.resolve();
      if (signal === "SIGKILL") { present = false; kill.resolve(); }
      if (signal === 0 && !present) { exited.resolve(); throw Object.assign(new Error(), { code: "ESRCH" }); }
    },
  });
  const executor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 5_000, maxOutstandingActions: 2, clock: clock.clock, timer: clock.timer,
    platform: "darwin", startAttempts: attempts, isCurrentLink: candidate => candidate === link,
    currentLaunchConnection: () => ({ link, generation }), client, unroutedGemini: detector,
  });
  const action = async (name: ConnectorActionRequestFrame["action"], paneId = current.paneId) => {
    reply = Promise.withResolvers<ConnectorActionReplyFrame>();
    executor.receive({ ...request(name, { paneId, text: "hello", kind: "gemini", args: [], name: "test" }, 5_000),
      daemonGeneration: generation }, link);
    return await reply.promise;
  };
  const refusal = async (name: ConnectorActionRequestFrame["action"], code: string) => {
    const result = await action(name);
    assert.equal(result.outcome, "refused");
    if (result.outcome === "refused") assert.equal(result.reason.code, code);
  };
  await context.test("an unreadable gateway receipt store refuses a prompt", { skip: process.getuid?.() === 0 }, async () => {
    await chmod(root, 0o600);
    try { await refusal("agent.prompt", "agy-could-not-check"); }
    finally { await chmod(root, 0o700); }
  });
  await context.test("a non-agy prompt and new pane readiness bypass gateway checks", async () => {
    const initialPaneReads = paneReads;
    listedAgent = "claude";
    assert.equal((await action("agent.prompt")).outcome, "ok");
    assert.equal(paneReads, initialPaneReads);
    listedAgent = undefined;
    const priorReads = paneReads;
    processPid = 10;
    processArgv = [];
    const readiness = await action("pane.readiness");
    assert.ok(readiness.outcome === "ok" && readiness.action === "pane.readiness" && !readiness.result.ready);
    assert.equal(paneReads, priorReads);
    assert.equal(processReads, 1);
    processPid = 11;
    processArgv = markedArgv;
    paneReadable = false;
    try {
      assert.equal((await action("agent.prompt", "unknown-pane")).outcome, "ok");
      await refusal("agent.prompt", "agy-could-not-check");
    } finally { paneReadable = true; }
  });
  await context.test("verified marked and Own-login Gemini prompts remain available", async () => {
    assert.equal((await action("agent.prompt")).outcome, "ok");
    assert.equal(attempts.geminiLaneHolds(readLane()!.id, sessionId), true);
    coverage = false;
    processArgv = ["/usr/local/bin/agy", "--conversation", sessionId];
    assert.equal((await action("agent.prompt")).outcome, "ok");
    coverage = true;
    assert.deepEqual(signalLog, []);
  });
  await context.test("foreign agy is neither adopted nor stopped", async () => {
    pane = { ...pane, terminal_id: "foreign-terminal", agent_session: { ...session, value: foreignSession } };
    processArgv = ["/usr/local/bin/agy", "--conversation", foreignSession];
    pane = { ...pane, workspace_id: "other-workspace" };
    assert.equal(detector.observe([pane], generation)[0]?.interactive_ready, true);
    assert.equal((await action("agent.prompt")).outcome, "ok");
    assert.deepEqual(signalLog, []);
    assert.equal(attempts.geminiLaneHolds(readLane()!.id, sessionId), true);
    paneReadable = false;
    detector.observe([pane], generation);
    await turns(10);
    assert.equal(detector.observe([pane], generation)[0]?.interactive_ready, false);
    paneReadable = true;
    await turns(10);
  });
  await context.test("unreadable agy foreground refuses with its own redacted status", async () => {
    pane = { ...pane, workspace_id: current.workspaceId, terminal_id: current.terminalId, agent_session: session };
    unread = true;
    await refusal("agent.prompt", "agy-could-not-check");
    assert.deepEqual(signalLog, []);
    assert.ok(diagnoses.some(message => message.endsWith("agy-could-not-check")));
    assert.ok(diagnoses.every(message => !message.includes("test-key-canary")));
    assert.equal(detector.observe([pane], generation)[0]?.interactive_ready, false);
    unread = false;
    await action("agent.prompt");
    socketReadable = false;
    assert.equal(detector.observe([pane], generation)[0]?.interactive_ready, false);
    socketReadable = true;
  });
  await context.test("unknown coverage and pane-only sessions refuse without authorizing a stop", async () => {
    coverage = undefined;
    processArgv = ["/usr/local/bin/agy", "--conversation=" + sessionId];
    await refusal("agent.prompt", "agy-could-not-check");
    coverage = true;
    processArgv = ["/usr/local/bin/agy"];
    const before = birthChecks;
    await refusal("agent.prompt", "unrouted-agy");
    assert.equal(birthChecks, before + 1);
    assert.deepEqual(signalLog, []);
  });
  await context.test("a changing birth time keeps the pane refused without signaling", async () => {
    processArgv = ["/usr/local/bin/agy", "--conversation=" + sessionId];
    changingBirth = true;
    await refusal("agent.prompt", "unrouted-agy");
    await unconfirmed.promise;
    assert.deepEqual(signalLog, []);
    changingBirth = false;
  });
  await context.test("a future birth or generation change aborts the ownership wait", async () => {
    for (const offset of [2_000, 0]) {
      unconfirmed = Promise.withResolvers<void>();
      birthMs = clock.nowMs + offset;
      stopDelays.length = 0;
      const diagnosticCount = diagnoses.length;
      await refusal("agent.prompt", "unrouted-agy");
      assert.deepEqual(stopDelays, offset === 0 ? [50] : []);
      if (offset === 0) {
        generation += 1;
        detector.generationChanged();
        clock.advance(50);
      }
      await turns();
      assert.deepEqual(diagnoses.slice(diagnosticCount), [`Gemini gateway pane ${pane.pane_id}: unrouted-agy, exit unconfirmed`]);
      await unconfirmed.promise;
      assert.deepEqual(signalLog, []);
      await turns();
    }
  });
  await context.test("generation checks stop a session-matched replacement and guard every action", async () => {
    pane = { ...pane, terminal_id: "restored-terminal" };
    processPid = 21;
    birthMs = clock.nowMs;
    processArgv = ["/usr/local/bin/agy", "--conversation", sessionId];
    generation = 7;
    oldPaneRead = Promise.withResolvers<{ pane: RawAgentSnapshot }>();
    detector.observe([pane], generation);
    generation += 1;
    detector.generationChanged();
    detector.observe([pane], generation);
    await refusal("agent.prompt", "unrouted-agy");
    assert.deepEqual(signalLog, []);
    clock.advance(2_000);
    await term.promise;
    oldPaneRead.resolve({ pane });
    assert.deepEqual(signalLog, [[21, "SIGTERM"]]);
    assert.equal(detector.observe([pane], generation)[0]?.interactive_ready, false);
    await refusal("agent.prompt", "unrouted-agy");
    await refusal("pane.readiness", "unrouted-agy");
    await refusal("agent.start", "unrouted-agy");
    clock.advance(2_000);
    await kill.promise;
    await exited.promise;
    assert.deepEqual(signalLog, [[21, "SIGTERM"], [21, "SIGKILL"]]);
  });
});

void test("a failed table read makes the capture unobserved, never a short tree", async () => {
  const { executor, link, replies, tableReads, client } = world();
  executor.receive(captureRequest(), link);
  client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [] } });
  tableReads[0]?.resolve({ kind: "failed", reason: "max-buffer", detail: "cut", durationMs: 5 });
  await turns(10);
  const reply = replies[0];
  assert.ok(reply?.outcome === "ok" && reply.action === "pane.processes");
  assert.deepEqual(reply.result, {
    status: "unobserved",
    sampledAt: "2026-09-27T21:00:00.000Z",
    reason: "table-max-buffer",
    diagnostic: [],
  });
});

void test("a daemon refusal of the pane is answered only after the table command has ended", async () => {
  const { executor, link, replies, tableReads, client } = world();
  executor.receive(captureRequest(), link);
  client.calls[0]?.reject(new HerdrDaemonResponseError("pane_not_found", "gone"));
  await turns(10);
  assert.equal(replies.length, 0);
  assert.equal(executor.observationCount, 1);
  tableReads[0]?.resolve(tableOk([row(10, 1, "zsh")]));
  await turns(10);
  assert.deepEqual(replies.map((reply) => reply.outcome === "refused" ? reply.reason.code : reply.outcome), ["not-found"]);
  assert.equal(executor.observationCount, 0);
});

void test("a re-read answers each requested pid once as absent, valid or unread", async () => {
  const { executor, link, replies, tableReads } = world();
  executor.receive(request("process.status", { pids: [10, 11, 12, 13] }), link);
  tableReads[0]?.resolve(tableOk([
    row(10, 1, "zsh"),
    { kind: "unread", pid: 12, parentPid: 1, basename: undefined, reason: "start time is not Www Mmm d hh:mm:ss yyyy" },
    row(13, 1, "node"),
    row(13, 1, "node"),
  ]));
  await turns(10);
  const reply = replies[0];
  assert.ok(reply?.outcome === "ok" && reply.action === "process.status");
  assert.deepEqual(reply.result, {
    status: "read",
    sampledAt: "2026-09-27T21:00:00.000Z",
    rows: [
      { pid: 10, kind: "valid", parentPid: 1, startedAtMs: 10_000, state: "S", basename: "zsh" },
      { pid: 11, kind: "absent" },
      { pid: 12, kind: "unread", reason: "start time is not Www Mmm d hh:mm:ss yyyy" },
      { pid: 13, kind: "unread", reason: "the table holds this pid more than once" },
    ],
  });
});

void test("a re-read whose table read failed says so rather than listing pids as absent", async () => {
  const { executor, link, replies, tableReads } = world();
  executor.receive(request("process.status", { pids: [10] }), link);
  tableReads[0]?.resolve({ kind: "failed", reason: "timeout", detail: "killed", durationMs: 2_000 });
  await turns(10);
  const reply = replies[0];
  assert.ok(reply?.outcome === "ok" && reply.action === "process.status");
  assert.deepEqual(reply.result, { status: "failed", reason: "timeout" });
});

void test("Windows status fits the deadline with one batch per read in the shared session", async (context) => {
  const first = Promise.withResolvers<ConnectorActionReplyFrame>();
  const second = Promise.withResolvers<ConnectorActionReplyFrame>();
  const third = Promise.withResolvers<ConnectorActionReplyFrame>();
  const pending = [first, second, third];
  const { executor, link, tableReads, clock, diagnostics } = world({ windows: true, onReply: (reply) => pending.shift()?.resolve(reply) });
  const transport = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const scripts: string[] = [];
  const batch = [
    { pid: 10, kind: "identity", startedAt: "2026-09-27T20:59:59.1234569Z" },
    { pid: 11, kind: "identity", startedAt: "2026-09-27T20:59:59.1234570Z" },
    { pid: 12, kind: "absent" },
    { pid: 13, kind: "unread", reason: "access-denied" },
    ...[14, 15, 16].map((pid) => ({ pid, kind: "unread", reason: "identity-unreadable", read: "start-time", exceptionType: "System.InvalidOperationException" })),
  ];
  const retry = [
    { pid: 14, kind: "absent" },
    { pid: 15, kind: "identity", startedAt: "2026-09-27T20:59:59.0000000Z" },
    { pid: 16, kind: "unread", reason: "identity-unreadable", read: "exit-state", exceptionType: "System.InvalidOperationException" },
  ];
  stdin.on("data", (chunk: Buffer) => {
    const { script, id } = JSON.parse(chunk.toString()) as { script: string; id: number };
    scripts.push(script);
    clock.advance(id === 4 ? 2_800 : 400);
    const answer = { status: "done", rows: [batch, retry, [], [batch[4]]][id - 1] };
    const output = { id, exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}\n`, stderr: "" };
    stdout.write(`cairn-task-result:${JSON.stringify(output)}\n`);
  });
  const toStatus = (pids: number[]) => {
    const frame = parseSidecarFrame(JSON.stringify(request("process.status", { pids, identityOnly: true }, 3_000)));
    assert.equal(frame.type, "connector.action.request");
    return frame;
  };
  let starts = 0;
  await withSharedPowerShell(async () => {
    executor.receive(toStatus([10, 11, 12, 13, 14, 15, 16]), link);
    if (tableReads.length > 0) clock.advance(3_000);
    const reply = await first.promise;
    assert.equal(reply.outcome, "ok", reply.outcome === "refused" ? reply.reason.code : undefined);
    assert.ok(reply.outcome === "ok" && reply.action === "process.status");
    assert.equal(reply.result.status, "read");
    const epochSecondMs = Date.parse("2026-09-27T20:59:59Z");
    assert.equal(reply.result.sampledAt, "2026-09-27T21:00:00.000Z");
    assert.deepEqual(reply.result.rows.slice(0, 4), [
      { pid: 10, kind: "identity", startedAtMs: (epochSecondMs * 1_000 + 123_456) / 1_000 },
      { pid: 11, kind: "identity", startedAtMs: (epochSecondMs * 1_000 + 123_457) / 1_000 },
      batch[2], batch[3],
    ]);
    const { rows } = reply.result;
    await context.test("Windows status settles an unreadable PID that exited", () => {
      assert.deepEqual(rows[4], retry[0]);
    });
    await context.test("Windows status settles an unreadable PID that is still running", () => {
      assert.deepEqual(rows[5], { pid: 15, kind: "identity", startedAtMs: epochSecondMs });
    });
    await context.test("Windows status leaves a twice unreadable PID unread", () => {
      assert.deepEqual(rows[6], { pid: 16, kind: "unread", reason: "identity-unreadable" });
      assert.ok(diagnostics.some((line) => line.includes('"read":"exit-state"') && line.includes('"exceptionType":"System.InvalidOperationException"')));
    });
    assert.equal(clock.nowMs, 800);
    executor.receive(toStatus([12]), link);
    const incomplete = await second.promise;
    assert.ok(incomplete.outcome === "ok" && incomplete.action === "process.status");
    assert.deepEqual(incomplete.result, { status: "failed", reason: "unparsed" });
    executor.receive(toStatus([14]), link);
    const outOfTime = await third.promise;
    assert.ok(outOfTime.outcome === "ok" && outOfTime.action === "process.status" && outOfTime.result.status === "read");
    assert.deepEqual(outOfTime.result.rows, [{ pid: 14, kind: "unread", reason: "identity-unreadable" }]);
    assert.ok(diagnostics.some((line) => line.includes('"retry":"skipped","reason":"no-time"')));
  }, {
    platform: "win32",
    startProcess: () => {
      starts += 1;
      return Object.assign(transport, { stdin, stdout, stderr: new PassThrough(), kill: () => transport.emit("exit") });
    },
  });
  assert.equal(starts, 1);
  assert.equal(scripts.length, 4);
  assert.match(scripts[0] ?? "", /ConvertFrom-Json '\[10,11,12,13,14,15,16\]'/u);
  assert.match(scripts[1] ?? "", /ConvertFrom-Json '\[14,15,16\]'/u);
  assert.match(scripts[2] ?? "", /ConvertFrom-Json '\[12\]'/u);
  assert.match(scripts[3] ?? "", /ConvertFrom-Json '\[14\]'/u);
  assert.deepEqual(tableReads, []);
});

void test("expired Windows status reads release their slots and leave later helper work runnable", async () => {
  const active = Promise.withResolvers<void>();
  const expired = [Promise.withResolvers<ConnectorActionReplyFrame>(), Promise.withResolvers<ConnectorActionReplyFrame>()];
  const { executor, link, clock } = world({ windows: true, onReply: (reply) => expired.shift()?.resolve(reply) });
  const [queuedReply, activeReply] = expired;
  assert.ok(queuedReply && activeReply);
  const requests: string[][] = [];
  const killed: number[] = [];
  let finishActive: (() => void) | undefined;
  const status = (pid: number, budgetMs: number) => request("process.status", { pids: [pid], identityOnly: true }, budgetMs);
  await withSharedPowerShell(async () => {
    executor.receive(status(10, 3_000), link);
    await active.promise;
    executor.receive(status(11, 1_000), link);
    const following = runScript(undefined, "independent", "Emit @{}");
    try {
      clock.advance(1_000);
      assert.equal((await queuedReply.promise).outcome, "refused");
      await turns(10);
      assert.equal(executor.observationCount, 1, "the queued read's slot is released at its own deadline");
      assert.deepEqual(killed, [], "expiring a queued request leaves the active helper alone");
      clock.advance(2_000);
      assert.equal((await activeReply.promise).outcome, "refused");
      assert.deepEqual(killed, [0], "expiring the active read retires its helper");
      assert.deepEqual(await following, { answer: { status: "done" } });
      assert.equal(executor.observationCount, 0);
      assert.deepEqual(killed, [0], "the replacement helper is still available");
    } finally {
      if (killed.length === 0) finishActive?.();
    }
  }, { platform: "win32", startProcess: () => {
    const index = requests.length;
    const scripts: string[] = [];
    requests.push(scripts);
    const transport = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    stdin.on("data", (chunk: Buffer) => {
      const { id, script } = JSON.parse(chunk.toString()) as { id: number; script: string };
      scripts.push(script);
      const output = { id, exitCode: 0, stdout: 'cairn-task-result:{"status":"done"}\n', stderr: "" };
      const answer = () => stdout.write(`cairn-task-result:${JSON.stringify(output)}\n`);
      if (index === 0 && scripts.length === 1) { finishActive = answer; active.resolve(); }
      else answer();
    });
    return Object.assign(transport, { stdin, stdout, stderr: new PassThrough(), kill: () => { killed.push(index); return transport.emit("exit"); } });
  } });
  assert.deepEqual(requests.map((scripts) => scripts.length), [1, 1]);
  assert.match(requests[0]?.[0] ?? "", /ConvertFrom-Json '\[10\]'/u);
  assert.match(requests[1]?.[0] ?? "", /cairn-operation: independent/u);
});

void test("Windows shared status verifies live and missing PIDs and rejects uncertain getters", { skip: process.platform !== "win32" }, async () => {
  const missingPid = 2_147_483_647;
  const signal = new AbortController().signal;
  await withSharedPowerShell(async () => {
    const realBatch = await readWindowsProcessStatuses([process.pid, missingPid], signal);
    assert.equal(realBatch.status, "read");
    assert.equal(realBatch.rows[0]?.kind, "identity");
    assert.deepEqual(realBatch.rows[1], { pid: missingPid, kind: "absent" });
    const single = await readWindowsProcessStatuses([process.pid], signal);
    assert.deepEqual(single, { status: "read", rows: [realBatch.rows[0]] });
    const synthetic = await runScript(undefined, "test-status-getters", statusScriptWithUncertainGetters());
    assert.ok("answer" in synthetic);
    assert.deepEqual(synthetic.answer.rows, expectedGetterRows);
  });
});

/** The verdict's same-process test: a valid captured identity whose start repeats on re-read. */
async function captureThenReRead(
  options: Readonly<{ captureAtIso: string; capturedStartMs: number; reReadStartMs: number }>,
) {
  const { executor, link, replies, tableReads, client } = world({ wallClockIso: options.captureAtIso });
  executor.receive(captureRequest(), link);
  client.calls[0]?.resolve({
    process_info: { shell_pid: 10, foreground_processes: [{ pid: 11, name: "2.1.282", argv: MAC_CLAUDE_ARGV }] },
  });
  tableReads[0]?.resolve(tableOk([
    row(10, 1, "zsh"),
    row(11, 10, "2.1.282"),
    row(12, 11, "node", options.capturedStartMs),
  ]));
  await turns(10);
  executor.receive(request("process.status", { pids: [12] }), link);
  tableReads[1]?.resolve(tableOk([row(12, 1, "node", options.reReadStartMs)]));
  await turns(10);
  const [capture, reRead] = replies;
  assert.ok(capture?.outcome === "ok" && capture.action === "pane.processes" && capture.result.status === "observed");
  assert.ok(reRead?.outcome === "ok" && reRead.action === "process.status" && reRead.result.status === "read");
  const identity = capture.result.processes.find((member) => member.pid === 12)?.identity;
  const reReadRow = reRead.result.rows[0];
  return {
    identity,
    sameProcess: identity?.kind === "valid" && reReadRow?.kind === "valid"
      && reReadRow.startedAtMs === identity.startedAtMs,
  };
}

void test("a pid replaced within the start-time resolution of its capture never reads as the captured process", async () => {
  // lstart keeps whole seconds: the child started at 21:00:00.2, the capture ran at 21:00:00.4,
  // and the child's replacement under the same pid started at 21:00:00.7, so both read 21:00:00.
  const recordedSecond = Date.UTC(2026, 8, 27, 21, 0, 0);
  const { identity, sameProcess } = await captureThenReRead({
    captureAtIso: "2026-09-27T21:00:00.400Z",
    capturedStartMs: recordedSecond,
    reReadStartMs: recordedSecond,
  });
  assert.equal(
    sameProcess,
    false,
    "the replacement compares as the captured process, so the kill report would list it as a running survivor",
  );
  assert.deepEqual(identity, { kind: "unread", reason: "started-within-resolution-of-capture", basename: "node" });
});

void test("a long-lived process whose re-read repeats its start time still reads as the same process", async () => {
  const startedMs = Date.UTC(2026, 8, 27, 18, 23, 56);
  const { identity, sameProcess } = await captureThenReRead({
    captureAtIso: "2026-09-27T21:00:00.400Z",
    capturedStartMs: startedMs,
    reReadStartMs: startedMs,
  });
  assert.equal(sameProcess, true);
  assert.deepEqual(identity, { kind: "valid", startedAtMs: startedMs, state: "S", basename: "node" });
});

/** A Windows pane close: the shell 11844 and its claude.exe 12844 are read first, then only the captured pids after the close. */
async function closeOnWindows(afterClose: readonly ReReadProcessRow[], alsoBeforeClose: readonly ProcessTableRow[] = []) {
  let wallClockMs = Date.parse("2026-09-27T21:00:00.000Z");
  const { executor, link, replies, tableReads, statusReads, client, ended, diagnostics, clock } = world({ windows: true, wallClock: () => new Date(wallClockMs) });
  executor.receive(request("pane.close", { paneId: "w1:p1" }, 5_000), link);
  wallClockMs += 2_300;
  clock.advance(2_300);
  assert.equal(tableReads[0]?.timeoutMs, 2_375, "a plain close keeps the half it read before CAI-4086");
  client.calls[0]?.resolve({ process_info: { shell_pid: 11844, foreground_processes: [] } });
  tableReads[0]?.resolve(tableOk([row(900, 1, "herdr.exe"), row(11844, 900, "powershell.exe"), row(12844, 11844, "claude.exe"), ...alsoBeforeClose]));
  await turns(10);
  assert.deepEqual(client.calls.map((call) => call.method), ["pane.process_info", "pane.close"]);
  assert.equal(client.calls[1]?.options.deadline?.remainingMs(), 2_700, "the close keeps the action's whole deadline");
  client.calls[1]?.resolve({});
  await turns(10);
  assert.equal(tableReads.length, 1, "the check after the close never lists every process");
  assert.deepEqual(statusReads[0]?.pids, [11844, 12844, ...alsoBeforeClose.map(entry => entry.pid)]);
  statusReads[0]?.resolve({ status: "read", rows: afterClose });
  await turns(20);
  const reply = replies[0];
  assert.equal(replies.length, 1);
  assert.ok(reply?.outcome === "ok" && reply.action === "pane.close");
  assert.equal(reply.result.accepted, true);
  assert.deepEqual(JSON.parse(diagnostics.find(message => message.includes('"action":"pane-tree-before-close"')) ?? "null"), {
    action: "pane-tree-before-close", requestId: reply.requestId, paneId: "w1:p1", capMs: 2_375, durationMs: 2_300,
    queueWaitMs: null, queryMs: null, queryElapsedMs: null, tableDurationMs: 40, status: "observed", processCount: 2 + alsoBeforeClose.length,
  });
  assert.ok(reply.result.processCapture?.status === "observed");
  assert.equal(reply.result.processCapture.sampledAt, "2026-09-27T21:00:00.000Z");
  assert.deepEqual(reply.result.processCapture.processes.slice(0, 2).map(member => [member.pid, member.parentPid, member.identity]), [
    [11844, 900, { kind: "valid", startedAtMs: 11_844_000, state: "S", basename: "powershell.exe" }],
    [12844, 11844, { kind: "valid", startedAtMs: 12_844_000, state: "S", basename: "claude.exe" }],
  ]);
  const present = afterClose.filter(entry => entry.kind !== "absent").length;
  assert.ok(diagnostics.some(message => message.includes(`captured=${2 + alsoBeforeClose.length} present=${present} ending=${ended.length}`)
    && message.includes('"parentPid":11844') && message.includes('"startedAtMs":12844000')));
  return ended;
}

void test("on Windows, a pane process still running after the close is ended by its pid and start time", async () => {
  assert.deepEqual(await closeOnWindows([{ pid: 11844, kind: "absent" }, { pid: 12844, kind: "absent" }]), [], "a clean close logs zero survivors");
  const ended = await closeOnWindows([{ pid: 11844, kind: "identity", startedAtMs: 11_844_000 }, { pid: 12844, kind: "identity", startedAtMs: 12_844_000 }]);
  assert.deepEqual(ended, [{ pid: 11844, startedAtMs: 11_844_000 }, { pid: 12844, startedAtMs: 12_844_000 }], "the pane's shell and agent outlive the close, as on the install guest");
});

void test("on Windows, a process that cannot be confirmed as the pane's own is left alone after the close", async () => {
  // 11844 now belongs to another process; 12844 is unreadable; 7888 started 30 s before the shell whose pid it names as parent.
  const oneDrive = row(7888, 11844, "OneDrive.exe", 11844 * 1_000 - 30_000);
  const ended = await closeOnWindows(
    [{ pid: 11844, kind: "identity", startedAtMs: 99_999_000 }, { pid: 12844, kind: "unread", reason: "access-denied" }, { pid: 7888, kind: "identity", startedAtMs: oneDrive.kind === "valid" ? oneDrive.startedAtMs : 0 }],
    [oneDrive],
  );
  assert.deepEqual(ended, [], "a reused or unproven pid would end a process outside the pane");
});

/** A close of a two-pane terminal, answering each daemon read by method; `relisted` is every listing after the first. */
async function closeSplitTerminal(relisted?: readonly Readonly<Record<string, string>>[]) {
  const made = world({ windows: true });
  const { executor, link, tableReads, statusReads, client } = made;
  const pane = { pane_id: "w1:p1", terminal_id: "term-a", workspace_id: "w1" };
  const panes = [pane, { ...pane, pane_id: "w1:p2", terminal_id: "term-b" }];
  const shells = [11844, 12844];
  const table = tableOk([row(900, 1, "herdr.exe"), ...shells.map(pid => row(pid, 900, "powershell.exe"))]);
  let listings = 0;
  let processReads = 0;
  const answer = (method: string): Readonly<Record<string, unknown>> => {
    if (method === "pane.list") return { panes: (listings++ === 0 ? panes : relisted) ?? panes };
    if (method === "workspace.list") return { workspaces: [{ workspace_id: "w1", label: "cairn-terminal-one" }] };
    if (method === "pane.process_info") return { process_info: { shell_pid: shells[processReads++], foreground_processes: [] } };
    return method === "pane.get" ? { pane } : {};
  };
  executor.receive(request("terminal.close", { id: "one", paneId: "w1:p1", expectedTerminalId: "term-a" }, 5_000), link);
  let answered = 0;
  for (let round = 0; round < 10; round += 1) {
    await turns(10);
    for (const call of client.calls.slice(answered)) { answered += 1; call.resolve(answer(call.method)); }
    tableReads.forEach(read => read.resolve(table));
    statusReads.forEach(read => read.resolve({ status: "read",
      rows: read.pids.map(pid => ({ pid, kind: "identity" as const, startedAtMs: pid * 1_000 })) }));
  }
  return { ...made, shells };
}

void test("on Windows, a terminal close ends what outlives it in every pane of the workspace", async () => {
  const { replies, ended, shells, tableReads, client } = await closeSplitTerminal();
  assert.equal(tableReads.length, 1, "one table read serves every pane");
  assert.equal(client.calls.filter(call => call.method === "workspace.close").length, 1);
  assert.deepEqual(ended.map(target => target.pid).sort(), shells);
  assert.equal(replies[0]?.outcome, "ok");
});

void test("on Windows, a sibling moved away while a terminal close runs keeps its processes", async () => {
  const { replies, ended, client } = await closeSplitTerminal([
    { pane_id: "w1:p1", terminal_id: "term-a", workspace_id: "w1" },
    { pane_id: "w2:p9", terminal_id: "term-b", workspace_id: "w2" },
  ]);
  assert.equal(client.calls.some(call => call.method === "workspace.close"), false);
  assert.deepEqual(ended, []);
  assert.equal(replies[0]?.outcome, "refused");
});

void test("Windows close reports the requested agent and process limit from one table", async () => {
  for (const shape of ["over-limit", "within-limit", "agent-unread"] as const) {
    const { executor, link, replies, tableReads, statusReads, client } = world({ windows: true });
    const maxProcesses = shape === "within-limit" ? 257 : 256;
    const frame = request("pane.close", { paneId: "w1:p1", processCapture: { agentKind: "claude", maxProcesses } }, 5_000);
    executor.receive(parseSidecarFrame(JSON.stringify(frame)) as ConnectorActionRequestFrame, link);
    client.calls[0]?.resolve({ process_info: { shell_pid: 10, foreground_processes: [
      { pid: 11, name: "claude.exe", argv: ["node_modules/@anthropic-ai/claude-code/bin/claude.exe"] },
    ] } });
    const agentRow: ProcessTableRow = shape === "agent-unread"
      ? { kind: "unread", pid: 11, parentPid: 10, basename: "claude.exe", reason: "access denied" }
      : row(11, 10, "claude.exe");
    tableReads[0]?.resolve(tableOk([row(10, 1, "shell.exe"), agentRow,
      ...Array.from({ length: shape === "agent-unread" ? 1 : 255 }, (_, index) => row(12 + index, 10, "worker.exe"))]));
    await turns(10);
    client.calls[1]?.resolve({});
    await turns(10);
    const statusRead = statusReads[0];
    if (shape === "over-limit") assert.equal(statusRead, undefined, "a tree over the default limit is not ended by identity");
    else {
      assert.equal(statusReads.length, 1, `${shape}: the cleanup after the close still runs`);
      if (shape === "agent-unread") assert.deepEqual(statusRead?.pids, [10, 11, 12]);
      statusRead?.resolve({ status: "read", rows: [] });
    }
    await turns(10);
    const reply = replies[0];
    assert.ok(reply?.outcome === "ok" && reply.action === "pane.close");
    const capture = reply.result.processCapture;
    assert.equal(tableReads.length, 1);
    if (shape !== "within-limit") {
      assert.ok(capture?.status === "unobserved");
      assert.equal(capture.reason, shape === "agent-unread" ? "agent-unread" : "too-many-processes");
    } else {
      assert.ok(capture?.status === "observed");
      assert.equal(capture.processes.length, 257);
      assert.deepEqual(capture.agent, { kind: "identified", pid: 11 });
    }
  }
});

void test("on Windows, a slow or failed check after the close still answers inside the reply reserve with the captured tree", async () => {
  for (const outcome of ["slow", "failed"] as const) {
    const { executor, link, replies, tableReads, statusReads, client, ended, diagnostics, clock } = world({ windows: true });
    executor.receive(request("pane.close", { paneId: "w1:p1" }, 5_000), link);
    client.calls[0]?.resolve({ process_info: { shell_pid: 11844, foreground_processes: [] } });
    tableReads[0]?.resolve(tableOk([row(900, 1, "herdr.exe"), row(11844, 900, "powershell.exe")]));
    await turns(10);
    client.calls[1]?.resolve({});
    await turns(10);
    if (outcome === "failed") statusReads[0]?.resolve({ status: "failed", reason: "exit" });
    else clock.advance(5_000 - 250);
    await turns(10);
    const reply = replies[0];
    assert.ok(reply?.outcome === "ok" && reply.action === "pane.close", `${outcome}: the close answers rather than timing out`);
    assert.equal(reply.result.processCapture?.status, "observed", `${outcome}: the sidecar still gets the tree to check itself`);
    assert.equal(statusReads[0]?.signal.aborted, true, `${outcome}: the check stops once the close has answered`);
    assert.deepEqual(ended, []);
    assert.ok(diagnostics.some(message => message.includes("captured=1 present=unobserved")), `${outcome}: survivors stay unconfirmed`);
  }
});

void test("a Windows pre-close read logs its cap, duration and failure reason", async () => {
  const rows = [
    { reason: "table-timeout", budgetMs: 5_000, capMs: 2_875 },
    { reason: "unread-parent-chain", budgetMs: 5_000, capMs: 2_875 },
    { reason: "failed", budgetMs: 5_000, capMs: 2_875 },
    // Plain closes from an older sidecar keep half the budget, whether or not the shared split is larger.
    { reason: undefined, budgetMs: 1_500, capMs: 625 },
    { reason: undefined, budgetMs: 5_000, capMs: 2_375 },
  ] as const;
  for (const { reason, budgetMs, capMs } of rows) {
    const { executor, link, client, tableReads, statusReads, replies, diagnostics } = world({ windows: true });
    const frame = reason === undefined ? request("pane.close", { paneId: "w1:p1" }, budgetMs)
      : request("pane.close", { paneId: "w1:p1", processCapture: { agentKind: "unknown", maxProcesses: 256 } }, budgetMs);
    executor.receive(parseSidecarFrame(JSON.stringify(frame)) as ConnectorActionRequestFrame, link);
    if (reason === "failed") client.calls[0]?.reject(new Error("process info unavailable"));
    else client.calls[0]?.resolve({ process_info: { shell_pid: 11844, foreground_processes: [] } });
    tableReads[0]?.resolve(reason === "table-timeout"
      ? { kind: "failed", reason: "timeout", detail: "table command timed out", durationMs: 123 }
      : reason === undefined ? tableOk([row(900, 1, "herdr.exe"), row(11844, 900, "powershell.exe")])
      : tableOk([{ kind: "unread", pid: 11844, parentPid: undefined, basename: undefined, reason: "unread ancestry" }]));
    await turns(10);
    const result = JSON.parse(diagnostics.find(message => message.includes('"action":"pane-tree-before-close"')) ?? "null") as Record<string, unknown> | null;
    assert.deepEqual([result?.status, result?.reason, result?.capMs],
      reason === undefined ? ["observed", undefined, capMs] : ["unobserved", reason, capMs]);
    client.calls[1]?.resolve({});
    await turns(10);
    assert.equal(statusReads.length, reason === undefined ? 1 : 0);
    statusReads[0]?.resolve({ status: "read", rows: [] });
    await turns(10);
    const reply = replies[0];
    assert.ok(reply?.outcome === "ok" && reply.action === "pane.close");
    const capture = reply.result.processCapture;
    assert.deepEqual(capture?.status === "unobserved" ? capture.reason : capture?.status,
      reason === "failed" ? undefined : reason ?? "observed", "the stop report gets the read's own reason");
  }
});

void test("Windows pane close captures process identity through the shared PowerShell worker", async () => {
  const transport = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const scripts: string[] = [];
  const diagnostics: string[] = [];
  stdin.on("data", (chunk: Buffer) => {
    const { script, id } = JSON.parse(chunk.toString()) as { script: string; id: number };
    scripts.push(script);
    const table = JSON.stringify([{ ProcessId: 11844, ParentProcessId: 900, Name: "shell.exe", CreationDate: "2026-09-27T20:59:59.1234560Z" }]);
    const answer = { status: "done", queryMs: 29, table: scripts.length === 1 ? table : "" };
    const output = { id, exitCode: 0, stdout: `cairn-task-result:${JSON.stringify(answer)}\n`, stderr: "" };
    stdout.write(`cairn-task-result:${JSON.stringify(output)}\n`);
  });
  await withSharedPowerShell(async () => {
    for (const expectedIdentity of [Date.parse("2026-09-27T20:59:59Z") + 123.456, undefined]) {
      const reply = Promise.withResolvers<ConnectorActionReplyFrame>();
      const methods: string[] = [];
      const link = { send: (text: string) => reply.resolve(JSON.parse(text) as ConnectorActionReplyFrame) };
      const executor = new ActionExecutor({
        nodeId: NODE_ID, isCurrentLink: () => true, maxBudgetMilliseconds: 10_000, maxOutstandingActions: 4,
        onDiagnostic: (message) => diagnostics.push(message),
        wallClock: () => new Date("2026-09-27T21:00:00Z"),
        client: { request: (_nodeId, method, _params, _expected, options) => {
          methods.push(method);
          options?.admission?.admit();
          options?.onAdmitted?.(7);
          return Promise.resolve(method === "pane.process_info" ? { process_info: { shell_pid: 11844, foreground_processes: [] } } : {});
        } },
        processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 4096 },
      });
      executor.receive(request("pane.close", { paneId: "w1:p1" }, 5000), link);
      const result = await reply.promise;
      assert.ok(result.outcome === "ok" && result.action === "pane.close");
      assert.deepEqual(methods, ["pane.process_info", "pane.close"]);
      const { processCapture } = result.result;
      if (expectedIdentity === undefined) {
        assert.equal(processCapture, undefined);
      } else {
        assert.equal(processCapture?.status, "observed");
        assert.deepEqual(processCapture.processes, [{
          pid: 11844, parentPid: 900, label: "relationship-unknown",
          identity: { kind: "valid", startedAtMs: expectedIdentity, basename: "shell.exe" },
        }]);
      }
    }
  }, { platform: "win32", startProcess: () =>
    Object.assign(transport, { stdin, stdout, stderr: new PassThrough(), kill: () => transport.emit("exit") }) });
  for (const diagnostic of diagnostics.filter(message => message.includes('"action":"pane-tree-before-close"'))) {
    const capture = JSON.parse(diagnostic) as Record<string, unknown>;
    assert.ok(typeof capture.queueWaitMs === "number" && capture.queueWaitMs >= 0);
    assert.equal(capture.queryMs, 29);
  }
  assert.equal(diagnostics.filter(message => message.includes('"action":"pane-tree-before-close"')).length, 2);
  assert.equal(scripts.length, 3);
  assert.match(scripts[0] ?? "", /Stopwatch\]::StartNew\(\)[\s\S]*Get-CimInstance[\s\S]*queryMs = \$queryClock\.Elapsed\.TotalMilliseconds/u);
  assert.match(scripts[1] ?? "", /GetProcessById/u, "the check after the close reads only the captured pids in the same session");
});

async function windowsGeminiMark(context: { after(cleanup: () => Promise<void>): void }) {
  const root = await mkdtemp(join(tmpdir(), "cairn-agent-w1-"));
  const stores: StartAttempts[] = [];
  // Windows cannot remove a folder that holds an open database.
  context.after(async () => { for (const store of stores) store.close(); await rm(root, { recursive: true, force: true }); });
  const argv = [join(root, "agy.exe"), "--model", "gemini"];
  const argvDigest = createHash("sha256").update(JSON.stringify(argv)).digest("hex");
  const recordPath = join(root, "start.json");
  const record = { processId: 11, argvDigest, clockBeforeStartMs: 11_000, clockAfterStartMs: 11_400 };
  const marker = { link: argv[0]!, script: join(root, "launch"), argvDigest, record: recordPath,
    childEnv: geminiChildEnvironment("http://127.0.0.1:18470") };
  const write = async (value: unknown) => {
    await rm(`${recordPath}.started`, { force: true });
    await writeFile(recordPath, typeof value === "string" ? value : JSON.stringify(value));
  };
  await write(record);
  return { root, argv, record, marker, write, stores };
}

void test("Windows Gemini proof accepts only the process of the starter's record", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const { record, marker, write } = await windowsGeminiMark(context);
  let isPrivate = true;
  const privacy = { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(isPrivate) };
  const prove = (pid = 11, startedAtMs = 11_000, mark: LaunchMarker & { childEnv: GeminiChildEnvironment } = marker) =>
    isMarkedGeminiAgent(mark, { pid, startedAtMs }, {
      platform: "win32", windowsPrivacy: privacy, onDiagnostic: () => {},
      readEnvironment: () => assert.fail("Windows never reads a process environment"),
    });
  assert.equal(await prove(12), false);
  assert.equal(await prove(11, 9_999), false);
  assert.equal(await prove(11, 12_401), false);
  assert.equal(await prove(11, 11_000, { ...marker, argvDigest: "0".repeat(64) }), false);
  isPrivate = false;
  assert.equal(await prove(), undefined);
  isPrivate = true;
  // Only a list that was read and lets another account in says the record is not ours; a check that fails says nothing.
  for (const [reading, verdict] of [["open", false], ["unread", undefined], ["private", true]] as const) {
    await write(record);
    Object.assign(privacy, { filePrivacy: () => Promise.resolve(reading) });
    assert.equal(await prove(), verdict, reading);
  }
  Object.assign(privacy, { filePrivacy: () => Promise.reject(new Error("PowerShell did not start")) });
  assert.equal(await prove(), undefined);
  Object.assign(privacy, { filePrivacy: undefined, fileIsPrivate: () => Promise.resolve(false) });
  assert.equal(await prove(), undefined);
  Object.assign(privacy, { fileIsPrivate: () => Promise.resolve(true) });
  for (const unreadable of ["{", "null", { ...record, clockBeforeStartMs: undefined }, { ...record, clockAfterStartMs: 10_999 }]) {
    await write(unreadable);
    assert.equal(await prove(), undefined);
  }
  for (const edge of [10_000, 12_400]) {
    await write(record);
    assert.equal(await prove(11, edge), true);
  }
  await write(record);
  assert.equal(await prove(11, 11_200), true);
  // Every call reads the files again, as a restarted connector does.
  assert.equal(await prove(11, 11_200), true);
  assert.equal(await prove(11, 11_201), false);
  // The start time kept beside it does not stand in for a removed record.
  await rm(marker.record);
  assert.equal(await prove(11, 11_200), undefined);
  const shell = row(10, 5, "pwsh.exe");
  assert.equal(windowsHerdrIdentity([row(5, 1, "herdr.exe"), shell], 10), "windows:5:5000");
  assert.equal(windowsHerdrIdentity([row(5, 1, "other.exe", 10_001), shell], 10), undefined);
  assert.equal(windowsHerdrIdentity([shell], 10), undefined);
});

void test("Windows Gemini capture proves the pane's agent after a connector restart", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const { root, argv, marker, stores } = await windowsGeminiMark(context);
  const pane = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
  const launch = { ...marker, leg: "leg", notBeforeMs: 10_000 };
  const before = new StartAttempts(root, NODE_ID);
  assert.equal(before.consumeCreate("attempt", 7), true);
  before.bind("attempt", 7, pane);
  assert.equal(before.consumeStart("attempt", 7, pane.paneId, pane.terminalId,
    { result: { paneId: pane.paneId, agentId: pane.terminalId, sessionId: null }, launch }), true);
  before.sampleStart("attempt", 7, pane.paneId, { pid: 11, startedAtMs: 11_000 }, true, undefined, "windows:5:5000");
  before.close();
  const attempts = new StartAttempts(root, NODE_ID);
  stores.push(attempts);
  const info = { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, name: "agy.exe", argv }] };
  const table = tableOk([row(5, 1, "herdr.exe"), row(10, 5, "pwsh.exe"), row(12, 10, "node.exe"), row(11, 12, "agy.exe")]);
  // The claim names the starter, which Herdr doesn't list.
  await writeFile(join(root, "launch.claim-12"), "");
  let identityReadable = false;
  let reads = 0;
  const clock = new StepClock();
  const capture = async (starterListed = true) => {
    const reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
    const link: ActionControlLink = { send: text => reply.resolve(parseConnectorFrame(text)) };
    const executor = new ActionExecutor({
      nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 1, platform: "win32", startAttempts: attempts,
      clock: clock.clock, timer: clock.timer,
      isCurrentLink: candidate => candidate === link, currentLaunchConnection: () => ({ link, generation: 7 }),
      client: { request: (_node, method) => Promise.resolve(method === "pane.get"
        ? { pane: { workspace_id: pane.workspaceId, terminal_id: pane.terminalId } } : { process_info: info }) },
      startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info),
        readStartedAtMs: pid => Promise.resolve(pid * 1_000) }),
      windowsPrivacy: { fileIsPrivate: () => Promise.resolve(true), makePrivateDirectory: () => Promise.resolve(true) },
      // The first read is the capture's own table, the second names Herdr.
      processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 1_000_000,
        read: () => Promise.resolve((reads += 1) % 2 === 0 && !identityReadable
          ? { kind: "failed", reason: "timeout", detail: "none", durationMs: 1 } : table) },
    });
    executor.receive(request("pane.processes", { paneId: pane.paneId, agentKind: "gemini", maxProcesses: 16 }, 1_000), link);
    const frame = await reply.promise;
    assert.ok(frame.type === "connector.action.reply" && frame.action === "pane.processes" && frame.outcome === "ok");
    assert.equal(frame.result.status, "observed");
    if (frame.result.agent?.kind === "identified" && starterListed) {
      assert.equal(frame.result.processes.find(member => member.pid === 12)?.label, "launcher");
    }
    return frame.result.agent?.kind;
  };
  assert.equal(await capture(), "unknown");
  identityReadable = true;
  assert.equal(await capture(), "identified");
  // The starter only names a label: a folder that can't be listed keeps the proven agent.
  const held = context.mock.method(fsPromises, "readdir", () => Promise.reject(Object.assign(new Error("held"), { code: "EPERM" })));
  syncBuiltinESMExports();
  context.after(() => { held.mock.restore(); syncBuiltinESMExports(); });
  assert.equal(await capture(false), "identified");
});


const WINDOWS_PANE = { workspaceId: "w1", paneId: "w1:p1", terminalId: "term-1" };
const WINDOWS_TABLE = tableOk([row(5, 1, "herdr.exe"), row(10, 5, "pwsh.exe"), row(11, 10, "agy.exe")]);

/** One Gemini capture by a connector that knows only what is on disk. */
function captureOnWindows(attempts: StartAttempts, argv: readonly string[],
  options: Readonly<{ clock?: StepClock; duringCheck?: () => void }> = {}) {
  const info = { shell_pid: 10, foreground_process_group_id: 11, foreground_processes: [{ pid: 11, name: "agy.exe", argv }] };
  const reply = Promise.withResolvers<ReturnType<typeof parseConnectorFrame>>();
  const link: ActionControlLink = { send: text => reply.resolve(parseConnectorFrame(text)) };
  const clock = options.clock ?? new StepClock();
  const executor = new ActionExecutor({
    nodeId: NODE_ID, maxBudgetMilliseconds: 60_000, maxOutstandingActions: 1, platform: "win32", startAttempts: attempts,
    clock: clock.clock, timer: clock.timer,
    isCurrentLink: candidate => candidate === link, currentLaunchConnection: () => ({ link, generation: 7 }),
    client: { request: (_node, method) => Promise.resolve(method === "pane.get"
      ? { pane: { workspace_id: WINDOWS_PANE.workspaceId, terminal_id: WINDOWS_PANE.terminalId } } : { process_info: info }) },
    startProcessReader: new AgentProcessReader({ readProcessInfo: () => Promise.resolve(info),
      readStartedAtMs: pid => Promise.resolve(pid * 1_000) }),
    windowsPrivacy: { makePrivateDirectory: () => Promise.resolve(true),
      fileIsPrivate: () => { options.duringCheck?.(); return Promise.resolve(true); } },
    processTable: { platform: "windows", identityPlatform: "windows", maxBufferBytes: 1_000_000, read: () => Promise.resolve(WINDOWS_TABLE) },
  });
  return { executor, link, run: async (budgetMs: number) => {
    executor.receive(request("pane.processes", { paneId: WINDOWS_PANE.paneId, agentKind: "gemini", maxProcesses: 16 }, budgetMs), link);
    const frame = await reply.promise;
    assert.ok(frame.type === "connector.action.reply" && frame.action === "pane.processes");
    // An action that ran out of its budget has no result at all.
    if (frame.outcome !== "ok") return "no-answer";
    assert.equal(frame.result.status, "observed");
    return frame.result.agent?.kind;
  } };
}

async function sampledWindowsLaunch(context: { after(cleanup: () => Promise<void>): void }) {
  const fixture = await windowsGeminiMark(context);
  const attempts = new StartAttempts(fixture.root, NODE_ID);
  fixture.stores.push(attempts);
  attempts.consumeCreate("attempt", 7);
  attempts.bind("attempt", 7, WINDOWS_PANE);
  const launch = { ...fixture.marker, leg: "leg", notBeforeMs: 10_000 };
  assert.equal(attempts.consumeStart("attempt", 7, WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId,
    { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: null }, launch }), true);
  attempts.sampleStart("attempt", 7, WINDOWS_PANE.paneId, { pid: 11, startedAtMs: 11_000 }, true, undefined, "windows:5:5000");
  return { ...fixture, attempts, launch };
}

void test("a Windows Gemini proof has five seconds, and never more than the action has left", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const { argv, attempts } = await sampledWindowsLaunch(context);
  // Each row: how long the access list check takes on the stepped clock.
  const recover = async (checkMs: number) => {
    const clock = new StepClock();
    let spent = false;
    const { executor, link } = captureOnWindows(attempts, argv, { clock,
      duringCheck: () => { if (!spent) clock.advance(checkMs); spent = true; } });
    executor["managedLaunchLegs"].set(link, "leg");
    return await executor.readLaunchProof(WINDOWS_PANE) !== undefined;
  };
  assert.equal(await recover(4_900), true);
  assert.equal(await recover(5_100), false);
  const capture = async (checkMs: number, budgetMs: number) => {
    const clock = new StepClock();
    let spent = false;
    const { run } = captureOnWindows(attempts, argv, { clock,
      duringCheck: () => { if (!spent) clock.advance(checkMs); spent = true; } });
    return await run(budgetMs);
  };
  assert.equal(await capture(900, 1_000), "identified");
  assert.equal(await capture(1_100, 1_000), "no-answer");
});

void test("a restart inside a half claim's few seconds settles the launch later without a second restart", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-recheck-"));
  let attempts = new StartAttempts(root, NODE_ID);
  context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
  const launches = join(root, "gemini-windows");
  await mkdir(launches);
  attempts.consumeCreate("attempt", 7);
  attempts.bind("attempt", 7, WINDOWS_PANE);
  const launcher = prepareGeminiWindowsLauncher({ root: launches, shell: "ps", executable: process.execPath,
    args: ["-e", ""], childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), variables: {} })!;
  assert.equal(attempts.journalLaunch("attempt", 7, WINDOWS_PANE.paneId, "lane", () => attempts.consumeStart("attempt", 7,
    WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId, { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: null },
      launch: { ...launcher.marker, leg: "leg", notBeforeMs: 1 } }), "attempt"), "ok");
  assert.equal(await takeGeminiArguments(launcher.marker.script), true);
  attempts.close();
  context.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  const reported: string[] = [];
  attempts = new StartAttempts(root, NODE_ID, undefined, message => { reported.push(message); });
  assert.equal(attempts.launchSettlement("attempt")?.kind, undefined);
  // The first recheck can't read the records at all.
  const broken = context.mock.method(process.getBuiltinModule("node:sqlite").DatabaseSync.prototype, "prepare",
    () => { throw new Error("database is locked"); });
  context.mock.timers.tick(60_000);
  broken.mock.restore();
  assert.deepEqual(reported, ["Unfinished launches could not be read."]);
  context.mock.timers.tick(60_000);
  assert.equal(attempts.launchSettlement("attempt")?.kind, "fenced");
  assert.deepEqual(await readdir(launches), []);
});

void test("only Windows leaves a marker folder in place when its process has exited", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const root = await mkdtemp(join(tmpdir(), "cairn-retire-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const retire = async (platform: NodeJS.Platform) => {
    // Named as a marker folder, so only the call site can keep it.
    const folder = join(root, `cairn-agent-${platform}`);
    await mkdir(folder);
    const marker = { link: join(folder, "agy"), script: "", argvDigest: "" };
    const executor = new ActionExecutor({ nodeId: NODE_ID, maxBudgetMilliseconds: 2_000, maxOutstandingActions: 1, platform,
      isCurrentLink: () => true, client: { request: () => Promise.resolve({}) } });
    const settled = await executor["reportReadyStart"]({ link: { send: () => {} } } as never, {
      verifiedSample: () => ({ marker, process: { pid: 2_147_483_600, startedAtMs: 1 } }),
      readyProof: () => ({ pid: 2_147_483_600 }),
    } as never, "attempt", { paneId: "p", terminalId: "t", workspaceId: "w" }, 7);
    assert.deepEqual(settled, { kind: "ready", attemptId: "attempt", process: "exited" });
    return folder;
  };
  const kept = await retire("win32");
  const removed = await retire("linux");
  while (existsSync(removed)) await new Promise(setImmediate);
  assert.ok(existsSync(kept));
});

// The design's order, step by step: what is on disk when the connector goes, and what the next one does with it.
// `settled`: the restart cleanup ended it. `swept`: what an old launch's sweep leaves of what the cleanup left.
const GONE_AFTER = [
  { step: "1 the route is verified", bound: false, args: false, sent: false, ran: false, sampled: false, settled: false, swept: "nothing" },
  { step: "2 the attempt is bound", bound: true, args: false, sent: false, ran: false, sampled: false, settled: false, swept: "nothing" },
  { step: "3 the arguments file is written", bound: true, args: true, sent: false, ran: false, sampled: false, settled: false, swept: "mark" },
  { step: "4 the line is sent", bound: true, args: true, sent: true, ran: false, sampled: false, settled: true, swept: "nothing" },
  { step: "5 the starter has taken and not yet claimed", bound: true, args: true, sent: true, ran: "taken", sampled: false, settled: false, swept: "never-ran" },
  { step: "6 the starter has claimed", bound: true, args: true, sent: true, ran: "claimed", sampled: false, settled: false, swept: "all" },
  { step: "7 agy runs, no record yet", bound: true, args: true, sent: true, ran: "running", sampled: false, settled: false, swept: "all" },
  { step: "8 agy ran and its starter ended", bound: true, args: true, sent: true, ran: "agy", sampled: false, settled: true, swept: "nothing" },
  { step: "9 the launch was proven and has ended", bound: true, args: true, sent: true, ran: "agy", sampled: true, settled: true, swept: "nothing" },
] as const;

for (const gone of GONE_AFTER) {
  void test(`the connector gone after step ${gone.step} leaves nothing that a restart takes wrongly`, {
    timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
  }, async context => {
    const root = await mkdtemp(join(tmpdir(), "cairn-gone-"));
    let attempts = new StartAttempts(root, NODE_ID);
    context.after(async () => { attempts.close(); await rm(root, { recursive: true, force: true }); });
    // Where the connector keeps them, so that the restart cleanup finds them.
    const launches = join(root, "gemini-windows");
    await mkdir(launches);
    if (gone.bound) { attempts.consumeCreate("attempt", 7); attempts.bind("attempt", 7, WINDOWS_PANE); }
    const launcher = !gone.args ? undefined : prepareGeminiWindowsLauncher({ root: launches, shell: "ps", executable: process.execPath,
      args: ["-e", ""], childEnv: geminiChildEnvironment("http://127.0.0.1:18470"), variables: {} })!;
    if (launcher !== undefined && gone.sent) {
      // The connector's own start, whose attempt is its request, is what the restart cleanup ends.
      assert.equal(attempts.journalLaunch("attempt", 7, WINDOWS_PANE.paneId, "lane", () => attempts.consumeStart("attempt", 7,
        WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId, { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: null },
          launch: { ...launcher.marker, leg: "leg", notBeforeMs: 1 } }), "attempt"), "ok");
    }
    const file = launcher?.marker.script;
    if (gone.ran === "taken") assert.equal(await takeGeminiArguments(file!), true);
    if (gone.ran === "claimed" || gone.ran === "running") {
      assert.equal(await takeGeminiArguments(file!), true);
      // This process stands for the starter.
      const claim = file!.replace(/args\.json$/u, `claim-${process.pid}`);
      await rename(file!, claim);
      if (gone.ran === "running") await link(claim, file!.replace(/args\.json$/u, "go"));
    }
    if (gone.ran === "agy") {
      assert.equal(await runGeminiStarter(file!, process.env, () => {}), 0);
      // The claim names this process; a starter that has ended has another, which runs nowhere.
      await rename(file!.replace(/args\.json$/u, `claim-${process.pid}`), file!.replace(/args\.json$/u, "claim-2147483600"));
    }
    // The record names the real child; the sample is of the fixed process that the fake table lists.
    if (gone.sampled) attempts.sampleStart("attempt", 7, WINDOWS_PANE.paneId, { pid: 11, startedAtMs: 11_000 }, true, undefined, "windows:5:5000");

    attempts.close();
    attempts = new StartAttempts(root, NODE_ID);
    const argv = [process.execPath, "-e", ""];
    const { run } = captureOnWindows(attempts, argv);
    // Must not: count a process as proven without a record that names it.
    assert.equal(await run(2_000), "unknown");
    // Must not: write again for an attempt of the old connection.
    if (gone.bound && !gone.sent) {
      const read = attempts.read("attempt", false, 8);
      assert.equal(read.kind === "bound" && read.start, "revoked");
    }
    assert.equal(attempts.launchSettlement("attempt")?.kind, gone.settled ? "fenced" : undefined);
    const before = (await readdir(launches)).sort();
    await expireGeminiLaunches(launches, 0, Date.now() + 60_000);
    // Removes: an input nobody claimed. Must not: touch a claimed launch, or forget that one never ran.
    const after = (await readdir(launches)).sort();
    if (gone.swept === "all") assert.deepEqual(after, before);
    else assert.deepEqual(after.map(name => name.slice(37)), { "never-ran": ["go", "never-ran"], mark: ["never-ran"], nothing: [] }[gone.swept]);
    if (file !== undefined) {
      // Must not: let a line still in the shell, or typed again, run a second agy.
      assert.equal(await runGeminiStarter(file, process.env, () => {}), 1);
    }
  });
}

void test("the Windows unrouted check proves agy from the starter's record and keeps that through a slow read", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const { root, argv, marker, stores } = await windowsGeminiMark(context);
  await writeFile(`${marker.script}.claim-${process.pid}`, "");
  const attempts = new StartAttempts(root, NODE_ID);
  stores.push(attempts);
  attempts.consumeCreate("attempt", 7);
  attempts.bind("attempt", 7, WINDOWS_PANE);
  assert.equal(attempts.consumeStart("attempt", 7, WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId,
    { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: null },
      launch: { ...marker, leg: "leg", notBeforeMs: 10_000 }, daemonIdentity: "windows:5:5000" }), true);
  const clock = new StepClock();
  let pid = 11;
  let slow = false;
  let slowList = false;
  const detector = new UnroutedGemini({
    attempts, clock: clock.clock, processStartResolutionMs: 0.001, generation: () => 7,
    coverage: () => ({ served: true, baseUrl: "http://127.0.0.1:18470" }), daemonIdentity: () => "windows:5:5000",
    listedAgent: () => undefined, timer: () => {}, diagnose: () => {}, signal: () => assert.fail("nothing is stopped"),
    windows: { prepare: () => Promise.resolve(),
      privacy: { makePrivateDirectory: () => Promise.resolve(true), fileIsPrivate: () => { if (slowList) clock.advance(WINDOWS_GEMINI_LIST_PROOF_MS + 1); return Promise.resolve(true); } } },
    read: method => Promise.resolve(method === "pane.get"
      ? { pane: { pane_id: WINDOWS_PANE.paneId, terminal_id: WINDOWS_PANE.terminalId, workspace_id: WINDOWS_PANE.workspaceId, agent: "agy" } }
      : { process_info: { shell_pid: 10, foreground_process_group_id: pid, foreground_processes: [{ pid, name: "agy.exe", argv }] } }),
    readBirth: target => {
      if (slow) clock.advance(WINDOWS_GEMINI_LIST_PROOF_MS + 1);
      return Promise.resolve({ pid: target, startedAtMs: 11_000 });
    },
  });
  const check = () => detector.refusal(WINDOWS_PANE.paneId, 7, Deadline.after(5_000, clock.clock));
  assert.equal(await check(), undefined);
  slowList = true;
  assert.equal(await check(), undefined);
  slowList = false;
  slow = true;
  assert.equal(await check(), undefined);
  // Another process gets no credit for the first one's proof.
  pid = 12;
  assert.equal(await check(), "agy-could-not-check");
  slow = false;
  assert.equal(await check(), "unrouted-agy");
});

void test("one idle Windows gateway agy is proven once, and again only when what was proven changes", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const { root, argv, marker, stores } = await windowsGeminiMark(context);
  await writeFile(`${marker.script}.claim-${process.pid}`, "");
  const attempts = new StartAttempts(root, NODE_ID);
  stores.push(attempts);
  attempts.consumeCreate("attempt", 7);
  attempts.bind("attempt", 7, WINDOWS_PANE);
  assert.equal(attempts.consumeStart("attempt", 7, WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId,
    { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: null },
      launch: { ...marker, leg: "leg", notBeforeMs: 10_000 }, daemonIdentity: "windows:5:5000" }), true);
  const clock = new StepClock();
  let session: string | undefined;
  let calls = 0;
  const counted = () => { calls += 1; return Promise.resolve(true); };
  let status = "idle";
  let shown: readonly string[] = argv;
  let pid = 11;
  const detector = new UnroutedGemini({
    attempts, clock: clock.clock, processStartResolutionMs: 0.001, generation: () => 7,
    coverage: () => ({ served: true, baseUrl: "http://127.0.0.1:18470" }), daemonIdentity: () => "windows:5:5000",
    listedAgent: () => undefined, timer: () => {}, diagnose: () => {}, signal: () => {},
    readTable: () => assert.fail("no process table for a listed agy"),
    windows: { prepare: () => Promise.resolve(),
      privacy: { makePrivateDirectory: counted, fileIsPrivate: counted } },
    read: method => Promise.resolve(method === "pane.get"
      ? { pane: { pane_id: WINDOWS_PANE.paneId, terminal_id: WINDOWS_PANE.terminalId, workspace_id: WINDOWS_PANE.workspaceId, agent: "agy", ...(session !== undefined && { agent_session: { agent: "agy", kind: "id", source: herdrSessionSourceFor("gemini"), value: session } }) } }
      : { process_info: { shell_pid: 10, foreground_process_group_id: pid, foreground_processes: [{ pid, name: "agy.exe", argv: shown }] } }),
    readBirth: target => {
      calls += 1;
      return Promise.resolve({ pid: target, startedAtMs: 11_000 });
    },
  });
  const lists = async (count: number) => {
    const before = calls;
    for (let turn = 0; turn < count; turn += 1) {
      detector.observe([{ pane_id: WINDOWS_PANE.paneId, terminal_id: WINDOWS_PANE.terminalId, workspace_id: WINDOWS_PANE.workspaceId,
        agent: "agy", agent_status: status }] as never, 7);
      while (detector["observing"].size > 0) await new Promise(setImmediate);
    }
    return calls - before;
  };
  // A start time and two access list reads.
  assert.equal(await lists(1), 3);
  assert.equal(await lists(5), 0);
  // A write rests on that proof: a full one would outlast the prompt's own time, and another process is refused.
  const write = () => detector.refusal(WINDOWS_PANE.paneId, 7, Deadline.after(2_000, clock.clock), undefined, undefined, undefined, true);
  const proofCalls = calls;
  assert.equal(await write(), undefined);
  assert.equal(calls, proofCalls);
  const proven = pid;
  pid = proven + 1;
  assert.notEqual(await write(), undefined);
  pid = proven;
  assert.ok(await lists(1) > 0);
  // A new agy has no conversation until its first prompt: that one appearing is the same process and launch.
  session = "44444444-4444-4444-8444-444444444444";
  const before1 = calls;
  assert.equal(await write(), undefined);
  assert.equal(calls, before1);
  // Herdr naming another conversation is a new key, with the same process and arguments.
  session = "55555555-5555-4555-8555-555555555555";
  assert.ok(await lists(1) > 0);
  session = undefined;
  assert.equal(await lists(1), 3);
  // A status change is not another agy.
  status = "working";
  assert.equal(await lists(3), 0);
  // A write asks for itself.
  const before = calls;
  assert.equal(await detector.refusal(WINDOWS_PANE.paneId, 7, Deadline.after(5_000, clock.clock)), undefined);
  assert.equal(calls - before, 3);
  // The starter is gone, so the same ID may be another process now.
  await rm(`${marker.script}.claim-${process.pid}`);
  await writeFile(`${marker.script}.claim-2147483600`, "");
  detector["lastStatus"].get(WINDOWS_PANE.paneId)!.starter = 2_147_483_600;
  assert.ok(await lists(1) > 0);
  // A reused ID under another conversation, then with another marker's arguments, earns nothing from the old proof.
  for (const other of [[...argv, "--conversation", "33333333-3333-4333-8333-333333333333"], [...argv, "--settings", "other"]]) {
    shown = other;
    assert.ok(await lists(1) > 0 || detector["lastStatus"].get(WINDOWS_PANE.paneId)?.status !== "verified");
    assert.notEqual(detector["lastStatus"].get(WINDOWS_PANE.paneId)?.status, "verified");
  }
});

void test("a Windows proof that can't be read refuses, stops nothing and marks no conversation", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  const { root, argv, marker, stores } = await windowsGeminiMark(context);
  await writeFile(`${marker.script}.claim-${process.pid}`, "");
  const attempts = new StartAttempts(root, NODE_ID);
  stores.push(attempts);
  attempts.consumeCreate("attempt", 7);
  attempts.bind("attempt", 7, WINDOWS_PANE);
  assert.equal(attempts.consumeStart("attempt", 7, WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId,
    { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: null },
      launch: { ...marker, leg: "leg", notBeforeMs: 10_000 }, daemonIdentity: "windows:5:5000" }), true);
  const clock = new StepClock();
  const session = "33333333-3333-4333-8333-333333333333";
  const counted = () => Promise.resolve(true);
  const shown: readonly string[] = argv;
  const pid = 11;
  const detector = new UnroutedGemini({
    attempts, clock: clock.clock, processStartResolutionMs: 0.001, generation: () => 7,
    coverage: () => ({ served: true, baseUrl: "http://127.0.0.1:18470" }), daemonIdentity: () => "windows:5:5000",
    listedAgent: () => undefined, timer: () => {}, diagnose: () => {}, signal: () => assert.fail("nothing is stopped"),
    windows: { prepare: () => Promise.resolve(),
      privacy: { makePrivateDirectory: counted, fileIsPrivate: counted, filePrivacy: () => Promise.resolve("unread" as const) } },
    read: method => Promise.resolve(method === "pane.get"
      ? { pane: { pane_id: WINDOWS_PANE.paneId, terminal_id: WINDOWS_PANE.terminalId, workspace_id: WINDOWS_PANE.workspaceId, agent: "agy", agent_session: { agent: "agy", kind: "id", source: herdrSessionSourceFor("gemini"), value: session } } }
      : { process_info: { shell_pid: 10, foreground_process_group_id: pid, foreground_processes: [{ pid, name: "agy.exe", argv: shown }] } }),
    readBirth: target => {
      return Promise.resolve({ pid: target, startedAtMs: 11_000 });
    },
  });
  const marked: unknown[] = [];
  attempts.recordUnclearGeminiConversation = (...args) => { marked.push(args); };
  assert.equal(await detector.refusal(WINDOWS_PANE.paneId, 7, Deadline.after(5_000, clock.clock)), "agy-could-not-check");
  assert.equal(await detector.refusal(WINDOWS_PANE.paneId, 7, Deadline.after(5_000, clock.clock)), "agy-could-not-check");
  assert.deepEqual(marked, []);
});

void test("a Windows launch saved without its Herdr is refused until its starter's record proves agy, and one that differs stays refused", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MILLISECONDS,
}, async context => {
  for (const saved of [undefined, "windows:9:9000"]) for (const session of [undefined, "33333333-3333-4333-8333-333333333333"]) {
    const { root, argv, marker, stores } = await windowsGeminiMark(context);
    await writeFile(`${marker.script}.claim-${process.pid}`, "");
    const attempts = new StartAttempts(root, NODE_ID);
    stores.push(attempts);
    attempts.consumeCreate("attempt", 7);
    attempts.bind("attempt", 7, WINDOWS_PANE);
    assert.equal(attempts.consumeStart("attempt", 7, WINDOWS_PANE.paneId, WINDOWS_PANE.terminalId,
      { result: { paneId: WINDOWS_PANE.paneId, agentId: WINDOWS_PANE.terminalId, sessionId: session ?? null },
        launch: { ...marker, leg: "leg", notBeforeMs: 10_000 }, ...(saved !== undefined && { daemonIdentity: saved }) }), true);
    const clock = new StepClock();
    let identity: string | undefined;
    let access: "private" | "unread" = "unread";
    let pid = 11;
    const marked: unknown[] = [];
    attempts.recordUnclearGeminiConversation = (...args) => { marked.push(args); };
    const detector = new UnroutedGemini({
      attempts, clock: clock.clock, processStartResolutionMs: 0.001, generation: () => 7,
      coverage: () => ({ served: true, baseUrl: "http://127.0.0.1:18470" }), daemonIdentity: () => identity,
      listedAgent: () => undefined, timer: () => {}, diagnose: () => {}, signal: () => assert.fail("nothing is stopped"),
      windows: { prepare: () => Promise.resolve(), privacy: { makePrivateDirectory: () => Promise.resolve(true),
        fileIsPrivate: () => Promise.resolve(true), filePrivacy: () => Promise.resolve(access) } },
      read: method => Promise.resolve(method === "pane.get"
        ? { pane: { pane_id: WINDOWS_PANE.paneId, terminal_id: WINDOWS_PANE.terminalId, workspace_id: WINDOWS_PANE.workspaceId, agent: "agy",
          ...(session !== undefined && { agent_session: { agent: "agy", kind: "id", source: herdrSessionSourceFor("gemini"), value: session } }) } }
        : { process_info: { shell_pid: 10, foreground_process_group_id: pid, foreground_processes: [{ pid, name: "agy.exe", argv }] } }),
      readBirth: target => Promise.resolve({ pid: target, startedAtMs: 11_000 }),
    });
    const ask = () => detector.refusal(WINDOWS_PANE.paneId, 7, Deadline.after(5_000, clock.clock));
    const row = JSON.stringify([saved, session]);
    if (saved !== undefined) {
      identity = "windows:5:5000";
      access = "private";
      // Another Herdr's launch is found only by its conversation.
      assert.equal(await ask(), session === undefined ? undefined : "unrouted-agy", row);
      continue;
    }
    // The Herdr can't be read, then the record can't, then another process is in front: each refuses and marks nothing.
    assert.equal(await ask(), "agy-could-not-check", row);
    identity = "windows:5:5000";
    assert.equal(await ask(), "agy-could-not-check", row);
    access = "private";
    pid = 12;
    assert.equal(await ask(), "agy-could-not-check", row);
    pid = 11;
    assert.deepEqual(marked, [], row);
    assert.equal(await ask(), undefined, row);
    assert.equal(attempts.geminiGatewayLane(WINDOWS_PANE, "windows:5:5000")?.currentDaemon, true, row);
    assert.equal(attempts.geminiGatewayLane(WINDOWS_PANE, "windows:9:9000"), undefined, row);
  }
});

void test("a POSIX end of a Gemini switch reads agy's screen last and sends one SIGTERM", async (context) => {
  const signal = context.mock.method(process, "kill", () => true);
  const { end, reads, sent } = await switchEndFixture(context, { platform: "darwin", agy: {} });
  assert.equal((await end()).outcome, "ok");
  assert.deepEqual(reads.slice(-2), ["agent.get", "pane.read"]);
  assert.deepEqual([signal.mock.calls.map(({ arguments: args }) => args), sent], [[[11, "SIGTERM"]], []]);
});

void test("a Windows end types /exit to agy and presses Enter only when the box is read holding it", async (context) => {
  const left = await switchEndFixture(context, { agy: {} });
  assert.equal((await left.end()).outcome, "ok");
  assert.deepEqual([left.sent, left.keys], [["/exit"], ["enter"]]);
  const other = await switchEndFixture(context, { agy: { box: "half a thought /exit", stays: true } });
  assert.equal((await other.end()).outcome, "unknown");
  assert.deepEqual([other.sent, other.keys, other.calls], [["/exit"], [], []]);
});

void test("a Gemini model switch ends agy only for a model its route serves and only while it is quiet", async (context) => {
  const signal = context.mock.method(process, "kill", () => true);
  const previous = process.env.CAIRN_AGY_PATH;
  process.env.CAIRN_AGY_PATH = process.execPath;
  context.after(() => {
    if (previous === undefined) delete process.env.CAIRN_AGY_PATH;
    else process.env.CAIRN_AGY_PATH = previous;
  });
  for (const [name, agy, words] of [
    ["gateway, served and listed", { model: "gemini-4-neon-high", gateway: true, listedModels: ["gemini-4-neon-high"] }, undefined],
    ["gateway, served but unlisted", { model: "gemini-3.1-flash-lite-preview", gateway: true, listedModels: ["gemini-4-neon-high"] },
      "Installed agy does not list gemini-3.1-flash-lite-preview."],
    ["gateway, permission switch replays an unlisted model", { savedModel: "gemini-3.1-flash-lite-preview", gateway: true, listedModels: ["gemini-4-neon-high"] },
      "Installed agy does not list gemini-3.1-flash-lite-preview."],
    ["gateway, role restart replays an unlisted model", { savedModel: "gemini-3.1-flash-lite-preview", forRole: true, gateway: true, listedModels: ["gemini-4-neon-high"] },
      "Installed agy does not list gemini-3.1-flash-lite-preview."],
    ["gateway, list unread", { model: "gemini-4-neon-high", gateway: true }, undefined],
    ["gateway, suffixed catalog entry for base model", { model: "gemini-4-hydrogen", gateway: true, listedModels: ["gemini-4-hydrogen-high"] }, undefined],
    ["gateway, injected model", { model: "gemini-helium-high", gateway: true, listedModels: ["gemini-4-neon-high"] }, undefined],
    ["gateway, unserved", { model: "gemini-9-nowhere", gateway: true }, AGENT_SWITCH_REFUSALS.modelNotServed],
    ["own login, listed", { model: "gemini-9-own", listedModels: ["gemini-9-own"] }, undefined],
    ["own login, unlisted", { model: "gemini-9-own", listedModels: ["gemini-4-neon-low"] }, AGENT_SWITCH_REFUSALS.modelNotServed],
    ["own login, list unread", { model: "gemini-9-own" }, AGENT_SWITCH_REFUSALS.modelsUnread],
    ["a background task since the save", { model: "gemini-4-neon-high", gateway: true, listedModels: ["gemini-4-neon-high"], busyAfterSave: "task" }, AGENT_SWITCH_REFUSALS.backgroundTask],
    ["working since the save", { model: "gemini-4-neon-high", gateway: true, listedModels: ["gemini-4-neon-high"], busyAfterSave: "working" }, AGENT_SWITCH_REFUSALS.busy],
  ] as const) {
    signal.mock.resetCalls();
    const fixture = await switchEndFixture(context, { platform: "darwin", agy });
    const reply = await fixture.end();
    assert.equal(reply.outcome === "refused" ? "cause" in reply.reason && reply.reason.cause : undefined, words, name);
    assert.deepEqual([signal.mock.callCount(), fixture.sent], [words === undefined ? 1 : 0, []], name);
    assert.equal(fixture.diagnostics.some(line => line.includes("agy models unavailable")),
      name === "gateway, list unread", name);
  }
});

void test("nothing ends where the folder of a Gemini start is not trusted", async (context) => {
  for (const stopsUntrusted of [true, "not-applicable"] as const) {
    const fixture = await switchEndFixture(context, { agy: { stopsUntrusted } });
    const reply = await fixture.end();
    assert.deepEqual(reply.outcome === "refused" && reply.reason,
      { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.geminiTrust }, String(stopsUntrusted));
    assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []], String(stopsUntrusted));
  }
});

void test("the switch of a gateway conversation is saved as a gateway one", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { gateway: true } });
  assert.equal((await fixture.saved())?.expectedRoute?.label, GEMINI_GATEWAY_ROUTE_LABEL);
});

void test("no key reaches agy after the switch's time to write is over", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { slowBox: true, stays: true } });
  const reply = await fixture.end();
  assert.deepEqual([fixture.sent, fixture.keys], [["/exit"], []]);
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.endLate });
});

void test("a question at agy's last look is named, and nothing is sent", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { asking: true } });
  const reply = await fixture.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.question });
  assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []]);
});

void test("a Windows agy that names no conversation is switched by the one Herdr lists for its pane", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { unlocked: true } });
  assert.equal((await fixture.end()).outcome, "ok");
  assert.deepEqual(fixture.sent, ["/exit"]);
});

void test("nothing ends on Windows while another agy could hold the conversation", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { unlocked: true, others: ["agy.exe"] } });
  const reply = await fixture.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.geminiElsewhere });
  assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []]);
});

void test("a Windows agy that stays after /exit is never ended hard", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { stays: true, emptiesOnEnter: true } });
  const reply = await fixture.end();
  assert.deepEqual([reply.outcome, fixture.keys, fixture.calls], ["unknown", ["enter"], []]);
});

void test("a Windows end presses Enter where agy's slash menu stands under /exit", async (context) => {
  const fixture = await switchEndFixture(context, { agy: { menu: true } });
  assert.equal((await fixture.end()).outcome, "ok");
  assert.deepEqual([fixture.sent, fixture.keys], [["/exit"], ["enter"]]);
});

for (const [conversation, words] of [["not held", AGENT_SWITCH_REFUSALS.conversationUnavailable],
  ["unlisted", AGENT_SWITCH_REFUSALS.conversationUnreadable]] as const) {
  void test(`nothing ends where agy's conversation is ${conversation}`, async (context) => {
    const fixture = await switchEndFixture(context, { agy: { conversation } });
    const reply = await fixture.end();
    assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause: words });
    assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []]);
  });
}

void test("a Codex end types /exit and Enter on every machine, and never signals the process", async (context) => {
  const signal = context.mock.method(process, "kill", () => true);
  for (const platform of ["darwin", "win32"] as const) {
    const fixture = await switchEndFixture(context, { platform, codex: {} });
    assert.equal((await fixture.end()).outcome, "ok", platform);
    assert.deepEqual([fixture.sent, fixture.keys], [["/exit"], ["enter"]], platform);
  }
  assert.deepEqual(signal.mock.calls, []);
});

void test("a Codex with unsent text or an approval prompt is not ended, and is told why", async (context) => {
  for (const [codex, cause] of [[{ box: "half a thought" }, AGENT_SWITCH_REFUSALS.draft],
    [{ asking: true }, AGENT_SWITCH_REFUSALS.question]] as const) {
    const fixture = await switchEndFixture(context, { platform: "darwin", codex });
    const reply = await fixture.end();
    assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause });
    assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []]);
  }
});

void test("a Codex speed switch checks for a draft again before writing exit", async (context) => {
  const fixture = await switchEndFixture(context, { platform: "darwin", codex: { speed: { draftAfterSave: "unsent draft" } } });
  assert.equal((await fixture.saved())?.codexSpeed, "priority");
  const reply = await fixture.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.draft });
  assert.deepEqual([fixture.sent, fixture.keys], [[], []]);
});

void test("a Codex speed switch refuses a queued follow-up even with an empty composer", async (context) => {
  const fixture = await switchEndFixture(context, { platform: "darwin", codex: { speed: { queueAfterSave: true } } });
  const reply = await fixture.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.queued });
  assert.deepEqual([fixture.sent, fixture.keys], [[], []]);
});

void test("a Codex speed switch refuses a newly configured Codex route before typing exit", async (context) => {
  const fixture = await switchEndFixture(context, { platform: "darwin", codex: { speed: {} }, codexRoute: "configured" });
  const reply = await fixture.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.routeChanged });
  assert.deepEqual([fixture.sent, fixture.keys], [[], []]);
});

for (const [refusal, cause] of [
  ["review", AGENT_SWITCH_REFUSALS.codexHooksReview],
  ["unread", AGENT_SWITCH_REFUSALS.codexHooksUnread],
  ["gateway", AGENT_SWITCH_REFUSALS.signIn],
  ["cmd", AGENT_SWITCH_REFUSALS.codexHooksUnread],
] as const) {
  void test(`a Codex restart leaves the pane untouched on ${refusal} refusal`, async context => {
    const fixture = await switchEndFixture(context, { platform: refusal === "cmd" ? "win32" : "darwin", codex: { refusal } });
    const reply = fixture.first.outcome === "ok" ? await fixture.end() : fixture.first;
    assert.deepEqual(reply.outcome === "refused" && reply.reason, { code: "launch-precondition-failed", cause });
    assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []]);
  });
}

void test("a Codex restart finds the native program in the running process PATH",
  { skip: process.platform !== "darwin" && process.platform !== "linux" }, async context => {
    const fixture = await switchEndFixture(context, { platform: process.platform, codex: { bareProgram: true } });
    assert.equal((await fixture.end()).outcome, "ok");
    assert.deepEqual([fixture.sent, fixture.keys], [["/exit"], ["enter"]]);
  });

void test("a later Codex restart refusal leaves workspace trust unchanged", async context => {
  const fixture = await switchEndFixture(context, { platform: "darwin", codex: { refusal: "gateway", realTrust: true } });
  const reply = await fixture.end();
  assert.deepEqual(reply.outcome === "refused" && reply.reason,
    { code: "launch-precondition-failed", cause: AGENT_SWITCH_REFUSALS.signIn });
  assert.deepEqual(await readFile(fixture.config), Buffer.from(fixture.contents));
  assert.deepEqual([fixture.sent, fixture.keys, fixture.calls], [[], [], []]);
});

void test("a Codex permission switch checks asking flags before end and refuses a mode changed inside Codex", async context => {
  assert.equal((await (await switchEndFixture(context, { platform: "darwin", codex: { switchTo: "default" } })).end()).outcome, "ok");
  for (const [modeAfterSave, cause] of [["default", AGENT_SWITCH_REFUSALS.sameMode], ["unread", AGENT_SWITCH_REFUSALS.modeUnread]] as const) {
    const changed = await switchEndFixture(context, { platform: "darwin", codex: { switchTo: "default", modeAfterSave } });
    const reply = await changed.end();
    assert.deepEqual([reply.outcome === "refused" && reply.reason, changed.sent, changed.keys], [{ code: "launch-precondition-failed", cause }, [], []]);
  }
});
