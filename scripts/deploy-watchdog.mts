#!/usr/bin/env node
/**
 * Watches the Windows host after a host update, plus each fleet machine's disk as the host reads it, and only alerts. It runs from a machine that is not the host,
 * reads the state file host-deploy-go.mts writes, and never changes that file or the host.
 *
 * node scripts/deploy-watchdog.mts --config <machine file>
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { GITHUB_WEB_ORIGIN } from "../packages/contract/src/config-values.ts";
import type { FleetHealthSnapshotMessage } from "../packages/contract/src/generated/types.ts";
import { DISK_NAMES, diskSpaceText } from "../packages/contract/src/machine-disk.ts";
import { REPOSITORY } from "./archive-names.mts";
import { alertsPath, BLIND, lastCyclePath, readMachine, record, type Machine } from "./deploy-watchdog-machine.mts";
import { classifyJournal, heldPath, hostJson, isStopped, judgeWaitMs, outcomeRecord, POLL_DEADLINE_MS, pollScript, receiptOutcome, SERVED_BUILD, type JournalReadingInput } from "./host-deploy-go.mts";
import { JOURNAL_DEAD_AFTER_MS, matchesAccessVerification, type JudgeWait } from "./host-deploy-runner.mts";
import { isMainModule } from "./main-module.mts";

export const UPDATE_WINDOW_MS = POLL_DEADLINE_MS + JOURNAL_DEAD_AFTER_MS * 2;
const HOST_TIMEOUT_MS = 45_000;
const ADDRESS_TIMEOUT_MS = 15_000;
const SEND_TIMEOUT_MS = 30_000;
const REPORTED_KEPT = 50;
const WAY_BACK = `${GITHUB_WEB_ORIGIN}/${REPOSITORY}/blob/main/docs/wiki/install/go-back.md`;
type Deploy = { release: string; previous: string; mode: string; goDigest?: string; startedAt?: string; accessVerification?: unknown };
type State = { expected: string; deploy: Deploy | null; accessVerification?: unknown };
type DiskRow = NonNullable<FleetHealthSnapshotMessage["disks"]>[number];
/** What one look at the host shows. `served` and `health` come from Cairn's own port on the host. */
export type HostReading = JournalReadingInput & { served?: string; health: "ok" | "unhealthy" | "unanswered"; signIn?: string; claimed?: boolean; taskState?: string; receipt?: { outcome?: unknown } | null; disks?: DiskRow[] | string | null; wait?: JudgeWait | null };
export type AddressReading = { status: number; open: boolean };
export type Deps = {
  now: () => number;
  readHost: (digest: string | undefined) => HostReading;
  readAddress: () => Promise<AddressReading>;
  send: (text: string) => Promise<void>;
  sendAgents?: (text: string) => Promise<void>;
};
/** One thing that is wrong. `key` names the incident, so the same one alerts once. Going back repairs no disk. */
type Incident = { key: string; what: string; release?: string | undefined; disk?: true; noWayBack?: true };
type Update = { digest: string; release: string };
/**
 * `open` holds the conditions that stand and were alerted, `reported` the update events already alerted,
 * which never come back, and `update` one still without a result. Host readiness reads `pending`
 * as the phone queue, since agent delivery goes through the host.
 */
type Outbox = { open: string[]; reported: string[]; pending: string[]; pendingAgents?: string[]; update?: Update; unreadableJournal?: string };
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isMissing = (error: unknown): boolean => record(error)?.code === "ENOENT";

function parseState(value: unknown): State {
  const fields = record(value);
  const deploy = fields?.deploy === null ? null : record(fields?.deploy);
  if (!fields || !isSha(fields.expected) || deploy === undefined) throw new Error("state file is not a deploy record");
  if (deploy === null) return { expected: fields.expected, deploy, accessVerification: fields.accessVerification };
  if (!isSha(deploy.release) || !isSha(deploy.previous) || typeof deploy.mode !== "string"
    || (deploy.goDigest !== undefined && !isDigest(deploy.goDigest))
    || (deploy.mode === "installing" && !Number.isFinite(Date.parse(String(deploy.startedAt))))) {
    throw new Error("state file holds an invalid deploy");
  }
  return { expected: fields.expected, deploy: deploy as Deploy };
}

