#!/usr/bin/env node
// Disposable install guests (CAI-3637): reset a guest to its clean base, prove the reset, and move task and report files.
// Runs on the machine that hosts the guests (Tart on the Mac host, Hyper-V on the Windows host) and uses Node built-ins only,
// so the built driver runs there without a Cairn checkout.
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, copyFileSync, createReadStream, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync, type BigIntStats } from "node:fs";
import { homedir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type Result = { code: number; stdout: string; stderr: string };
export type Run = (program: string, args: readonly string[], input?: string | Buffer) => Promise<Result>;
export type Say = (line: string) => void;

/** A check that could not decide (unreadable state, a failed command). The CLI exits 3 and telemetry records `error`. */
export class GuestError extends Error {}

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/u;
export function safeName(kind: string, value: string): string {
  if (!SAFE_NAME.test(value)) throw new GuestError(`${kind} must be letters, digits, dot, dash or underscore: ${JSON.stringify(value)}`);
  return value;
}
export const taskName = (path: string): string => safeName("task file name", basename(path));
const sha256 = (bytes: Buffer): string => createHash("sha256").update(bytes).digest("hex");

const XML_ENTITIES = new Map([["&lt;", "<"], ["&gt;", ">"], ["&quot;", '"'], ["&apos;", "'"], ["&amp;", "&"]]);

/** Short, redacted reason from a failed command; PowerShell sends errors as CLIXML, whose first error line is the message. */
export function errorTail(text: string): string {
  const errors = [...text.matchAll(/<S S="Error">([^<]*)<\/S>/gu)].map((match) => match[1]!.replace(/_x000D__x000A_/gu, "\n").replace(/&[a-z]+;/gu, (entity) => XML_ENTITIES.get(entity) ?? entity));
  const lines = (errors.length ? errors.join("") : text.replace(/#< CLIXML[\s\S]*?<\/Objs>/gu, "")).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  return (errors.length ? lines.slice(0, 1) : lines.slice(-2)).join(" | ").replace(/[A-Za-z0-9+/=]{24,}/gu, (run) => (/\d/u.test(run) && /[A-Za-z]/u.test(run) ? "<redacted>" : run)).slice(0, 200);
}

export type GateOutcome = { guard: string; outcome: "pass" | "block" | "error" };
export const gateOutcomes: GateOutcome[] = [];
async function gated(guard: string, decide: () => Promise<boolean>): Promise<boolean> {
  try {
    const passed = await decide();
    gateOutcomes.push({ guard, outcome: passed ? "pass" : "block" });
    return passed;
  } catch (error) {
    gateOutcomes.push({ guard, outcome: "error" });
    throw error;
  }
}

// macOS guests: a powered-off base bundle `<name>-base` and its disposable clone `<name>-run`, deleted and recloned per run.
export type MacHost = {
  run: Run;
  hashFiles?: (paths: readonly string[]) => Promise<string>;
  launch(args: readonly string[], logPath: string): Promise<number>;
  kill(pid: number): void;
  listBundles(): string[];
  readConfig(bundle: string): string;
  wait(milliseconds: number): Promise<void>;
  now(): Date;
  say: Say;
  tart: string;
  root: string;
  owner: string;
  maxBundles?: number;
  readyImage?: string | undefined;
  workDirectory?: string;
};
export const MAC_MIN_FREE_GIB = 10;
export const MAC_MIN_DISK_GIB = 40;
export const MAC_MAX_BUNDLES = 4;
export const isBase = (name: string): boolean => /-base$/u.test(name);
export const runNameFor = (base: string): string => base.replace(/-base$/u, "-run");

function isRunGuest(host: MacHost, name: string): boolean {
  safeName("guest", name);
  if (/-run$/u.test(name)) return true;
  host.say(`STOP: ${name} is not a run clone (<name>-run)`);
  return false;
}

const isTartRow = (row: unknown): row is { Name: string; Running: boolean } =>
  row !== null && typeof row === "object" && "Name" in row && typeof row.Name === "string" && "Running" in row && typeof row.Running === "boolean";

async function tartList(host: MacHost): Promise<{ Name: string; Running: boolean }[]> {
  const list = await host.run(host.tart, ["list", "--format", "json"]);
  if (list.code !== 0) throw new GuestError(`tart list failed: ${errorTail(list.stderr)}`);
  let rows: unknown;
  try { rows = JSON.parse(list.stdout); } catch { throw new GuestError("tart list output is not JSON"); }
  if (!Array.isArray(rows) || !rows.every(isTartRow) || new Set(rows.map(row => row.Name)).size !== rows.length) throw new GuestError("tart guest count unreadable");
  return rows;
}

async function macDiskGib(host: MacHost): Promise<number> {
  const df = await host.run("/bin/df", ["-k", join(host.root, "tart-home")]);
  const available = Number(df.stdout.trim().split("\n").at(-1)?.trim().split(/\s+/u)[3]);
  if (df.code !== 0 || !Number.isFinite(available)) throw new GuestError("guest storage free space unreadable");
  return Math.floor(available / 1048576);
}

async function tartProcesses(run: Run): Promise<{ owner: string; command: string | undefined }[]> {
  const processes = await run("/bin/ps", ["-axww", "-o", "ruser=,args="]);
  if (processes.code !== 0) throw new GuestError(`ps failed: ${errorTail(processes.stderr)}`);
  if (!processes.stdout.trim()) throw new GuestError("Process list is empty");
  return processes.stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\S+)\s+(?:(?:\S*\/)?tart|\/(?:\S|[ \t]+(?=[^\s/]))*?\/tart\.app\/Contents\/MacOS\/tart)(?:\s+(\S+)|\s*$)/u.exec(line);
    return match ? [{ owner: match[1]!, command: match[2] }] : [];
  });
}

export function macGate(host: MacHost, forBoot: boolean): Promise<boolean> {
  return gated(`install-guests mac ${forBoot ? "boot" : "reset"} gate`, async () => {
    const running = (await tartList(host)).filter((guest) => guest.Running).length;
    const tartOwners = (await tartProcesses(host.run)).filter(({ command }) => command === "run").map(({ owner }) => owner);
    const others = tartOwners.filter(owner => owner !== host.owner).length;
    if (tartOwners.filter(owner => owner === host.owner).length !== running) throw new GuestError("tart processes differ from the configured guest inventory");
    const percent = Number(/free percentage:\s*(\d+)/u.exec((await host.run("/usr/bin/memory_pressure", ["-Q"])).stdout)?.[1]);
    const bytes = Number((await host.run("/usr/sbin/sysctl", ["-n", "hw.memsize"])).stdout.trim());
    if (!Number.isInteger(percent) || !Number.isFinite(bytes) || bytes <= 0) throw new GuestError("free memory unreadable");
    const freeGib = Math.floor(Math.floor(bytes / 1073741824) * percent / 100);
    const diskGib = await macDiskGib(host);
    host.say(`GATE running_guests=${running} other_user_tart=${others} free_pct=${percent} free_gib=${freeGib} disk_free_gib=${diskGib}`);
    const stops = [
      running >= 2 && forBoot && "STOP: two guests are already running",
      others !== 0 && "STOP: another account runs tart",
      forBoot && freeGib < MAC_MIN_FREE_GIB && `STOP: free memory under ${MAC_MIN_FREE_GIB} GiB`,
      diskGib < MAC_MIN_DISK_GIB && `STOP: guest storage under ${MAC_MIN_DISK_GIB} GiB free`,
    ].filter((stop): stop is string => typeof stop === "string");
    stops.forEach(host.say);
    return stops.length === 0;
  });
}

export async function macStop(host: MacHost, name: string): Promise<boolean> {
  if ((await tartList(host)).some((guest) => guest.Name === name && guest.Running)) {
    const stopped = await host.run(host.tart, ["stop", "--timeout", "120", name]);
    if (stopped.code !== 0) host.say(`tart stop exited ${stopped.code}: ${errorTail(stopped.stderr)}`);
  }
  const still = (await tartList(host)).some((guest) => guest.Name === name && guest.Running);
  host.say(still ? `STOP: ${name} still running` : `STOPPED ${name}`);
  return !still;
}

export async function macBoot(host: MacHost, name: string): Promise<boolean> {
  if (!isRunGuest(host, name)) return false;
  if ((await tartList(host)).some(guest => guest.Name === name && guest.Running)) { host.say(`STOP: ${name} is already running`); return false; }
  if (!(await macGate(host, true))) return false;
  const stamp = host.now().toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z");
  const logPath = join(host.root, "runs", `${name}-${stamp}.log`);
  const pid = await host.launch(["run", "--no-graphics", "--no-audio", "--no-usb-accessories", "--no-clipboard", "--vnc-experimental", name], logPath);
  host.say(`BOOTED ${name} pid=${pid} log=${logPath}`);
  let address = "";
  for (let attempt = 0; attempt < 90 && !address; attempt++) {
    const result = await host.run(host.tart, ["ip", name]);
    if (result.code === 0 && result.stdout.trim()) address = result.stdout.trim();
    else await host.wait(2000);
  }
  for (let attempt = 0; address && attempt < 60; attempt++) {
    if ((await host.run(host.tart, ["exec", name, "/usr/bin/true"])).code === 0) { host.say(`READY ${name} ip=${address}`); return true; }
    await host.wait(3000);
  }
  host.kill(pid);
  await macStop(host, name);
  host.say(address ? "STOP: guest agent never answered" : "STOP: guest has no IP");
  return false;
}

function validateReadyImage(name: string | undefined): void {
  if (name === undefined) return;
  safeName("CAIRN_TART_READY_IMAGE", name);
  if (/-(base|run)$/u.test(name)) {
    throw new GuestError("CAIRN_TART_READY_IMAGE cannot use reserved -base or -run suffixes");
  }
}

