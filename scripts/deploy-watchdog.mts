#!/usr/bin/env node
/**
 * Watches the Windows host after a host update and only alerts. It runs from a machine that is not the host,
 * reads the state file host-deploy-go.mts writes, and never changes that file or the host.
 *
 * node scripts/deploy-watchdog.mts --config <machine file>
 */
import { spawn } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { parseArgs } from "node:util";
import { REPOSITORY } from "./archive-names.mts";
import { hostJson, isStopped, pollScript, receiptOutcome, receiptPlan, SERVED_BUILD } from "./host-deploy-go.mts";
import { isMainModule } from "./main-module.mts";

const UPDATE_WINDOW_MS = 20 * 60_000;
const HOST_TIMEOUT_MS = 45_000;
const ADDRESS_TIMEOUT_MS = 15_000;
const SEND_TIMEOUT_MS = 30_000;
export const WAY_BACK = `https://github.com/${REPOSITORY}/blob/main/docs/wiki/install/go-back.md`;

export type Machine = { sshHost: string; origin: string; stateFile: string; folder: string; alertCommand: string[]; accessFile?: string };
type Deploy = { release: string; previous: string; mode: string; goDigest?: string; startedAt?: string };
type State = { expected: string; deploy: Deploy | null };
/** What one look at the host shows. `served` and `health` come from Cairn's own port on the host. */
export type HostReading = { served?: string; health: "ok" | "unhealthy" | "unanswered"; claimed?: boolean; taskState?: string; receipt?: { outcome?: unknown } | null };
export type AddressReading = { status: number; open: boolean };
export type Deps = {
  now: () => number;
  readHost: (digest: string | undefined) => HostReading;
  readAddress: () => Promise<AddressReading>;
  send: (text: string) => Promise<void>;
};
/** One thing that is wrong. `key` names the incident; `wayBack` says restoring the old release can help. */
type Incident = { key: string; what: string; release?: string; wayBack?: true };
type Update = { digest: string; release: string };
/** `open` holds the incidents already alerted; `pending` the alerts not yet accepted; `update` one still without a result. */
type Outbox = { open: string[]; pending: string[]; update?: Update };

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const isSha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/u.test(value);
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/u.test(value);
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
const isMissing = (error: unknown): boolean => record(error)?.code === "ENOENT";

export function parseMachine(value: unknown): Machine {
  const fields = record(value) ?? {};
  const text = (name: string, valid: (found: string) => boolean, shape: string): string => {
    const found = fields[name];
    if (typeof found !== "string" || found === "") throw new Error(`machine file is missing ${name}`);
    if (!valid(found)) throw new Error(`machine file field ${name} must be ${shape}`);
    return found;
  };
  const command = fields.alertCommand;
  if (command === undefined) throw new Error("machine file is missing alertCommand");
  if (!Array.isArray(command) || command.length === 0 || !command.every((part) => typeof part === "string" && part !== "")) {
    throw new Error("machine file field alertCommand must be a list: the program, then its arguments");
  }
  return {
    // A leading dash would reach ssh as an option.
    sshHost: text("sshHost", (found) => !found.startsWith("-"), "an ssh host name"),
    origin: text("origin", (found) => URL.parse(found)?.protocol === "https:", "an https address"),
    stateFile: text("stateFile", isAbsolute, "an absolute path"),
    folder: text("folder", isAbsolute, "an absolute path"),
    alertCommand: command as string[],
    ...(fields.accessFile === undefined ? {} : { accessFile: text("accessFile", isAbsolute, "an absolute path") }),
  };
}