async function readJson(path: string): Promise<unknown> {
  try { return JSON.parse(await readFile(path, "utf8")) as unknown; }
  catch (error) { if (isMissing(error)) return undefined; throw error; }
}

async function writeJson(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.${String(process.pid)}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flush: true });
  await rename(temporary, path);
}

const result = (digest: string, outcome: string, release: string, noWayBack?: true): Incident =>
  ({ key: `result:${digest}`, what: `Cairn update ended ${outcome}`, release, ...(noWayBack ? { noWayBack } : {}) });

/** A held update removes the deploy from the state file, so its outcome is in the go script's hold file. */
async function heldResult(machine: Machine, state: State): Promise<Incident | undefined> {
  if (state.deploy !== null) return undefined;
  const hold = record(await readJson(heldPath(machine.stateFile)));
  if (hold === undefined || hold.target !== state.expected || !isDigest(hold.digest) || typeof hold.outcome !== "string") return undefined;
  return result(hold.digest, hold.outcome, state.expected);
}

/** A receipt the go script would not call live, or would call live with a failing exit, is not good. */
function isGood(outcome: string): boolean {
  const plan = outcomeRecord("run", outcome);
  return plan?.watchdog === "live" && plan.exitCode === 0;
}

/** What one reading settles. `unjudged` names standing conditions it could not look at, so they stay. */
type Look = { events: Incident[]; conditions: Incident[]; unjudged: (key: string) => boolean; settled?: boolean; outcome?: string | undefined; unreadableJournal?: string | undefined };
const nothing = (events: Incident[] = [], conditions: Incident[] = []): Look => ({ events, conditions, unjudged: () => true });

/** The update to ask the host about: one still without a result, else the one the state file records. */
function updateToRead(state: State, remembered: Update | undefined): Update | undefined {
  const { deploy } = state;
  return remembered ?? (deploy?.goDigest === undefined ? undefined : { digest: deploy.goDigest, release: deploy.release });
}

function waitingForJournalRecovery(host: HostReading, updateWindowLeft: boolean): boolean {
  if (host.recoveryScheduled !== true || !updateWindowLeft) return false;
  const age = Date.parse(host.hostNow ?? "") - Date.parse(host.journalMtime ?? "");
  return !Number.isFinite(age) || age < JOURNAL_DEAD_AFTER_MS;
}

function judgeJournalUpdate(installing: Deploy, host: HostReading, seenUnreadable: boolean, updateWindowLeft: boolean): Incident | "running" | "waiting" | "continue" | undefined {
  const lost = (kind: string, what: string, noWayBack?: true): Incident =>
    ({ key: `${kind}:${String(installing.goDigest)}`, what, release: installing.release, ...(noWayBack ? { noWayBack } : {}) });
  const status = classifyJournal(host, host.taskState, host.resumeTaskState);
  if (status.kind === "ended") {
    if (status.end === "completed" || status.end === "went-back" || status.end === "stayed") return undefined;
    return result(String(installing.goDigest), status.end, installing.release, status.end === "refused" ? true : undefined);
  }
  if (status.kind === "unreadable") {
    if (host.taskState === "Running" || host.resumeTaskState === "Running" || waitingForJournalRecovery(host, updateWindowLeft)) return "running";
    return seenUnreadable ? lost("dead", `Cairn update journal is unreadable (${status.cause}). Automatic recovery could not verify the run`) : "running";
  }
  if (status.kind === "dead") {
    return status.beforeStop
      ? lost("dead", "Cairn update died before it stopped anything", true)
      : lost("dead", `Cairn update died at ${status.step ?? "an unknown step"} without a result. Automatic recovery did not finish`);
  }
  if (status.kind === "none" && host.claimed === true && isStopped(host.taskState) && host.resumeTaskState !== "Running" && host.recoveryScheduled !== true) {
    return lost("dead", "Cairn update runner died without a result");
  }
  if (status.kind === "interrupted") return status.beforeStop ? "waiting" : "running";
  return "continue";
}