export function darwinBundles(host: MacHost, except: string): number {
  const readyImage = host.readyImage;
  validateReadyImage(readyImage);
  return host.listBundles().filter((bundle) => bundle !== except && bundle !== readyImage).filter((bundle) => {
    let config: { os?: unknown };
    try { config = JSON.parse(host.readConfig(bundle)) as { os?: unknown }; } catch { throw new GuestError(`unreadable config for bundle ${bundle}`); }
    if (typeof config.os !== "string") throw new GuestError(`config for bundle ${bundle} names no os`);
    return config.os === "darwin";
  }).length;
}

async function hashFiles(paths: readonly string[]): Promise<string> {
  const digests: string[] = [];
  for (const path of paths) {
    if (!lstatSync(path).isFile()) throw new Error(`not a regular file: ${path}`);
    const digest = createHash("sha256");
    for await (const chunk of createReadStream(path, { highWaterMark: 4 * 1024 * 1024 }) as AsyncIterable<Buffer>) digest.update(chunk);
    digests.push(digest.digest("hex"));
  }
  return digests.join("\n");
}

export async function macBaseHashes(host: MacHost, base: string): Promise<string> {
  const directory = join(host.root, "tart-home", "vms", base);
  try {
    return await (host.hashFiles ?? hashFiles)([join(directory, "disk.img"), join(directory, "nvram.bin")]);
  } catch (error) {
    const detail = errorTail(error instanceof Error ? error.message : String(error));
    throw new GuestError(`base hashes unreadable for ${base}: ${detail}`, { cause: error });
  }
}

function resetNames(host: MacHost, base: string, run: string): boolean {
  safeName("base", base);
  safeName("run guest", run);
  if (!isBase(base) || run !== runNameFor(base)) { host.say(`STOP: ${run} is not the run clone of ${base}`); return false; }
  if (host.listBundles().includes(base)) return true;
  host.say(`STOP: base ${base} not found`);
  return false;
}

export async function macReset(host: MacHost, base: string, run: string): Promise<boolean> {
  validateReadyImage(host.readyImage);
  if (!resetNames(host, base, run) || !(await macStop(host, run)) || !(await macGate(host, false))) return false;
  const maxBundles = host.maxBundles ?? MAC_MAX_BUNDLES;
  if (darwinBundles(host, run) + 1 > maxBundles) { host.say(`STOP: macOS bundle limit ${maxBundles} reached`); return false; }
  const before = await macBaseHashes(host, base);
  if (host.listBundles().includes(run)) {
    const deleted = await host.run(host.tart, ["delete", run]);
    if (deleted.code !== 0) throw new GuestError(`tart delete failed: ${errorTail(deleted.stderr)}`);
  }
  const cloned = await host.run(host.tart, ["clone", base, run]);
  if (cloned.code !== 0) throw new GuestError(`tart clone failed: ${errorTail(cloned.stderr)}`);
  if ((await macBaseHashes(host, base)) !== before) { host.say("STOP: base files changed during the clone"); return false; }
  host.say(`RESET ${run} from ${base}; base hashes unchanged`);
  return true;
}

const guestShell = (host: MacHost, guest: string, script: string, input?: Buffer): Promise<Result> =>
  host.run(host.tart, ["exec", ...(input === undefined ? [] : ["-i"]), guest, "/bin/zsh", "-c", script], input);

export async function macTaskIn(host: MacHost, guest: string, name: string, content: Buffer): Promise<boolean> {
  if (!isRunGuest(host, guest)) return false;
  const directory = host.workDirectory ?? "/Users/Shared/cairn-task";
  const quote = (value: string) => `'${value.replace(/'/gu, "'\\''")}'`;
  const target = quote(join(directory, taskName(name)));
  const result = await guestShell(host, guest, `mkdir -p ${quote(directory)} && cat > ${target} && shasum -a 256 ${target}`, content);
  const received = result.stdout.trim().split(/\s+/u)[0];
  if (result.code !== 0 || received !== sha256(content)) { host.say(`STOP: task file did not arrive intact ${errorTail(result.stderr)}`.trim()); return false; }
  host.say(`TASK_IN ${name} sha256=${received}`);
  return true;
}

export async function macReportOut(host: MacHost, guest: string, path: string): Promise<string | undefined> {
  if (!isRunGuest(host, guest)) return undefined;
  const result = await host.run(host.tart, ["exec", guest, "/bin/cat", path]);
  if (result.code !== 0) { host.say(`STOP: report unreadable at ${path}: ${errorTail(result.stderr)}`); return undefined; }
  if (!result.stdout.trim()) { host.say(`STOP: report is empty at ${path}`); return undefined; }
  return result.stdout;
}

async function macProofSteps(host: MacHost, base: string, run: string, marker: string): Promise<boolean> {
  if (!(await macReset(host, base, run)) || !(await macBoot(host, run))) return false;
  const written = await guestShell(host, run, `echo marker > ${marker} && test -e ${marker} && echo WRITTEN`);
  if (written.code !== 0 || written.stdout.trim() !== "WRITTEN") { host.say("STOP: marker not written"); return false; }
  if (!(await macStop(host, run)) || !(await macReset(host, base, run)) || !(await macBoot(host, run))) return false;
  const after = await guestShell(host, run, `if [ -e ${marker} ]; then echo PRESENT; else echo GONE; fi`);
  const token = after.stdout.trim();
  if (after.code !== 0 || (token !== "GONE" && token !== "PRESENT")) throw new GuestError(`post-reset check did not run (exit ${after.code}): ${errorTail(after.stderr)}`);
  if (token === "PRESENT") { host.say("RESET_PROOF_FAIL marker survived the reset"); return false; }
  return true;
}

export type MacCarryConfig = { guest: string; home: string; node: string; gh: string; codex: string; claude: string; store: string; claudeRepair: string[] };
export type MacCarryStore = { read(name: string): Buffer | undefined; replace(name: string, content: Buffer): void };

export function parseMacCarryConfig(raw: unknown): MacCarryConfig {
  const config = raw as Partial<MacCarryConfig> | null;
  if (!config || typeof config !== "object" || typeof config.guest !== "string" || !/-run$/u.test(config.guest)) throw new GuestError("Mac carry config needs a run guest");
  safeName("guest", config.guest);
  for (const key of ["home", "node", "gh", "codex", "claude", "store"] as const) {
    const value = config[key];
    if (typeof value !== "string" || !isAbsolute(value) || value !== resolve(value)) throw new GuestError(`Mac carry ${key} must be an absolute normalized path`);
  }
  if (!Array.isArray(config.claudeRepair) || config.claudeRepair.length === 0 || !config.claudeRepair.every(value => typeof value === "string" && value.length > 0)
    || !isAbsolute(config.claudeRepair[0]!)) throw new GuestError("Mac carry needs an absolute desktop Claude repair command");
  return config as MacCarryConfig;
}

function privateMacPath(path: string, directory = false): void {
  const info = lstatSync(path);
  if (info.uid !== userInfo().uid || (info.mode & 0o077) !== 0 || (directory ? !info.isDirectory() : !info.isFile())) throw new GuestError("Mac carry path must be owner-only and not a link");
}

function noMacLinks(path: string): void {
  for (let parent = path; ; parent = dirname(parent)) {
    if (lstatSync(parent, { throwIfNoEntry: false })?.isSymbolicLink()) throw new GuestError("Mac carry path contains a link");
    if (parent === dirname(parent)) break;
  }
}

export function macFileStore(config: MacCarryConfig, create: boolean): MacCarryStore {
  const directory = join(config.store, config.guest);
  noMacLinks(directory);
  if (create) mkdirSync(directory, { recursive: true, mode: 0o700 });
  privateMacPath(directory, true);
  const identity = join(directory, "identity.json");
  const wanted = JSON.stringify({ guest: config.guest, home: config.home });
  if (create && !exists(identity)) writeFileSync(identity, wanted, { flag: "wx", mode: 0o600 });
  privateMacPath(identity);
  if (readFileSync(identity, "utf8") !== wanted) throw new GuestError("Mac carry store belongs to another guest");
  const path = (name: string) => join(directory, safeName("carry name", name));
  return {
    read: name => {
      if (!exists(path(name))) return undefined;
      privateMacPath(path(name));
      if (lstatSync(path(name)).size > CARRY_MAX_BYTES) throw new GuestError("Mac carry file too large");
      return readFileSync(path(name));
    },
    replace: (name, content) => {
      const target = path(name), temporary = `${target}.${randomUUID()}.tmp`, previous = `${target}.previous`;
      if (exists(target)) privateMacPath(target);
      if (exists(previous)) privateMacPath(previous);
      writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
      try {
        if (exists(target)) copyFileSync(target, previous);
        renameSync(temporary, target);
        if (!readFileSync(target).equals(content)) throw new GuestError("Mac carry stored readback differs");
      } finally { rmSync(temporary, { force: true }); }
    },
  };
}

function exists(path: string): boolean {
  try { lstatSync(path); return true; } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return false; throw error; }
}

// The guest agent moves files only. Keychain access and CLI checks stay in the guest's Terminal task.
const MAC_CARRY_IO = String.raw`
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto'), os = require('node:os');
let input = '';
process.stdin.setEncoding('utf8'); process.stdin.on('data', chunk => input += chunk);
process.stdin.on('end', () => {
  try {
    const request = JSON.parse(input), target = request.path;
    if (os.homedir() !== request.home || !target.startsWith(request.home + '/')) throw Error();
    for (let parent = path.dirname(target); ; parent = path.dirname(parent)) {
      if (fs.lstatSync(parent, {throwIfNoEntry:false})?.isSymbolicLink()) throw Error();
      if (parent === path.dirname(parent)) break;
    }
    const info = fs.lstatSync(target, {throwIfNoEntry:false});
    if (info) {
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 262144) throw Error();
    }
    if (request.mode === 'read') {
      process.stdout.write(fs.readFileSync(target).toString('base64'));
    } else {
      const bytes = Buffer.from(request.data, 'base64'), temporary = target + '.' + crypto.randomUUID() + '.tmp';
      fs.mkdirSync(path.dirname(target), {recursive:true, mode:0o700});
      try {
        fs.writeFileSync(temporary, bytes, {flag:'wx', mode:0o600}); fs.renameSync(temporary, target);
        process.stdout.write(crypto.createHash('sha256').update(fs.readFileSync(target)).digest('hex'));
      } finally { fs.rmSync(temporary, {force:true}); }
    }
  } catch { process.stderr.write('Guest carry failed\n'); process.exitCode = 1; }
});`;