function parseState(value: unknown): State {
  const fields = record(value);
  const deploy = fields?.deploy === null ? null : record(fields?.deploy);
  if (!fields || !isSha(fields.expected) || deploy === undefined) throw new Error("state file is not a deploy record");
  if (deploy === null) return { expected: fields.expected, deploy };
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

const badOutcome = (digest: string | undefined, outcome: string, release: string): Incident =>
  ({ key: `outcome:${String(digest)}:${outcome}`, what: `Cairn update ended ${outcome}`, release, wayBack: true });

/** A held update removes the deploy from the state file, so its outcome is in the go script's hold file. */
async function heldIncident(machine: Machine, state: State): Promise<Incident | undefined> {
  if (state.deploy !== null) return undefined;
  const hold = record(await readJson(`${machine.stateFile}.held.json`));
  if (hold === undefined || hold.target !== state.expected || typeof hold.outcome !== "string") return undefined;
  return badOutcome(String(hold.digest), hold.outcome, state.expected);
}

/** A receipt the go script would not call live, or would call live with a failing exit, is not good. */
function isGood(outcome: string): boolean {
  const plan = receiptPlan("run", "confirmed", outcome);
  return plan.watchdog === "live" && plan.exitCode === 0;
}

function cairnProblem(host: HostReading, accepted: string[]): string | undefined {
  if (host.health === "unanswered") return "Cairn does not answer on the host";
  if (host.health === "unhealthy") return "Cairn is unhealthy";
  if (accepted.length === 0 || isSha(host.served) && accepted.includes(host.served)) return undefined;
  return `Cairn serves the wrong build (${isSha(host.served) ? host.served.slice(0, 8) : "unreadable"})`;
}

type Look = { incidents: Incident[]; quiet?: Incident[]; unseen?: boolean; outcome?: string | undefined };

/** The update to ask the host about: one still without a result, else the one the state file records. */
function updateToRead(state: State, outbox: Outbox): Update | undefined {
  const { deploy } = state;
  // The go script restores the state file as soon as an update is refused or rolled back, so it is remembered here.
  if (deploy?.mode === "installing" && deploy.goDigest !== undefined) outbox.update = { digest: deploy.goDigest, release: deploy.release };
  return outbox.update ?? (deploy?.goDigest === undefined ? undefined : { digest: deploy.goDigest, release: deploy.release });
}

/** What is wrong with the update itself. `running` means it is still inside its window, so nothing else is judged. */
function judgeUpdate(installing: Deploy | undefined, updated: Update | undefined, host: HostReading, now: number): Incident | "running" | undefined {
  if (host.receipt) {
    const outcome = receiptOutcome(host.receipt);
    return updated && !isGood(outcome) ? badOutcome(updated.digest, outcome, updated.release) : undefined;
  }
  if (!installing) return undefined;
  if (host.claimed === true && isStopped(host.taskState)) {
    return { key: `dead:${String(installing.goDigest)}`, what: "Cairn update runner died without a result", release: installing.release, wayBack: true };
  }
  if (now - Date.parse(String(installing.startedAt)) < UPDATE_WINDOW_MS) return "running";
  return { key: `unfinished:${String(installing.goDigest)}`, what: "Cairn update has not finished after 20 min", release: installing.release, wayBack: true };
}

/** Which builds may be served: the receipt settles an installing record the go script has not rewritten. */
function acceptedBuilds(expected: string, installing: Deploy | undefined, outcome: string | undefined): string[] {
  if (!installing) return [expected];
  const plan = outcome === undefined ? undefined : receiptPlan("run", "confirmed", outcome).watchdog;
  if (plan === "live") return [installing.release];
  if (plan === "restore") return [installing.previous];
  return [installing.release, installing.previous];
}

/** The host's own Cairn first; the public address is judged only when that is well. */
async function judgeCairn(machine: Machine, host: HostReading, accepted: string[], release: string, deps: Deps): Promise<Incident | undefined> {
  const problem = cairnProblem(host, accepted);
  if (problem !== undefined) return { key: "cairn", what: problem, release, wayBack: true };
  const address = await deps.readAddress();
  if (address.open) return { key: "open", what: `${machine.origin} answers without sign-in`, release };
  if (address.status === 200) return undefined;
  const failure = address.status === 0 ? "no answer" : `HTTP ${String(address.status)}`;
  return { key: "address", what: `Cairn is healthy on the host but ${machine.origin} fails (${failure})`, release };
}

/** `incidents` are alerted; `quiet` ones are the same trouble seen twice, marked as alerted without a message. */
async function look(machine: Machine, state: State, deps: Deps, outbox: Outbox): Promise<Look> {
  const { deploy, expected } = state;
  const held = await heldIncident(machine, state);
  const installing = deploy?.mode === "installing" ? deploy : undefined;
  const updated = updateToRead(state, outbox);
  let host: HostReading;
  try { host = deps.readHost(updated?.digest); }
  catch (error) {
    console.error(`host unreadable: ${message(error)}`);
    const unreachable = { key: "unreachable", what: "Cannot reach the host", release: expected };
    return { incidents: held ? [held, unreachable] : [unreachable], unseen: true };
  }
  const outcome = host.receipt ? receiptOutcome(host.receipt) : undefined;
  const judged = judgeUpdate(installing, updated, host, deps.now());
  // A result, or an update that never reached the runner, ends the wait.
  if (outcome !== undefined || (!installing && host.claimed === false)) delete outbox.update;
  if (judged === "running") return { incidents: [] };
  const update = judged ?? held;
  const incidents = update ? [update] : [];
  const trouble = await judgeCairn(machine, host, acceptedBuilds(expected, installing, outcome), expected, deps);
  // A failed update that left Cairn down is one incident, so only the update alerts.
  if (trouble && update && !outbox.open.includes(update.key)) return { incidents, quiet: [trouble], outcome };
  return { incidents: trouble ? [...incidents, trouble] : incidents, outcome };
}

function alertText(incident: Incident, now: number): string {
  const since = new Date(now).toLocaleString("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  const release = incident.release === undefined ? "" : `, release ${incident.release.slice(0, 8)}`;
  const line = `${incident.what}. Since ${since} ET${release}.`;
  return incident.wayBack ? `${line}\nWay back (loses data written since the backup): ${WAY_BACK}` : line;
}

export async function runCycle(machine: Machine, deps: Deps) {
  await mkdir(machine.folder, { recursive: true, mode: 0o700 });
  const outboxFile = join(machine.folder, "alerts.json");
  const outbox = (await readJson(outboxFile) ?? { open: [], pending: [] }) as Outbox;
  if (!Array.isArray(outbox.open) || !Array.isArray(outbox.pending)) throw new Error(`${outboxFile} is not an alert queue`);

  let seen: Look;
  try {
    const before = await readFile(machine.stateFile, "utf8");
    seen = await look(machine, parseState(JSON.parse(before)), deps, outbox);
    // An update that armed during the reading makes it stale; the next cycle reads the new record.
    if (await readFile(machine.stateFile, "utf8") !== before) seen = { incidents: [], unseen: true };
  } catch (error) {
    console.error(`cannot check: ${message(error)}`);
    seen = { incidents: [{ key: "blind", what: `The deploy watchdog cannot check: ${message(error).slice(0, 80)}` }], unseen: true };
  }

  const added = seen.incidents.filter((incident) => !outbox.open.includes(incident.key));
  const keys = [...seen.incidents, ...seen.quiet ?? []].map((incident) => incident.key);
  // While the host cannot be read, earlier incidents are unknown, not over.
  outbox.open = [...new Set(seen.unseen ? [...outbox.open, ...keys] : keys)];
  outbox.pending.push(...added.map((incident) => alertText(incident, deps.now())));
  // Saved before sending, so a cycle that dies while sending keeps the alert.
  await writeJson(outboxFile, outbox);

  let sendFailure: string | undefined;
  for (const text of [...outbox.pending]) {
    try { await deps.send(text); }
    catch (error) { sendFailure = message(error); break; }
    outbox.pending.shift();
    await writeJson(outboxFile, outbox);
  }
  await writeJson(join(machine.folder, "last-cycle.json"), { finishedAt: new Date(deps.now()).toISOString() });
  return { incidents: seen.incidents.map((incident) => incident.what), outcome: seen.outcome, unsent: outbox.pending.length, sendFailure };
}

function readHost(sshHost: string, digest: string | undefined): HostReading {
  const script = String.raw`$served=$null; $health='unanswered'
try {
${SERVED_BUILD}
$body=Invoke-RestMethod -TimeoutSec 5 -Uri ('http://127.0.0.1:'+$port+'/healthz')
$health=if($body.status -eq 'ok'){'ok'}else{'unhealthy'}
} catch { $health=if($_.Exception.Response){'unhealthy'}else{'unanswered'} }
Emit ([pscustomobject]@{served=$served;health=$health})`;
  const cairn = hostJson(sshHost, "deploy-watchdog-health", script, HOST_TIMEOUT_MS) as HostReading;
  if (digest === undefined) return cairn;
  return { ...cairn, ...hostJson(sshHost, "deploy-watchdog-update", pollScript(digest), HOST_TIMEOUT_MS) };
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
    const child = spawn(program, args, { stdio: ["pipe", "ignore", "ignore"], timeout: SEND_TIMEOUT_MS, windowsHide: true });
    child.on("error", reject);
    child.on("close", (code) => { if (code === 0) resolve(); else reject(new Error(`alert command exited ${String(code)}`)); });
    child.stdin.on("error", (error) => { console.error(`alert command closed its input: ${error.message}`); });
    child.stdin.end(text);
  });
}

async function main(): Promise<number> {
  const { values } = parseArgs({ options: { config: { type: "string" } } });
  if (values.config === undefined) throw new Error("usage: deploy-watchdog.mts --config <machine file>");
  const machine = parseMachine(JSON.parse(await readFile(values.config, "utf8")));
  const result = await runCycle(machine, {
    now: Date.now,
    readHost: (digest) => readHost(machine.sshHost, digest),
    readAddress: () => readAddress(machine),
    send: (text) => sendAlert(machine.alertCommand, text),
  });
  console.log(JSON.stringify({ at: new Date().toISOString(), ...result }));
  return result.incidents.length === 0 && result.unsent === 0 ? 0 : 1;
}

if (isMainModule(process.argv[1], import.meta.url)) {
  try { process.exitCode = await main(); }
  catch (error) { console.error(message(error)); process.exitCode = 2; }
}