/**
 * What happened to the update itself. `waiting` means it waits for a review judge and has stopped nothing, so Cairn is
 * judged as always; `running` means it is inside its window, so nothing else is judged.
 */
function judgeUpdate(installing: Deploy | undefined, updated: Update | undefined, host: HostReading, now: number, seenUnreadable: boolean): Incident | "running" | "waiting" | undefined {
  if (host.receipt) {
    const outcome = receiptOutcome(host.receipt);
    const noWayBack = outcome === "REFUSED" && host.stoppedList !== true ? true : undefined;
    return updated && !isGood(outcome) ? result(updated.digest, outcome, updated.release, noWayBack) : undefined;
  }
  if (!installing) return undefined;
  const updateWindowLeft = now - Date.parse(String(installing.startedAt)) - judgeWaitMs(host.wait, now) < UPDATE_WINDOW_MS;
  const fromJournal = judgeJournalUpdate(installing, host, seenUnreadable, updateWindowLeft);
  if (fromJournal !== "continue" && fromJournal !== "running" && fromJournal !== "waiting") return fromJournal;
  if (updateWindowLeft) {
    return fromJournal === "continue" ? (host.wait?.since === undefined ? "running" : "waiting") : fromJournal;
  }
  return { key: `unfinished:${String(installing.goDigest)}`, what: `Cairn update has not finished after ${String(Math.round(UPDATE_WINDOW_MS / 60_000))} min`, release: installing.release };
}

/** Which builds may be served: the receipt or ended journal settles an installing record the go script has not rewritten. */
function acceptedBuilds(expected: string, installing: Deploy | undefined, outcome: string | undefined, journalEnd?: string): string[] {
  if (!installing) return [expected];
  const plan = outcome === undefined ? undefined : outcomeRecord("run", outcome)?.watchdog;
  if (plan === "live" || journalEnd === "completed") return [installing.release];
  if (plan === "restore" || journalEnd === "went-back" || journalEnd === "refused") return [installing.previous];
  return [installing.release, installing.previous];
}

/** The public address and its sign-in, or why they could not be checked. */
async function judgeAddress(machine: Machine, up: boolean, release: string, deps: Deps): Promise<Incident[]> {
  let address: AddressReading;
  try { address = await deps.readAddress(); }
  catch (error) {
    return [{ key: "address-unchecked", what: `The deploy watchdog cannot check ${machine.origin}: ${message(error).slice(0, 80)}`, release }];
  }
  if (address.open) return [{ key: "open", what: `${machine.origin} answers without sign-in`, release }];
  if (!up || address.status === 200) return [];
  const failure = address.status === 0 ? "no answer" : `HTTP ${String(address.status)}`;
  return [{ key: "address", what: `Cairn is healthy on the host but ${machine.origin} fails (${failure})`, release }];
}

/** Not working and serving another build are two incidents, and neither hides what the public address shows. */
async function judgeCairn(machine: Machine, host: HostReading, accepted: string[], release: string, deps: Deps, accessVerification: unknown): Promise<Incident[]> {
  const found: Incident[] = [];
  const up = host.health === "ok";
  if (!up) found.push({ key: "down", what: host.health === "unhealthy" ? "Cairn is unhealthy" : "Cairn does not answer on the host", release });
  const served = isSha(host.served) ? host.served : undefined;
  if (served === undefined ? up : !accepted.includes(served)) {
    found.push({ key: "build", what: `Cairn serves the wrong build (${served?.slice(0, 8) ?? "unreadable"})`, release });
  }
  const signInMatches = matchesAccessVerification(accessVerification, host.signIn);
  if (up && !signInMatches) {
    found.push({ key: "sign-in-off", what: host.signIn === "off" ? "Cairn's sign-in check is off" : "Cairn's sign-in mode does not match the deploy", release });
  }
  return [...found, ...await judgeAddress(machine, up && signInMatches, release, deps)];
}

const DISK_KEY = "disk:";