const macCarryFiles = (config: MacCarryConfig) => [
  { name: "gh-hosts.yml", path: join(config.home, ".config/gh/hosts.yml") },
  { name: "codex-auth.json", path: join(config.home, ".codex/auth.json") },
];

function macCarriedOut(name: string, response: string): Buffer {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(response)) throw new GuestError("Mac carry response unreadable");
  const content = Buffer.from(response, "base64");
  if (content.length === 0 || content.length > CARRY_MAX_BYTES) throw new GuestError(`Mac carry guest file empty or too large: ${name}; stored copy kept`);
  if (name.endsWith(".json")) {
    try { JSON.parse(content.toString("utf8")); } catch { throw new GuestError("Mac carry guest JSON unreadable; stored copy kept"); }
  }
  return content;
}

export async function macCarry(host: MacHost, config: MacCarryConfig, store: MacCarryStore, mode: "in" | "out"): Promise<boolean> {
  if (!isRunGuest(host, config.guest) || !(await tartList(host)).some(guest => guest.Name === config.guest && guest.Running)) throw new GuestError("Mac carry needs its running clone");
  const pending: { name: string; content: Buffer }[] = [];
  const entries = macCarryFiles(config).map(entry => {
    const saved = mode === "in" ? store.read(entry.name) : undefined;
    if (mode === "in" && (saved === undefined || saved.length === 0 || saved.length > CARRY_MAX_BYTES)) throw new GuestError(`Mac carry save missing, empty or too large: ${entry.name}`);
    return { ...entry, saved };
  });
  for (const { saved, ...entry } of entries) {
    const request = JSON.stringify({ path: entry.path, home: config.home, mode: mode === "in" ? "write" : "read", data: saved?.toString("base64") });
    const result = await host.run(host.tart, ["exec", "-i", config.guest, config.node, "-e", MAC_CARRY_IO], request);
    if (result.code !== 0) throw new GuestError(`Mac carry ${mode} failed: ${entry.name}; stored copy kept`);
    if (mode === "in") {
      if (result.stdout !== sha256(saved!)) throw new GuestError(`Mac carry readback differs: ${entry.name}`);
    } else {
      pending.push({ name: entry.name, content: macCarriedOut(entry.name, result.stdout) });
    }
  }
  for (const entry of pending) store.replace(entry.name, entry.content);
  host.say(`CARRY_${mode.toUpperCase()} ${config.guest}; gh and Codex files verified; desktop sign-in check required`);
  return true;
}

export async function requireMacGuestDesktop(home: string, run: Run): Promise<void> {
  const aqua = await run("/bin/launchctl", ["managername"]);
  const virtual = await run("/usr/sbin/sysctl", ["-n", "kern.hv_vmm_present"]);
  if (process.platform !== "darwin" || homedir() !== home || aqua.code !== 0 || aqua.stdout.trim() !== "Aqua" || virtual.code !== 0 || virtual.stdout.trim() !== "1") throw new GuestError("Sign-in checks require the guest desktop Terminal");
  let ancestor = process.ppid, terminal = false;
  for (let depth = 0; depth < 32 && ancestor > 1; depth++) {
    const result = await run("/bin/ps", ["-p", String(ancestor), "-o", "ppid=,comm="]);
    const row = /^\s*(\d+)\s+(.+?)\s*$/u.exec(result.stdout);
    if (result.code !== 0 || row === null) throw new GuestError("Guest Terminal ancestry unreadable");
    if (row[2] === "/System/Applications/Utilities/Terminal.app/Contents/MacOS/Terminal") { terminal = true; break; }
    ancestor = Number(row[1]);
  }
  if (!terminal) throw new GuestError("Sign-in checks must descend from guest Terminal");
}

export async function macDesktopSignins(config: MacCarryConfig, run: Run, say: Say): Promise<boolean> {
  await requireMacGuestDesktop(config.home, run);
  for (const [program, args] of [[config.gh, ["auth", "status"]], [config.codex, ["login", "status"]]] as const) {
    const result = await run(program, args);
    if (result.code !== 0 || !(result.stdout + result.stderr).trim()) throw new GuestError(`Guest ${program} sign-in check failed`);
  }
  const github = await run(config.gh, ["auth", "token"]);
  if (github.code !== 0 || !github.stdout.trim() || (await run(config.gh, ["auth", "login", "--with-token", "--insecure-storage"], github.stdout)).code !== 0) throw new GuestError("Guest gh file sign-in save failed");
  for (const entry of macCarryFiles(config)) { noMacLinks(entry.path); privateMacPath(entry.path); }
  const signedIn = async () => {
    const result = await run(config.claude, ["auth", "status"]);
    try {
      const status = JSON.parse(result.stdout) as { loggedIn?: unknown };
      if (typeof status?.loggedIn !== "boolean" || (status.loggedIn && result.code !== 0)) throw new Error();
      return status.loggedIn;
    } catch { throw new GuestError("Claude auth status unreadable"); }
  };
  if (!(await signedIn())) {
    say("CLAUDE_SIGNIN_REPAIR_REQUIRED");
    const [program, ...args] = config.claudeRepair;
    if ((await run(program!, args)).code !== 0 || !(await signedIn())) throw new GuestError("Guest Claude browser sign-in repair failed");
  }
  say("SIGNINS_READY gh Codex Claude; guest desktop verified");
  return true;
}

export async function macProof(host: MacHost, base: string, run: string): Promise<boolean> {
  validateReadyImage(host.readyImage);
  if (!resetNames(host, base, run)) return false;
  const start = await macBaseHashes(host, base);
  let passed = false;
  try { passed = await macProofSteps(host, base, run, `/Users/Shared/cairn-reset-${randomUUID()}`); }
  finally { if (!(await macStop(host, run))) passed = false; }
  if (!passed) return false;
  if ((await macBaseHashes(host, base)) !== start) { host.say("RESET_PROOF_FAIL base files changed during the proof"); return false; }
  host.say("RESET_PROOF_PASS marker gone after reset; base hashes unchanged across the proof");
  return true;
}

// Windows guests: one Hyper-V VM per role with a powered-off checkpoint (named "base" unless --checkpoint names another); a reset restores it.
// PowerShell only gathers facts and acts; every pass or stop decision is made here.
export type WindowsFacts = { exists: boolean; state: string; checkpoints: string[]; memoryGib: number; freeGib: number; diskFreeGib: number; runnerJobs: number; disk: string; baseDisk: string };
export const WINDOWS_RESERVE_GIB = 3;
export const WINDOWS_MIN_DISK_GIB = 40;
export const WINDOWS_TASK_MAX_BYTES = 6144;
const COMMAND_LINE_LIMIT = 32_000;

export function checkFacts(raw: unknown, checkpoint = "base"): WindowsFacts {
  const facts = raw as Partial<WindowsFacts> | null;
  const numbers = [facts?.memoryGib, facts?.freeGib, facts?.diskFreeGib, facts?.runnerJobs];
  if (!facts || typeof facts.exists !== "boolean" || !Array.isArray(facts.checkpoints) || numbers.some((value) => typeof value !== "number" || !Number.isFinite(value))) {
    throw new GuestError("Hyper-V facts unreadable");
  }
  if (facts.checkpoints.includes(checkpoint) && !facts.baseDisk) throw new GuestError(`${checkpoint} checkpoint disk unreadable`);
  return { state: "", disk: "", baseDisk: "", ...facts } as WindowsFacts;
}

const activeIsBase = (facts: WindowsFacts): boolean => !/\.avhdx$/iu.test(facts.disk) || facts.disk.toLowerCase() === facts.baseDisk.toLowerCase();

export function windowsGate(facts: WindowsFacts, forStart: boolean, checkpoint = "base"): string[] {
  if (!facts.exists) return ["STOP: VM not found"];
  return [
    !facts.checkpoints.includes(checkpoint) && `STOP: VM has no ${checkpoint} checkpoint`,
    activeIsBase(facts) && "STOP: active disk is the base disk",
    facts.diskFreeGib < WINDOWS_MIN_DISK_GIB && `STOP: guest storage under ${WINDOWS_MIN_DISK_GIB} GiB free`,
    forStart && facts.state !== "Off" && `STOP: VM is ${facts.state}, not Off`,
    forStart && facts.freeGib < facts.memoryGib + WINDOWS_RESERVE_GIB && `STOP: host memory under ${facts.memoryGib + WINDOWS_RESERVE_GIB} GiB free`,
    forStart && facts.runnerJobs > 0 && "STOP: CI runner is busy",
  ].filter((stop): stop is string => typeof stop === "string");
}

export const psQuote = (value: string): string => `'${value.replace(/['\u2018-\u201B]/gu, (quote) => quote + quote)}'`;

const SECRET_PRELUDE = String.raw`$item=Get-Item -LiteralPath $secrets -Force
if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.PSIsContainer){ throw 'Secrets file must be a plain file, not a link' }
$allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
$others=@((Get-Acl -LiteralPath $secrets).Access | Where-Object { $_.AccessControlType -eq 'Allow' -and $allowed -notcontains $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value })
if($others.Count){ throw 'Secrets file must be owner-only (current user, SYSTEM, Administrators)' }
try { $secret=[IO.File]::ReadAllText($item.FullName) | ConvertFrom-Json } catch { throw 'Secrets file is not valid JSON' }
if([string]::IsNullOrWhiteSpace([string]$secret.vmadmin)){ throw 'Secrets file has no vmadmin password' }
$cred=New-Object pscredential('vmadmin',(ConvertTo-SecureString ([string]$secret.vmadmin) -AsPlainText -Force))
Remove-Variable secret
function InGuest([scriptblock]$block,$arguments){ Invoke-Command -VMName $vm -Credential $cred -ScriptBlock $block -ArgumentList $arguments }`;