/** An open alert ends with a reading above the closing limit, or once the host stops listing that disk. An unread disk has not recovered. */
function judgeDisks(disks: HostReading["disks"]): { low: Incident[]; stands: (key: string) => boolean } {
  const rows = Array.isArray(disks) ? disks : [];
  const keyOf = (use: DiskRow["use"], nodeId: string) => `${DISK_KEY}${use}:${nodeId}`;
  const low: Incident[] = [], standing = new Set<string>();
  for (const { nodeId, name, use, space } of rows) {
    if (space?.recovered !== true) standing.add(keyOf(use, nodeId));
    // A machine that is away has no row for a second disk.
    if (use === "state" && space === undefined) standing.add(keyOf("lanes", nodeId));
    if (space?.low === true) low.push({ key: keyOf(use, nodeId), what: `${name}: ${DISK_NAMES[use]} low, ${diskSpaceText(space)}`, disk: true });
  }
  return { low, stands: (key) => key.startsWith(DISK_KEY) && (rows.length === 0 || standing.has(key)) };
}

/** Changes nothing: the caller saves what it settles only if the state file held still. */
async function look(machine: Machine, state: State, deps: Deps, remembered: Update | undefined, prevUnreadable: string | undefined): Promise<Look> {
  const { deploy, expected } = state;
  const held = await heldResult(machine, state);
  const installing = deploy?.mode === "installing" ? deploy : undefined;
  const updated = updateToRead(state, remembered);
  const release = updated?.release ?? expected;
  let host: HostReading;
  try { host = deps.readHost(updated?.digest); }
  catch (error) {
    console.error(`host unreadable: ${message(error)}`);
    return nothing(held ? [held] : [], [{ key: "unreachable", what: "Cannot reach the host", release }]);
  }
  if (!Array.isArray(host.disks)) console.error(`disks ${host.disks?.slice(0, 200) ?? "unread"}`);
  const disks = judgeDisks(host.disks);
  const outcome = host.receipt ? receiptOutcome(host.receipt) : undefined;
  const journalStatus = classifyJournal(host, host.taskState, host.resumeTaskState);
  const unreadableJournal = journalStatus.kind === "unreadable" ? installing?.goDigest : undefined;
  const seenUnreadable = installing?.goDigest !== undefined && prevUnreadable === installing.goDigest;
  const judged = judgeUpdate(installing, updated, host, deps.now(), seenUnreadable);
  // The host was read, so an earlier outage is over even though only the disks are being judged.
  if (judged === "running") return { events: [], conditions: disks.low, unjudged: (key) => key.startsWith(DISK_KEY) ? disks.stands(key) : key !== "unreachable" && key !== BLIND, unreadableJournal };
  const event = judged === "waiting" ? undefined : judged ?? held;
  const up = host.health === "ok";
  const journalEnd = journalStatus.kind === "ended" ? journalStatus.end : undefined;
  const accessVerification = deploy === null ? state.accessVerification : deploy.accessVerification;
  const conditions = [...await judgeCairn(machine, host, acceptedBuilds(expected, installing, outcome, journalEnd), release, deps, accessVerification), ...disks.low];
  const addressUnread = conditions.some((incident) => incident.key === "address-unchecked");
  return {
    events: event ? [event] : [],
    conditions,
    unjudged: (key) => disks.stands(key) || (addressUnread && (key === "address" || key === "open"))
      || (!up && (key === "address" || key === "sign-in-off" || (key === "build" && !isSha(host.served)))),
    // A result, an ended journal, or an update that never reached the runner ends the wait.
    settled: outcome !== undefined || journalEnd !== undefined || (!installing && host.claimed === false),
    outcome,
    unreadableJournal,
  };
}

/** One message for all of a cycle's new incidents, so none is hidden and the phone rings once. */
function alertText(incidents: Incident[], now: number): string {
  const since = new Date(now).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const named = incidents.find((incident) => incident.release !== undefined)?.release;
  const release = named === undefined ? "" : `, release ${named.slice(0, 8)}`;
  const wayBack = incidents.every((incident) => (incident.disk ?? incident.noWayBack) === true) ? [] : [`What to do (going back loses data written since the backup): ${WAY_BACK}`];
  return [...incidents.map((incident) => `${incident.what}.`), `Since ${since} ET${release}.`, ...wayBack].join("\n");
}