export function powershellScript(vm: string, body: string, secrets?: string): string {
  return [
    "$ErrorActionPreference='Stop'", "$ProgressPreference='SilentlyContinue'", `$vm=${psQuote(safeName("VM", vm))}`,
    "function Emit($value){ Write-Output ('RESULT ' + ($value | ConvertTo-Json -Compress -Depth 4)) }",
    ...(secrets === undefined ? [] : [`$secrets=${psQuote(secrets)}`, SECRET_PRELUDE]),
    body,
  ].join("\n");
}

export function parseResult<T>(output: string): T {
  const line = output.split(/\r?\n/u).reverse().find((candidate) => candidate.startsWith("RESULT "));
  if (!line) throw new GuestError("PowerShell finished without a RESULT line");
  return JSON.parse(line.slice("RESULT ".length)) as T;
}

export async function powershell<T>(run: Run, script: string, input?: string): Promise<T> {
  const encoded = Buffer.from(script, "utf16le").toString("base64");
  if (encoded.length > COMMAND_LINE_LIMIT) throw new GuestError(`PowerShell command is ${encoded.length} characters, over the ${COMMAND_LINE_LIMIT} limit`);
  const result = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded], input);
  if (result.code !== 0) throw new GuestError(`PowerShell exited ${result.code}: ${errorTail(result.stderr || result.stdout)}`);
  return parseResult<T>(result.stdout);
}

// runnerJobs leaves out the Runner.Worker this command runs under, so a CI job on the host can reset its own guest.
const FACTS = String.raw`$machine=Get-VM -Name $vm -ErrorAction SilentlyContinue
$os=Get-CimInstance Win32_OperatingSystem
$snapshots=if($machine){@(Get-VMSnapshot -VMName $vm -ErrorAction Stop)}else{@()}
$base=@($snapshots | Where-Object { $_.Name -eq $checkpoint })
$ancestors=@(); $process=Get-CimInstance Win32_Process -Filter "ProcessId=$PID"
while($process -and $ancestors.Count -lt 32){ $ancestors+=[int]$process.ProcessId; $process=Get-CimInstance Win32_Process -Filter "ProcessId=$($process.ParentProcessId)" }
$baseDisk=if($base.Count){[string]($base[0] | Get-VMHardDiskDrive -ErrorAction Stop).Path}else{''}
$where=if($baseDisk){$baseDisk}elseif($machine){$machine.Path}else{$env:SystemDrive + '\'}
Emit @{ exists=[bool]$machine; state=[string]$machine.State; checkpoints=@($snapshots | ForEach-Object { $_.Name });
 memoryGib=[math]::Round($machine.MemoryStartup/1GB,2); freeGib=[math]::Round($os.FreePhysicalMemory*1KB/1GB,2);
 diskFreeGib=[math]::Round(([IO.DriveInfo]::new([IO.Path]::GetPathRoot($where))).AvailableFreeSpace/1GB,2);
 runnerJobs=@(Get-Process -Name Runner.Worker -ErrorAction SilentlyContinue | Where-Object { $ancestors -notcontains $_.Id }).Count; disk=[string](Get-VMHardDiskDrive -VMName $vm -ErrorAction SilentlyContinue).Path; baseDisk=$baseDisk }`;
const RESTORE = String.raw`if((Get-VM $vm).State -ne 'Off'){ Stop-VM -Name $vm -TurnOff -Force }
Restore-VMSnapshot -VMName $vm -Name $checkpoint -Confirm:$false
Emit @{ state=[string](Get-VM $vm).State; disk=[string](Get-VMHardDiskDrive -VMName $vm).Path }`;
const START = String.raw`Start-VM -Name $vm
$clock=[Diagnostics.Stopwatch]::StartNew(); $session=''
while($clock.Elapsed.TotalMinutes -lt 10 -and $session -notmatch 'person'){
 try { $session=[string](InGuest { ((Get-Process explorer -IncludeUserName -ErrorAction SilentlyContinue | ForEach-Object { $_.UserName + '@' + $_.SessionId }) -join ',') } @()) } catch { $session='' }
 if($session -notmatch 'person'){ Start-Sleep -Seconds 5 } }
Emit @{ ready=($session -match 'person'); session=$session; seconds=[math]::Round($clock.Elapsed.TotalSeconds) }`;
const STOP = String.raw`if((Get-VM $vm).State -ne 'Off'){ Stop-VM -Name $vm -Force }
Emit @{ state=[string](Get-VM $vm).State }`;
const BASE_HASH = String.raw`$base=(Get-VMSnapshot -VMName $vm -Name $checkpoint | Get-VMHardDiskDrive).Path
$record=$base + '.sha256'
Emit @{ path=$base; hash=(Get-FileHash -Algorithm SHA256 -LiteralPath $base).Hash.ToLower(); recorded=$(if(Test-Path -LiteralPath $record){ ([IO.File]::ReadAllText($record)).Trim().ToLower() }else{ '' }) }`;
const RECORD_BASE = String.raw`$base=(Get-VMSnapshot -VMName $vm -Name $checkpoint | Get-VMHardDiskDrive).Path
$record=$base + '.sha256'
if(Test-Path -LiteralPath $record){ throw 'A base hash is already recorded' }
[IO.File]::WriteAllText($record, $hash)
Emit @{ path=$record }`;

export type WindowsOps = {
  facts(vm: string, checkpoint: string): Promise<WindowsFacts>;
  restore(vm: string, checkpoint: string): Promise<{ state: string; disk: string }>;
  start(vm: string, secrets: string): Promise<{ ready: boolean; session: string; seconds: number }>;
  stop(vm: string): Promise<{ state: string }>;
  baseHash(vm: string, checkpoint: string): Promise<{ path: string; hash: string; recorded: string }>;
  recordBase(vm: string, checkpoint: string, hash: string): Promise<{ path: string }>;
  guest(vm: string, secrets: string, block: string, ...values: string[]): Promise<{ value: string }>;
  /** Like guest, but the first block argument arrives on stdin, so file contents never sit on a command line. */
  guestWithInput(vm: string, secrets: string, block: string, input: string, ...values: string[]): Promise<{ value: string }>;
  storeCheck(store: string): Promise<{ ok: boolean }>;
  wait(milliseconds: number): Promise<void>;
};

const withCheckpoint = (checkpoint: string, body: string): string => `$checkpoint=${psQuote(safeName("checkpoint", checkpoint))}\n${body}`;
const inGuest = (block: string, values: string[], first?: string): string =>
  `Emit @{ value=[string](InGuest ([scriptblock]::Create(${psQuote(block)})) @(${[...(first === undefined ? [] : [first]), ...values.map(psQuote)].join(",")})) }`;
const STORE_CHECK = String.raw`$item=Get-Item -LiteralPath $store -Force
if(($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or -not $item.PSIsContainer){ throw 'Carry store must be a plain folder, not a link' }
$allowed=@([Security.Principal.WindowsIdentity]::GetCurrent().User.Value,'S-1-5-18','S-1-5-32-544')
$others=@((Get-Acl -LiteralPath $store).Access | Where-Object { $_.AccessControlType -eq 'Allow' -and $allowed -notcontains $_.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value })
if($others.Count){ throw 'Carry store must be owner-only (current user, SYSTEM, Administrators)' }
Emit @{ ok=$true }`;

export function windowsOps(run: Run): WindowsOps {
  return {
    facts: async (vm, checkpoint) => checkFacts(await powershell(run, powershellScript(vm, withCheckpoint(checkpoint, FACTS))), checkpoint),
    restore: (vm, checkpoint) => powershell(run, powershellScript(vm, withCheckpoint(checkpoint, RESTORE))),
    start: (vm, secrets) => powershell(run, powershellScript(vm, START, secrets)),
    stop: (vm) => powershell(run, powershellScript(vm, STOP)),
    baseHash: (vm, checkpoint) => powershell(run, powershellScript(vm, withCheckpoint(checkpoint, BASE_HASH))),
    recordBase: (vm, checkpoint, hash) => powershell(run, powershellScript(vm, withCheckpoint(checkpoint, `$hash=${psQuote(hash)}\n${RECORD_BASE}`))),
    guest: (vm, secrets, block, ...values) => powershell(run, powershellScript(vm, inGuest(block, values), secrets)),
    guestWithInput: (vm, secrets, block, input, ...values) =>
      powershell(run, powershellScript(vm, `$stdin=[Console]::In.ReadToEnd().Trim()\n${inGuest(block, values, "$stdin")}`, secrets), input),
    storeCheck: (store) => powershell(run, powershellScript("store", `$store=${psQuote(store)}\n${STORE_CHECK}`)),
    wait: (milliseconds) => new Promise((resolveWait) => { setTimeout(resolveWait, milliseconds); }),
  };
}

function windowsGated(ops: WindowsOps, vm: string, checkpoint: string, forStart: boolean, say: Say): Promise<boolean> {
  return gated(`install-guests windows ${forStart ? "start" : "reset"} gate`, async () => {
    const stops = windowsGate(await ops.facts(safeName("VM", vm), checkpoint), forStart, checkpoint);
    stops.forEach(say);
    return stops.length === 0;
  });
}

const GUEST_JOBS = "@(Get-Process -Name Runner.Worker -ErrorAction SilentlyContinue).Count";

/** Restores the checkpoint. A running guest is asked whether its runner has a job; a job, or no answer, refuses the reset. */
export async function windowsReset(ops: WindowsOps, vm: string, checkpoint: string, secrets: string, say: Say): Promise<boolean> {
  if (!(await windowsGated(ops, vm, checkpoint, false, say))) return false;
  if ((await ops.facts(vm, checkpoint)).state !== "Off") {
    let jobs: string;
    try { jobs = (await ops.guest(vm, secrets, GUEST_JOBS)).value.trim(); }
    catch (error) { throw new GuestError(`could not ask the guest whether its runner has a job; nothing reset (${error instanceof Error ? errorTail(error.message) : "unknown"})`); }
    if (!/^\d+$/u.test(jobs)) throw new GuestError(`guest runner job count unreadable: ${JSON.stringify(jobs)}`);
    if (jobs !== "0") { say(`STOP: the guest's runner is busy (${jobs} job)`); return false; }
  }
  const restored = await ops.restore(vm, checkpoint);
  const { baseDisk } = await ops.facts(vm, checkpoint);
  if (restored.state !== "Off" || !/\.avhdx$/iu.test(restored.disk) || restored.disk.toLowerCase() === baseDisk.toLowerCase()) {
    say(`STOP: restore left ${restored.state} on ${restored.disk}`);
    return false;
  }
  say(`RESET ${vm} to ${checkpoint}; disk=${restored.disk}`);
  return true;
}

export async function windowsStart(ops: WindowsOps, vm: string, checkpoint: string, secrets: string, say: Say): Promise<boolean> {
  if (!(await windowsGated(ops, vm, checkpoint, true, say))) return false;
  let ready = false;
  try {
    const started = await ops.start(vm, secrets);
    ready = started.ready;
    say(ready ? `READY ${vm} ${started.session} after ${started.seconds}s` : `STOP: no person session after ${started.seconds}s`);
  } finally {
    if (!ready) await windowsStop(ops, vm, say);
  }
  return ready;
}

export async function windowsStop(ops: WindowsOps, vm: string, say: Say): Promise<boolean> {
  const { state } = await ops.stop(safeName("VM", vm));
  say(state === "Off" ? `STOPPED ${vm} Off` : `STOP: ${vm} still ${state}`);
  return state === "Off";
}

export async function windowsRecordBase(ops: WindowsOps, vm: string, checkpoint: string, say: Say): Promise<boolean> {
  const facts = await ops.facts(safeName("VM", vm), checkpoint);
  if (!facts.exists || !facts.checkpoints.includes(checkpoint) || facts.state !== "Off") { say(`STOP: VM must be Off with a ${checkpoint} checkpoint`); return false; }
  const base = await ops.baseHash(vm, checkpoint);
  if (base.recorded) {
    say(base.recorded === base.hash ? `BASE_RECORDED ${base.path} already matches` : "STOP: a different base hash is already recorded");
    return base.recorded === base.hash;
  }
  const { path } = await ops.recordBase(vm, checkpoint, base.hash);
  say(`BASE_RECORDED ${path} sha256=${base.hash}`);
  return true;
}

async function baseMatches(ops: WindowsOps, vm: string, checkpoint: string, say: Say, when: string): Promise<boolean> {
  const base = await ops.baseHash(vm, checkpoint);
  if (base.recorded && base.hash === base.recorded) return true;
  say(base.recorded ? `RESET_PROOF_FAIL base disk changed ${when}` : "STOP: no recorded base hash");
  return false;
}

async function runningOnRunDisk(ops: WindowsOps, vm: string, checkpoint: string, guard: string, say: Say): Promise<boolean> {
  return gated(guard, async () => {
    const facts = await ops.facts(safeName("VM", vm), checkpoint);
    const stop = !facts.exists ? "STOP: VM not found" : !facts.checkpoints.includes(checkpoint) ? `STOP: VM has no ${checkpoint} checkpoint`
      : facts.state !== "Running" ? `STOP: VM is ${facts.state}, not Running` : activeIsBase(facts) ? "STOP: active disk is the base disk" : "";
    if (stop) say(stop);
    return !stop;
  });
}

const TASK_FOLDER = "C:\\Users\\Public\\Documents\\cairn-task";
const WRITE_TASK = String.raw`param($folder,$name,$content) New-Item -ItemType Directory -Force -Path $folder | Out-Null
$path=Join-Path $folder $name; [IO.File]::WriteAllBytes($path,[Convert]::FromBase64String($content)); (Get-FileHash -Algorithm SHA256 -LiteralPath $path).Hash.ToLower()`;
const READ_FILE = String.raw`param($path) if(Test-Path -LiteralPath $path){ [Convert]::ToBase64String([IO.File]::ReadAllBytes($path)) } else { 'MISSING' }`;

export async function windowsTaskIn(ops: WindowsOps, vm: string, secrets: string, name: string, content: Buffer, say: Say, checkpoint = "base"): Promise<boolean> {
  if (!(await runningOnRunDisk(ops, vm, checkpoint, "install-guests windows task-in gate", say))) return false;
  if (content.length > WINDOWS_TASK_MAX_BYTES) { say(`STOP: task file over ${WINDOWS_TASK_MAX_BYTES} bytes`); return false; }
  const { value } = await ops.guest(safeName("VM", vm), secrets, WRITE_TASK, TASK_FOLDER, taskName(name), content.toString("base64"));
  if (value !== sha256(content)) { say("STOP: task file did not arrive intact"); return false; }
  say(`TASK_IN ${TASK_FOLDER}\\${name} sha256=${value}`);
  return true;
}

export async function windowsReportOut(ops: WindowsOps, vm: string, secrets: string, path: string, say: Say): Promise<string | undefined> {
  const { value } = await ops.guest(safeName("VM", vm), secrets, READ_FILE, path);
  if (value === "MISSING") { say(`STOP: report missing at ${path}`); return undefined; }
  if (!value) { say(`STOP: report is empty at ${path}`); return undefined; }
  return Buffer.from(value, "base64").toString("utf8");
}

async function windowsProofSteps(ops: WindowsOps, vm: string, checkpoint: string, secrets: string, say: Say, touched: { value: boolean }): Promise<boolean> {
  const marker = `C:\\Users\\Public\\cairn-reset-${randomUUID()}.txt`;
  const write = "param($path) Set-Content -LiteralPath $path -Value marker; New-LocalUser -Name resetprobe -NoPassword | Out-Null; [string]((Test-Path -LiteralPath $path) -and [bool](Get-LocalUser resetprobe))";
  const check = "param($path) if((Test-Path -LiteralPath $path) -or [bool](Get-LocalUser resetprobe -ErrorAction SilentlyContinue)){ 'PRESENT' } else { 'GONE' }";
  if (!(await windowsReset(ops, vm, checkpoint, secrets, say))) return false;
  touched.value = true;
  if (!(await windowsStart(ops, vm, checkpoint, secrets, say))) return false;
  if ((await ops.guest(vm, secrets, write, marker)).value !== "True") { say("STOP: marker not written"); return false; }
  if (!(await windowsStop(ops, vm, say)) || !(await windowsReset(ops, vm, checkpoint, secrets, say)) || !(await windowsStart(ops, vm, checkpoint, secrets, say))) return false;
  const token = (await ops.guest(vm, secrets, check, marker)).value;
  if (token !== "GONE" && token !== "PRESENT") throw new GuestError(`post-reset check returned ${JSON.stringify(token)}`);
  if (token === "PRESENT") { say("RESET_PROOF_FAIL marker or test user survived the reset"); return false; }
  return true;
}

export async function windowsProof(ops: WindowsOps, vm: string, checkpoint: string, secrets: string, say: Say): Promise<boolean> {
  if (!(await baseMatches(ops, safeName("VM", vm), checkpoint, say, "before the proof"))) return false;
  const touched = { value: false };
  let passed = false;
  try { passed = await windowsProofSteps(ops, vm, checkpoint, secrets, say, touched); }
  finally {
    if (touched.value && !((await windowsStop(ops, vm, say)) && (await windowsReset(ops, vm, checkpoint, secrets, say)))) passed = false;
  }
  if (!passed || !(await baseMatches(ops, vm, checkpoint, say, "after the proof"))) return false;
  say(`RESET_PROOF_PASS marker and test user gone after reset; ${checkpoint} disk unchanged across the proof`);
  return true;
}