export async function runCycle(machine: Machine, deps: Deps, saveJson = writeJson) {
  await mkdir(machine.folder, { recursive: true, mode: 0o700 });
  const outboxFile = alertsPath(machine.folder);
  const outbox = { reported: [], ...(await readJson(outboxFile) ?? { open: [], pending: [] }) as Partial<Outbox> } as Outbox;
  const { pendingAgents = [] } = outbox;
  if (![outbox.open, outbox.reported, outbox.pending, pendingAgents].every(Array.isArray)) {
    throw new Error(`${outboxFile} is not an alert queue`);
  }

  let seen: Look;
  try {
    const before = await readFile(machine.stateFile, "utf8");
    const state = parseState(JSON.parse(before));
    // The go script restores the state file as soon as an update is refused or rolled back, so its digest is kept here.
    const { deploy } = state;
    if (deploy?.mode === "installing" && deploy.goDigest !== undefined) outbox.update = { digest: deploy.goDigest, release: deploy.release };
    seen = await look(machine, state, deps, outbox.update, outbox.unreadableJournal);
    // A state file that changed during the reading makes it stale; the next cycle reads the new record.
    if (await readFile(machine.stateFile, "utf8") !== before) seen = nothing();
  } catch (error) {
    console.error(`cannot check: ${message(error)}`);
    seen = nothing([], [{ key: BLIND, what: `The deploy watchdog cannot check: ${message(error).slice(0, 80)}` }]);
  }

  const events = seen.events.filter((incident) => !outbox.reported.includes(incident.key));
  const added = seen.conditions.filter((incident) => !outbox.open.includes(incident.key));
  outbox.open = [...new Set([...seen.conditions.map((incident) => incident.key), ...outbox.open.filter(seen.unjudged)])];
  outbox.reported = [...outbox.reported, ...events.map((incident) => incident.key)].slice(-REPORTED_KEPT);
  if (seen.unreadableJournal === undefined) delete outbox.unreadableJournal;
  else outbox.unreadableJournal = seen.unreadableJournal;
  if (seen.settled) delete outbox.update;
  const alerts = [...events, ...added];
  if (alerts.length > 0) {
    const text = alertText(alerts, deps.now());
    outbox.pending.push(text);
    if (deps.sendAgents !== undefined) {
      outbox.pendingAgents = pendingAgents;
      pendingAgents.push(text);
    }
  }
  // Saved before sending, so a cycle that dies while sending keeps the alert.
  const persist = () => saveJson(outboxFile, outbox);
  await persist();

  const sendFailure = await sendPending(persist, outbox.pending, pendingAgents, deps);
  await saveJson(lastCyclePath(machine.folder), { finishedAt: new Date(deps.now()).toISOString() });
  const waitingForAgents = deps.sendAgents === undefined ? [] : pendingAgents;
  const unsent = outbox.pending.length + waitingForAgents.length;
  return { incidents: [...seen.events, ...seen.conditions].map((incident) => incident.what), outcome: seen.outcome,
    unsent, sendFailure,
    ...(unsent === 0 ? {} : { unsentAlerts: {
      ...(outbox.pending.length === 0 ? {} : { phone: outbox.pending }),
      ...(waitingForAgents.length === 0 ? {} : { agents: waitingForAgents }),
    } }) };
}

async function sendPending(persist: () => Promise<void>, phoneQueue: string[], pendingAgents: string[], deps: Deps): Promise<string | undefined> {
  let saved = Promise.resolve();
  const drain = async (pending: string[], send: Deps["send"], count: number): Promise<string | undefined> => {
    for (const text of pending.slice(0, count)) {
      try { await send(text); }
      catch (error) { return message(error); }
      pending.shift();
      // Each save includes both queues and can repair a failed write by the other route.
      saved = saved.then(persist, persist);
      await saved.catch((error: unknown) => { console.error(`alert queue save failed: ${message(error)}`); });
    }
    return undefined;
  };
  const [phoneFailure, agentFailure] = await Promise.all([
    drain(phoneQueue, deps.send, phoneQueue.length),
    deps.sendAgents === undefined ? undefined : drain(pendingAgents, deps.sendAgents, 1),
  ]);
  await saved;
  const failures = [phoneFailure, agentFailure === undefined ? undefined : `agents: ${agentFailure}`]
    .filter((failure) => failure !== undefined);
  return failures.length === 0 ? undefined : failures.join("; ");
}