// Carry: files that must outlive a reset (sign-ins, tokens) live in an owner-only store on the host, outside the guest disk.
// carry-in copies each into the restored guest; carry-out copies the guest's current copy back, because some rotate during a run.
// Neither prints contents or hashes. Guest files are reached only through robocopy's backup mode, because vmadmin cannot open a
// person-only folder; the folder is checked for a link, and reads skip a file that is a link (/XJF). A copy with /COPY:S also
// stamps the staging folder's security onto the destination folder, so the write snapshots that folder's security and puts it back.
export type CarryEntry = { name: string; guest: string; sddl: string; writeBack: boolean };
export type GuestConfig = { vm: string; secrets: string; store: string; runnerDir: string };
export const CARRY_MAX_BYTES = 262_144;
const WINDOWS_ABSOLUTE = /^[A-Za-z]:\\[^"*?<>|\r\n]+$/u;
const PROFILE_PATH = /^[A-Za-z]:\\Users\\[^\\"*?<>|:\r\n]+\\[^"*?<>|:\r\n]+$/u;

export function parseGuestConfig(raw: unknown): GuestConfig {
  const config = raw as Partial<GuestConfig> | null;
  if (!config || typeof config !== "object") throw new GuestError("guest config must be an object");
  for (const key of ["secrets", "store", "runnerDir"] as const) {
    const value = config[key];
    if (typeof value !== "string" || !WINDOWS_ABSOLUTE.test(value) || value.split("\\").includes("..")) throw new GuestError(`guest config ${key} must be an absolute Windows path`);
  }
  if (typeof config.vm !== "string") throw new GuestError("guest config vm must be a VM name");
  return { vm: safeName("VM", config.vm), secrets: config.secrets!, store: config.store!, runnerDir: config.runnerDir! };
}

export function parseManifest(raw: unknown): CarryEntry[] {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 32) throw new GuestError("carry manifest must list 1 to 32 entries");
  const names = new Set<string>();
  const guests = new Set<string>();
  return raw.map((value: unknown) => {
    const entry = value as Partial<CarryEntry> | null;
    if (!entry || typeof entry !== "object" || typeof entry.name !== "string" || typeof entry.guest !== "string" || typeof entry.sddl !== "string" || typeof entry.writeBack !== "boolean") {
      throw new GuestError("carry entries need name, guest, sddl and writeBack");
    }
    safeName("carry file name", entry.name);
    if (/\.previous$|\.tmp$/u.test(entry.name) || entry.name === "manifest.json") throw new GuestError(`carry file name is reserved: ${entry.name}`);
    if (!PROFILE_PATH.test(entry.guest) || entry.guest.split("\\").includes("..")) throw new GuestError(`carry guest path must be a file under C:\\Users: ${entry.guest}`);
    // An unprotected DACL re-inherits from the staging folder, so the guest copy would hold entries the manifest does not list.
    if (!/^O:S-1-[\d-]+G:(?:S-1-[\d-]+|[A-Z]{2})D:P/u.test(entry.sddl)) throw new GuestError(`carry entry ${entry.name} needs an SDDL with an owner SID, a group and a protected DACL (D:P)`);
    // Inherited ACEs (ID) are dropped when the access list is applied, which left the guest copy unreadable on the real guest.
    if (/\([A-Z]+;[A-Z]*ID[A-Z]*;/u.test(entry.sddl)) throw new GuestError(`carry entry ${entry.name} lists inherited ACEs (ID); list explicit ACEs instead`);
    if (names.has(entry.name) || guests.has(entry.guest.toLowerCase())) throw new GuestError(`carry entry repeated: ${entry.name}`);
    names.add(entry.name);
    guests.add(entry.guest.toLowerCase());
    return entry as CarryEntry;
  });
}

export type CarryStore = {
  list(): CarryEntry[];
  read(name: string): Buffer | undefined;
  /** Replaces the stored copy atomically and keeps the one it replaced as <name>.previous. */
  replace(name: string, content: Buffer): void;
};

const CARRY_WRITE = String.raw`param($data,$path,$sddl)
$ErrorActionPreference='Stop'
$folder=Split-Path -Parent $path; $leaf=Split-Path -Leaf $path
if(-not (Test-Path -LiteralPath $folder -PathType Container)){ return 'NOPARENT' }
if((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){ return 'LINK' }
$stage=Join-Path $env:TEMP ('cairn-carry-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
 & icacls.exe $stage /inheritance:r /grant:r ('*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' | Out-Null
 if($LASTEXITCODE -ne 0){ throw 'stage ACL failed' }
 $file=Join-Path $stage $leaf; [IO.File]::WriteAllBytes($file,[Convert]::FromBase64String($data))
 $wanted=New-Object Security.AccessControl.FileSecurity; $wanted.SetSecurityDescriptorSddlForm($sddl)
 & icacls.exe $file /setowner ('*' + $wanted.GetOwner([Security.Principal.SecurityIdentifier]).Value) | Out-Null
 if($LASTEXITCODE -ne 0){ throw 'owner change failed' }
 $access=New-Object Security.AccessControl.FileSecurity; $access.SetSecurityDescriptorSddlForm($sddl,'Access')
 [IO.File]::SetAccessControl($file,$access)
 $snapshot=Join-Path $stage 'folder-security'
 & robocopy.exe $folder $snapshot /B /COPY:DATSO /XF * /XD * /R:0 /W:0 /NJH /NJS /NFL /NDL /NP | Out-Null
 if($LASTEXITCODE -ge 8){ throw "robocopy folder snapshot exited $LASTEXITCODE" }
 & robocopy.exe $stage $folder $leaf /B /COPY:DATSO /IS /IT /R:0 /W:0 /NJH /NJS /NFL /NDL /NP | Out-Null
 $copied=$LASTEXITCODE
 & robocopy.exe $snapshot $folder /B /COPY:DATSO /XF * /XD * /R:0 /W:0 /NJH /NJS /NFL /NDL /NP | Out-Null
 if($LASTEXITCODE -ge 8){ throw "robocopy folder security restore exited $LASTEXITCODE" }
 if($copied -ne 1){ throw "robocopy exited $copied, not 1 (one file copied)" }
 $back=Join-Path $stage 'delivered'; New-Item -ItemType Directory -Path $back | Out-Null
 & robocopy.exe $folder $back $leaf /B /XJF /COPY:DAT /R:0 /W:0 /NJH /NJS /NFL /NDL /NP | Out-Null
 if($LASTEXITCODE -ne 1){ throw "robocopy read-back exited $LASTEXITCODE, not 1" }
 (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $back $leaf)).Hash.ToLower()
} finally {
 $ErrorActionPreference='Continue'
 & cmd.exe /c rd /s /q $stage 2>&1 | Out-Null
 if(Test-Path -LiteralPath $stage){ & takeown.exe /f $stage /r /d y 2>&1 | Out-Null; & icacls.exe $stage /reset /t /q 2>&1 | Out-Null; & cmd.exe /c rd /s /q $stage 2>&1 | Out-Null }
 if(Test-Path -LiteralPath $stage){ throw "staged copy not removed: $stage" }
}`;
const CARRY_READ = String.raw`param($path)
$ErrorActionPreference='Stop'
$folder=Split-Path -Parent $path
if(-not (Test-Path -LiteralPath $folder -PathType Container)){ return 'MISSING' }
if((Get-Item -LiteralPath $folder -Force).Attributes -band [IO.FileAttributes]::ReparsePoint){ return 'LINK' }
$stage=Join-Path $env:TEMP ('cairn-carry-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $stage | Out-Null
try {
 & icacls.exe $stage /inheritance:r /grant:r ('*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value + ':(OI)(CI)F') '*S-1-5-18:(OI)(CI)F' | Out-Null
 if($LASTEXITCODE -ne 0){ throw 'stage ACL failed' }
 & robocopy.exe $folder $stage (Split-Path -Leaf $path) /B /XJF /COPY:DAT /R:0 /W:0 /NJH /NJS /NFL /NDL /NP | Out-Null
 if($LASTEXITCODE -eq 0){ return 'MISSING' }
 if($LASTEXITCODE -ne 1){ throw "robocopy exited $LASTEXITCODE, not 1 (one file copied)" }
 'DATA:' + [Convert]::ToBase64String([IO.File]::ReadAllBytes((Join-Path $stage (Split-Path -Leaf $path))))
} finally { Remove-Item -Recurse -Force -LiteralPath $stage }`;

async function carryGate(ops: WindowsOps, config: GuestConfig, checkpoint: string, guard: string, say: Say): Promise<boolean> {
  if (!(await ops.storeCheck(config.store)).ok) throw new GuestError("carry store check did not pass");
  return runningOnRunDisk(ops, config.vm, checkpoint, guard, say);
}

export async function windowsCarryIn(ops: WindowsOps, config: GuestConfig, store: CarryStore, say: Say, checkpoint = "base"): Promise<boolean> {
  if (!(await carryGate(ops, config, checkpoint, "install-guests windows carry-in gate", say))) return false;
  let passed = true;
  for (const entry of store.list()) {
    const content = store.read(entry.name);
    if (content === undefined || content.length === 0) { say(`STOP: carry store has no ${entry.name}`); passed = false; continue; }
    if (content.length > CARRY_MAX_BYTES) { say(`STOP: ${entry.name} is over ${CARRY_MAX_BYTES} bytes`); passed = false; continue; }
    const { value } = await ops.guestWithInput(config.vm, config.secrets, CARRY_WRITE, content.toString("base64"), entry.guest, entry.sddl);
    const problem = value === "NOPARENT" ? "its folder is missing in the guest" : value === "LINK" ? "the guest path is a link" : value !== sha256(content) ? "it did not arrive intact" : "";
    if (problem) { say(`STOP: ${entry.name} not carried in: ${problem}`); passed = false; }
    else say(`CARRY_IN ${entry.name} -> ${entry.guest} (${content.length} bytes)`);
  }
  return passed;
}

/** The file the guest sent, or the reason it was not taken. */
function windowsCarriedOut(name: string, value: string, stored: boolean): Buffer | string {
  if (value === "MISSING") return `${name} missing in the guest; ${stored ? "stored copy kept" : "nothing stored"}`;
  if (value === "LINK" || !value.startsWith("DATA:")) return `${name} not read: ${value === "LINK" ? "the guest path is a link" : "unreadable"}`;
  const content = Buffer.from(value.slice("DATA:".length), "base64");
  if (content.length === 0 || content.length > CARRY_MAX_BYTES) return `${name} in the guest is empty or over ${CARRY_MAX_BYTES} bytes; stored copy kept`;
  if (name.endsWith(".json")) {
    try { JSON.parse(content.toString("utf8")); } catch { return `${name} in the guest is not valid JSON; stored copy kept`; }
  }
  return content;
}

/** Copies back what changed: every writeBack entry, and any entry the store does not hold yet (the first capture). */
export async function windowsCarryOut(ops: WindowsOps, config: GuestConfig, store: CarryStore, say: Say, checkpoint = "base"): Promise<boolean> {
  if (!(await carryGate(ops, config, checkpoint, "install-guests windows carry-out gate", say))) return false;
  let passed = true;
  for (const entry of store.list()) {
    const held = store.read(entry.name);
    if (held !== undefined && !entry.writeBack) continue;
    const { value } = await ops.guest(config.vm, config.secrets, CARRY_READ, entry.guest);
    const content = windowsCarriedOut(entry.name, value, held !== undefined);
    if (typeof content === "string") { say(`STOP: ${content}`); passed = false; continue; }
    if (held !== undefined && held.equals(content)) { say(`CARRY_OUT ${entry.name} unchanged`); continue; }
    store.replace(entry.name, content);
    say(`CARRY_OUT ${entry.name} ${held === undefined ? "stored" : "updated; previous copy kept"} (${content.length} bytes)`);
  }
  return passed;
}

const RUNNER_STATE = String.raw`param($folder)
$boot=(Get-CimInstance Win32_OperatingSystem).LastBootUpTime
$listeners=@(Get-Process -Name Runner.Listener -ErrorAction SilentlyContinue | Where-Object { $_.SessionId -gt 0 }).Count
$log=Get-ChildItem -LiteralPath (Join-Path $folder '_diag') -Filter 'Runner_*.log' -ErrorAction SilentlyContinue | Where-Object { $_.CreationTime -gt $boot } | Sort-Object CreationTime | Select-Object -Last 1
$listening=if($log){ [bool](Select-String -LiteralPath $log.FullName -SimpleMatch 'Listening for Jobs' -Quiet) }else{ $false }
[string]$listeners + ' ' + [string]$listening`;
export const RUNNER_READY_ATTEMPTS = 60;

/** Waits until the guest's runner, started after this boot in a desktop session, logs that it is listening for jobs. */
export async function windowsRunnerReady(ops: WindowsOps, config: GuestConfig, say: Say, checkpoint = "base"): Promise<boolean> {
  if (!(await runningOnRunDisk(ops, config.vm, checkpoint, "install-guests windows runner-ready gate", say))) return false;
  let last = "";
  for (let attempt = 0; attempt < RUNNER_READY_ATTEMPTS; attempt++) {
    last = (await ops.guest(config.vm, config.secrets, RUNNER_STATE, config.runnerDir)).value.trim();
    const [listeners, listening] = last.split(" ");
    if (!/^\d+$/u.test(listeners ?? "") || (listening !== "True" && listening !== "False")) throw new GuestError(`runner state unreadable: ${JSON.stringify(last)}`);
    if (Number(listeners) > 0 && listening === "True") { say(`RUNNER_READY ${config.vm} after ${attempt * 10}s`); return true; }
    await ops.wait(10_000);
  }
  say(`STOP: the guest runner was not listening for jobs after ${RUNNER_READY_ATTEMPTS * 10}s (listeners and listening: ${last})`);
  return false;
}

/** The nightly's whole reset: restore the checkpoint, boot, carry the stored files in, then wait for the guest runner. */
export async function windowsPrepare(ops: WindowsOps, config: GuestConfig, checkpoint: string, store: CarryStore, say: Say): Promise<boolean> {
  if (!(await ops.storeCheck(config.store)).ok) throw new GuestError("carry store check did not pass");
  store.list();
  return (await windowsReset(ops, config.vm, checkpoint, config.secrets, say)) && (await windowsStart(ops, config.vm, checkpoint, config.secrets, say))
    && (await windowsCarryIn(ops, config, store, say, checkpoint)) && (await windowsRunnerReady(ops, config, say, checkpoint));
}

function localRun(environment: NodeJS.ProcessEnv): Run {
  return (program, args, input) => new Promise((resolveResult) => {
    const child = execFile(program, [...args], { env: environment, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 1_800_000, windowsHide: true }, (error, stdout, stderr) => {
      resolveResult({ code: error ? (typeof error.code === "number" ? error.code : 1) : 0, stdout, stderr });
    });
    child.stdin?.end(input);
  });
}

function realMacHost(): MacHost {
  const root = process.env.CAIRN_TART_ROOT;
  if (!root) throw new GuestError("Set CAIRN_TART_ROOT to the Tart root that holds distribution/ and tart-home/");
  const maxBundles = process.env.CAIRN_TART_MAX_BUNDLES === undefined ? MAC_MAX_BUNDLES : Number(process.env.CAIRN_TART_MAX_BUNDLES);
  if (!Number.isSafeInteger(maxBundles) || maxBundles < MAC_MAX_BUNDLES) throw new GuestError("CAIRN_TART_MAX_BUNDLES must be an integer of at least four");
  const readyImage = process.env.CAIRN_TART_READY_IMAGE;
  const workDirectory = process.env.CAIRN_MAC_GUEST_WORKDIR ?? "/Users/Shared/cairn-task";
  if (!isAbsolute(workDirectory) || workDirectory !== resolve(workDirectory)) throw new GuestError("CAIRN_MAC_GUEST_WORKDIR must be an absolute normalized guest path");
  const environment = { ...process.env, TART_HOME: join(root, "tart-home"), TMPDIR: join(root, "runtime-tmp"), TART_NO_AUTO_PRUNE: "1" };
  const tart = join(root, "distribution", "tart.app", "Contents", "MacOS", "tart");
  return {
    run: localRun(environment), tart, root, owner: userInfo().username, maxBundles, readyImage, workDirectory,
    launch: (args, logPath) => new Promise((resolveLaunch, reject) => {
      mkdirSync(join(root, "runs"), { recursive: true });
      const log = openSync(logPath, "a", 0o600);
      const child = spawn(tart, [...args], { env: environment, detached: true, stdio: ["ignore", log, log], windowsHide: true });
      child.once("error", (error) => { reject(new GuestError(`tart run did not start: ${error.message}`)); });
      child.once("spawn", () => {
        child.unref();
        if (child.pid === undefined) reject(new GuestError("tart run started without a process ID"));
        else resolveLaunch(child.pid);
      });
    }),
    kill: (pid) => {
      try { process.kill(pid, "SIGTERM"); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    },
    listBundles: () => readdirSync(join(root, "tart-home", "vms")),
    readConfig: (bundle) => readFileSync(join(root, "tart-home", "vms", bundle, "config.json"), "utf8"),
    wait: (milliseconds) => new Promise((resolveWait) => { setTimeout(resolveWait, milliseconds); }),
    now: () => new Date(),
    say: (line) => { console.log(line); },
  };
}

const USAGE = `Usage:
  install-guests.mts mac gate | boot <name>-run | stop <name>-run | reset <name>-base <name>-run | proof <name>-base <name>-run | task-in <name>-run <file> | report-out <name>-run <path>
  install-guests.mts mac carry-in <config> | carry-out <config> | desktop-signins <config>
  install-guests.mts windows gate <vm> | record-base <vm> | reset <vm> <secrets> | start <vm> <secrets> | stop <vm> | proof <vm> <secrets> | task-in <vm> <secrets> <file> | report-out <vm> <secrets> <path>
  install-guests.mts windows prepare <config> | carry-in <config> | carry-out <config> | runner-ready <config>
  Windows verbs take --checkpoint <name> (default base).`;

export function fileStore(directory: string): CarryStore {
  const path = (name: string): string => join(directory, safeName("carry file name", name));
  let entries: CarryEntry[] | undefined;
  return {
    list: () => {
      if (!entries) {
        let raw: unknown;
        try { raw = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")); } catch { throw new GuestError("carry manifest unreadable"); }
        entries = parseManifest(raw);
      }
      return entries;
    },
    read: (name) => {
      try { return readFileSync(path(name)); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    },
    replace: (name, content) => {
      const temporary = `${path(name)}.${randomUUID()}.tmp`;
      writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
      try {
        try { copyFileSync(path(name), `${path(name)}.previous`); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        renameSync(temporary, path(name));
      } finally { rmSync(temporary, { force: true }); }
    },
  };
}

type Verb = { arity: number; act(values: string[], say: Say): Promise<boolean> };
const written = async (work: Promise<string | undefined>): Promise<boolean> => {
  const value = await work;
  if (value !== undefined) process.stdout.write(value);
  return value !== undefined;
};
const macVerbs = (host: () => MacHost): Record<string, Verb> => ({
  gate: { arity: 0, act: () => macGate(host(), true) },
  boot: { arity: 1, act: ([guest]) => macBoot(host(), guest!) },
  stop: { arity: 1, act: ([guest]) => { const mac = host(); return isRunGuest(mac, guest!) ? macStop(mac, guest!) : Promise.resolve(false); } },
  reset: { arity: 2, act: ([base, run]) => macReset(host(), base!, run!) },
  proof: { arity: 2, act: ([base, run]) => macProof(host(), base!, run!) },
  "task-in": { arity: 2, act: ([guest, file]) => macTaskIn(host(), guest!, basename(file!), readFileSync(file!)) },
  "report-out": { arity: 2, act: ([guest, path]) => written(macReportOut(host(), guest!, path!)) },
  "carry-in": { arity: 1, act: ([file]) => { const config = macCarryConfig(file!); return macCarry(host(), config, macFileStore(config, false), "in"); } },
  "carry-out": { arity: 1, act: ([file]) => { const config = macCarryConfig(file!); return macCarry(host(), config, macFileStore(config, true), "out"); } },
  "desktop-signins": { arity: 1, act: ([file], say) => macDesktopSignins(macCarryConfig(file!), localRun(process.env), say) },
});
function macCarryConfig(file: string): MacCarryConfig {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8")); } catch { throw new GuestError("Mac carry config unreadable"); }
  return parseMacCarryConfig(raw);
}

type MacLockOptions = {
  root?: string;
  probe?: (pid: number) => void;
  host?: Pick<MacHost, "run" | "owner">;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
};

export const LOCK_OWNER_GRACE_MS = 5_000;
export const LOCK_RETRY_MS = 1_000;
export const LOCK_TIMEOUT_MS = 1_800_000;
const LOCK_ID = /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/u;
const validLockPid = (pid: unknown): pid is number =>
  typeof pid === "number" && Number.isInteger(pid) && pid > 0 && pid <= 2_147_483_647;

function lockOwnerPid(contents: string): number | undefined {
  const [legacyPid, legacyId, extra] = contents.split(":");
  if (extra === undefined && legacyPid && /^\d+$/u.test(legacyPid) && legacyId && LOCK_ID.test(legacyId)) {
    const pid = Number(legacyPid);
    return validLockPid(pid) ? pid : undefined;
  }
  let owner: unknown;
  try { owner = JSON.parse(contents); } catch { return undefined; }
  if (owner && typeof owner === "object" && "pid" in owner && validLockPid(owner.pid)
    && "id" in owner && typeof owner.id === "string" && LOCK_ID.test(owner.id)
    && "startedAt" in owner && typeof owner.startedAt === "string" && Number.isFinite(Date.parse(owner.startedAt))) return owner.pid;
  return undefined;
}

const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null | undefined)?.code;

function lockSnapshot(lock: string): { stat: BigIntStats; contents: string } | undefined {
  try {
    const entry = lstatSync(lock, { bigint: true });
    if (!entry.isFile()) throw new GuestError(`Guest operation lock is not a regular file at ${lock}`);
    const descriptor = openSync(lock, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const stat = fstatSync(descriptor, { bigint: true });
      if (stat.isFile() && stat.dev === entry.dev && stat.ino === entry.ino) {
        return { stat, contents: readFileSync(descriptor, "utf8") };
      }
    } finally {
      closeSync(descriptor);
    }
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return undefined;
    if (code === "EACCES" || code === "EPERM") throw new GuestError(`Cannot inspect guest operation lock at ${lock}: ${code}`, { cause: error });
    if (code === "ELOOP") throw new GuestError(`Guest operation lock is not a regular file at ${lock}`, { cause: error });
    throw error;
  }
  return undefined;
}

function removeOwnedLock(lock: string, stat: BigIntStats, contents: string): void {
  const current = lockSnapshot(lock);
  if (current?.stat.dev === stat.dev && current.stat.ino === stat.ino && current.contents === contents) rmSync(lock, { force: true });
}

function lockPidIsDead(pid: number, probe: (pid: number) => void): boolean {
  try { probe(pid); return false; } catch (error) {
    if (errorCode(error) === "ESRCH") return true;
    if (errorCode(error) === "EPERM") return false;
    throw error;
  }
}

function reclaimMacLock(lock: string, stat: BigIntStats, contents: string, probe: (pid: number) => void): boolean {
  const directory = dirname(lock);
  const prefix = `${basename(lock)}.reclaim-`;
  const marker = `${prefix}${process.pid}-${randomUUID()}`;
  const claim = join(directory, marker);
  // Publish before scanning so a later contender sees us until the check and unlink finish.
  writeFileSync(claim, "", { flag: "wx", mode: 0o600 });
  try {
    const abandoned: string[] = [];
    for (const entry of readdirSync(directory)) {
      if (entry === marker || !entry.startsWith(prefix)) continue;
      const match = /^(\d+)-(.+)$/u.exec(entry.slice(prefix.length));
      if (!match || !LOCK_ID.test(match[2]!)) continue;
      const contender = Number(match[1]);
      if (!validLockPid(contender)) continue;
      if (!lockPidIsDead(contender, probe)) return false;
      abandoned.push(join(directory, entry));
    }
    for (const orphan of abandoned) rmSync(orphan, { force: true });
    removeOwnedLock(lock, stat, contents);
    return true;
  } finally {
    rmSync(claim, { force: true });
  }
}

/** True when no guest operation of this user runs. Detached Tart runs outlive their installer by design. */
async function noGuestOperation({ run, owner }: Pick<MacHost, "run" | "owner">): Promise<boolean> {
  const processes = await tartProcesses(run).catch((error: unknown) => {
    if (!(error instanceof GuestError)) throw error;
  });
  return processes !== undefined && !processes.some(({ owner: tartOwner, command }) => tartOwner === owner && command !== "run");
}

function lockOwnerIsDead(lock: string, { stat, contents }: NonNullable<ReturnType<typeof lockSnapshot>>, now: () => number, probe: (pid: number) => void): boolean {
  const pid = lockOwnerPid(contents);
  if (pid !== undefined) return lockPidIsDead(pid, probe);
  if (now() - Number(stat.mtimeMs) < LOCK_OWNER_GRACE_MS) return false;
  throw new GuestError(`Guest operation lock owner is unreadable at ${lock}. Check the file before retrying.`);
}

/** Serialize count-and-start across nightly jobs. Leave unreadable owners in place for an operator to check. */
export async function macLocked(work: () => Promise<boolean>, {
  root = process.env.CAIRN_TART_ROOT,
  probe = (pid) => { process.kill(pid, 0); },
  host,
  now = Date.now,
  wait = (milliseconds) => new Promise(resolveWait => { setTimeout(resolveWait, milliseconds); }),
}: MacLockOptions = {}): Promise<boolean> {
  if (!root) throw new GuestError("Set CAIRN_TART_ROOT");
  const lock = join(root, "install-guests.lock");
  let descriptor: number | undefined;
  const deadline = now() + LOCK_TIMEOUT_MS;
  while (descriptor === undefined) {
    try { descriptor = openSync(lock, "wx", 0o600); }
    catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      if (now() >= deadline) throw new GuestError(`Guest operation locked at ${lock}. Check its recorded owner.`);
      const snapshot = lockSnapshot(lock);
      if (!snapshot) continue;
      const { stat, contents } = snapshot;
      if (lockOwnerIsDead(lock, snapshot, now, probe) && await noGuestOperation(host ?? { run: localRun(process.env), owner: userInfo().username })
        && now() < deadline && reclaimMacLock(lock, stat, contents, probe)) continue;
      await wait(LOCK_RETRY_MS);
    }
  }
  try {
    const stat = fstatSync(descriptor, { bigint: true });
    const owner = JSON.stringify({ pid: process.pid, startedAt: new Date(now()).toISOString(), id: randomUUID() });
    try { writeFileSync(descriptor, owner); return await work(); }
    finally { removeOwnedLock(lock, stat, owner); }
  } finally {
    closeSync(descriptor);
  }
}
const readConfig = (path: string): GuestConfig => {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(path, "utf8")); } catch { throw new GuestError(`guest config unreadable at ${path}`); }
  return parseGuestConfig(raw);
};
const windowsVerbs = (ops: () => WindowsOps, checkpoint: string): Record<string, Verb> => ({
  gate: { arity: 1, act: async ([vm], say) => { const passed = await windowsGated(ops(), vm!, checkpoint, true, say); if (passed) say(`GATE ${vm!} clear`); return passed; } },
  "record-base": { arity: 1, act: ([vm], say) => windowsRecordBase(ops(), vm!, checkpoint, say) },
  reset: { arity: 2, act: ([vm, secrets], say) => windowsReset(ops(), vm!, checkpoint, secrets!, say) },
  start: { arity: 2, act: ([vm, secrets], say) => windowsStart(ops(), vm!, checkpoint, secrets!, say) },
  stop: { arity: 1, act: ([vm], say) => windowsStop(ops(), vm!, say) },
  proof: { arity: 2, act: ([vm, secrets], say) => windowsProof(ops(), vm!, checkpoint, secrets!, say) },
  "task-in": { arity: 3, act: ([vm, secrets, file], say) => windowsTaskIn(ops(), vm!, secrets!, basename(file!), readFileSync(file!), say, checkpoint) },
  "report-out": { arity: 3, act: ([vm, secrets, path], say) => written(windowsReportOut(ops(), vm!, secrets!, path!, say)) },
  prepare: { arity: 1, act: ([path], say) => { const config = readConfig(path!); return windowsPrepare(ops(), config, checkpoint, fileStore(config.store), say); } },
  "carry-in": { arity: 1, act: ([path], say) => { const config = readConfig(path!); return windowsCarryIn(ops(), config, fileStore(config.store), say, checkpoint); } },
  "carry-out": { arity: 1, act: ([path], say) => { const config = readConfig(path!); return windowsCarryOut(ops(), config, fileStore(config.store), say, checkpoint); } },
  "runner-ready": { arity: 1, act: ([path], say) => windowsRunnerReady(ops(), readConfig(path!), say, checkpoint) },
});

/** Splits off --checkpoint <name>; a repeated or empty one is a usage error. */
export function checkpointOption(values: readonly string[]): { checkpoint: string; rest: string[] } | undefined {
  const at = values.indexOf("--checkpoint");
  if (at === -1) return { checkpoint: "base", rest: [...values] };
  const name = values[at + 1];
  if (name === undefined || name.startsWith("--") || values.indexOf("--checkpoint", at + 1) !== -1) return undefined;
  return { checkpoint: name, rest: [...values.slice(0, at), ...values.slice(at + 2)] };
}

/** Exit 0 pass, 1 refused, 2 usage, 3 could not decide. */
export async function main(argv: readonly string[], say: Say = (line) => { console.log(line); }, makeOps: () => WindowsOps = () => windowsOps(localRun(process.env))): Promise<number> {
  const [platform = "", verb = "", ...given] = argv;
  const option = platform === "windows" ? checkpointOption(given) : { checkpoint: "base", rest: given };
  if (!option) { console.error(USAGE); return 2; }
  try {
    const table = platform === "mac" ? macVerbs(realMacHost) : platform === "windows" ? windowsVerbs(makeOps, safeName("checkpoint", option.checkpoint)) : {};
    const chosen = Object.hasOwn(table, verb) ? table[verb] : undefined;
    if (!chosen || option.rest.length !== chosen.arity) { console.error(USAGE); return 2; }
    const act = () => chosen.act(option.rest, say);
    return (await (platform === "mac" && ["gate", "boot", "reset", "proof"].includes(verb) ? macLocked(act) : act())) ? 0 : 1;
  } catch (error) { console.error(`STOP: ${error instanceof Error ? error.message : String(error)}`); return 3; }
}

async function emit(verb: string, exitCode: number, began: bigint): Promise<void> {
  const module = process.env.CAIRN_EMIT_MODULE;
  if (!module) return;
  let emitEvent: (event: Record<string, unknown>) => Promise<unknown>;
  try { ({ emitEvent } = await import(pathToFileURL(module).href) as { emitEvent: typeof emitEvent }); }
  catch { process.stderr.write(`Telemetry off: no emitter at ${module}\n`); return; }
  const durationMs = Number((process.hrtime.bigint() - began) / 1_000_000n);
  try {
    await emitEvent({ eventName: "cairn.component_run", componentKind: "helper", componentName: "install-guests.mts", helperName: verb, durationMs, exitCode });
    for (const { guard, outcome } of gateOutcomes) {
      await emitEvent({ eventName: "cairn.guard_outcome", componentName: "install-guests.mts", guardName: guard, outcome,
        baseRef: "none", baseSha: "none", transport: "direct", controlResult: "none", durationMs, exitCode });
    }
  } catch (error) { process.stderr.write(`Telemetry failed: ${error instanceof Error ? error.message : String(error)}\n`); }
}

// Inside another driver's bundle this module shares that bundle's file, so the name decides too.
if (process.argv[1] && /^install-guests\.m[jt]s$/u.test(basename(process.argv[1])) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const began = process.hrtime.bigint();
  const argv = process.argv.slice(2);
  let code = 3;
  try { code = await main(argv); } catch (error) { console.error(`STOP: ${error instanceof Error ? error.message : String(error)}`); }
  await emit(argv.slice(0, 2).join(" ") || "usage", code, began);
  process.exitCode = code;
}