function readHost(sshHost: string, digest: string | undefined): HostReading {
  const script = String.raw`$served=$null; $health='unanswered'; $signIn=$null; $disks=$null
try {
${SERVED_BUILD}
$body=Invoke-RestMethod -TimeoutSec 5 -Uri ('http://127.0.0.1:'+$port+'/healthz')
$health=if($body.status -ceq 'ok'){'ok'}else{'unhealthy'}
$signIn=$body.accessVerification
} catch { $health=if($_.Exception.Response){'unhealthy'}else{'unanswered'} }
if($health -ne 'unanswered'){ try { $read=(Invoke-RestMethod -TimeoutSec 5 -Uri ('http://127.0.0.1:'+$port+'/fleet-occupancy')).disks
if($null -ne $read){ $disks=@($read | ForEach-Object { $_ }) } } catch { $disks='unread: '+$_ } }
Emit ([pscustomobject]@{served=$served;health=$health;signIn=$signIn;disks=$disks})`;
  // The receipt is read first: an update that ends between the two calls must not look like an outage.
  const update = digest === undefined ? {} : hostJson(sshHost, "deploy-watchdog-update", pollScript(digest), HOST_TIMEOUT_MS);
  return { ...update, ...hostJson(sshHost, "deploy-watchdog-health", script, HOST_TIMEOUT_MS) } as HostReading;
}

async function accessHeaders(accessFile: string | undefined): Promise<Record<string, string>> {
  if (accessFile === undefined) return {};
  const lines = (await readFile(accessFile, "utf8")).split(/\r?\n/u);
  const value = (name: string): string => {
    const found = lines.find((line) => line.startsWith(`${name}=`))?.slice(name.length + 1).trim();
    if (!found) throw new Error(`access file is missing ${name}`);
    return found;
  };
  return { "CF-Access-Client-Id": value("CF_ACCESS_CLIENT_ID"), "CF-Access-Client-Secret": value("CF_ACCESS_CLIENT_SECRET") };
}

/** Status 0 means no answer. `open` means a request without credentials got the page instead of the sign-in. */
async function readAddress(machine: Machine): Promise<AddressReading> {
  const headers = await accessHeaders(machine.accessFile);
  const status = async (sent: Record<string, string>): Promise<number> => {
    try {
      const reply = await fetch(new URL("/healthz", machine.origin), { headers: sent, redirect: "manual", signal: AbortSignal.timeout(ADDRESS_TIMEOUT_MS) });
      await reply.body?.cancel();
      return reply.status;
    } catch (error) {
      console.error(`${machine.origin} unanswered: ${message(error)}`);
      return 0;
    }
  };
  const open = machine.accessFile !== undefined && await status({}) === 200;
  return { status: await status(headers), open };
}

/** The alert counts as sent only when the command exits 0. */
function sendAlert(command: string[], text: string): Promise<void> {
  const [program = "", ...args] = command;
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"], timeout: SEND_TIMEOUT_MS, killSignal: "SIGKILL", windowsHide: true });
    child.on("error", reject);
    child.on("close", (code) => { if (code === 0) resolve(); else reject(new Error(`alert command exited ${String(code)}`)); });
    child.stdin.on("error", (error) => { console.error(`alert command closed its input: ${error.message}`); });
    child.stdin.end(text);
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { config: { type: "string" } } });
  if (values.config === undefined) throw new Error("usage: deploy-watchdog.mts --config <machine file>");
  const machine = readMachine(values.config);
  const { agentCommand } = machine;
  const result = await runCycle(machine, {
    now: Date.now,
    readHost: (digest) => readHost(machine.sshHost, digest),
    readAddress: () => readAddress(machine),
    send: (text) => sendAlert(machine.alertCommand, text),
    ...(agentCommand === undefined ? {} : { sendAgents: (text: string) => sendAlert(agentCommand, text) }),
  });
  console.log(JSON.stringify({ at: new Date().toISOString(), ...result }));
  return result.incidents.length === 0 && result.unsent === 0 ? 0 : 1;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(message(error)); process.exitCode = 2; }
}
