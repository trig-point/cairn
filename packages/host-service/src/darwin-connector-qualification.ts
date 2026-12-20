import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { DEFAULT_INSTALL_SIDECAR_PORT, DEFAULT_INSTALL_UPLINK_PORT, DEFAULT_MODEL_RELAY_PORT, HOST_INSTALL_SERVICE_PREFIX, LEGACY_SNAPSHOT_PRODUCER_LABEL, SNAPSHOT_PRODUCER_LABEL } from "@cairn/contract/install-config";
import { processExited, type ToolRun, type ToolRunner } from "./launchd.ts";
import type { ServiceManager } from "./service.ts";
import { PLANE_SERVICES } from "./plane-services.ts";
import { CONNECTOR_ENVIRONMENT_KEYS, parseLaunchdReading, selectLaunchdLine, type LaunchdReading } from "./darwin-launchd-reading.ts";
import { darwinProcessProbeArguments, parseDarwinProcessProbe } from "./darwin-process-evidence.ts";
import { DARWIN_SOCKET_PEER_PROBE } from "./darwin-socket-peer.ts";
import { serviceProgramArguments } from "./service-log.ts";

type ExpectedJob = Readonly<{ label: string; programArguments: readonly [string, ...string[]] }>;
type StandalonePublisher = Readonly<{ home: string; path: string; verify(): Promise<boolean> }>;

export type DarwinConnectorQualificationRequest = Readonly<{
  connector: ExpectedJob;
  configPath: string;
  herdr: ExpectedJob;
  sockets: readonly [string, string];
  managedLabels: readonly [string, string];
  hostPaths: readonly string[];
  hostPorts?: readonly number[];
  standalonePublisher?: StandalonePublisher | undefined;
}>;

export type DarwinConnectorInspectionOptions = Readonly<{
  platform?: NodeJS.Platform;
  userId?: number;
  agentsDirectory?: string;
  systemAgentsDirectory?: string;
  systemDaemonsDirectory?: string;
  runTool?: EvidenceTool;
}>;

import { resolveDarwinExecutable } from "./darwin-executable.ts";

type EvidenceTool = (executable: string, args: readonly string[], input?: Buffer, selected?: ReadonlySet<string>) => Promise<ToolRun>;

type JobIdentity = Readonly<{
  label: string;
  plistPath: string;
  plistDigest: string;
  program: string;
  pid: number;
  birth: string;
  startedAt: string;
}>;

type SocketIdentity = Readonly<{ path: string; device: string; inode: string }>;

function sameSocket(first: SocketIdentity, second: SocketIdentity): boolean {
  return first.device === second.device && first.inode === second.inode;
}

export type DarwinConnectorQualification =
  | Readonly<{ status: "qualified"; uid: number; domain: string; configPath: string;
    connector: JobIdentity; herdr: JobIdentity; sockets: readonly SocketIdentity[] }>
  | Readonly<{ status: "refused"; reason: "unsupported-platform" | "job-unreadable" | "job-changed" | "host-present" | "inventory-unreadable" | "socket-unqualified"; subject: string; jobLabel?: string }>;

const LAUNCHCTL = "/bin/launchctl";
const PS = "/bin/ps";
const LSOF = "/usr/sbin/lsof";
const PLUTIL = "/usr/bin/plutil";
const RUBY = "/usr/bin/ruby";
const SYSCTL = "/usr/sbin/sysctl";
const LABEL = /^[A-Za-z0-9_.-]+$/u;
const CONNECTOR_ENTRY = "/packages/connector/dist/bin.js";
const CONFIG_ENVIRONMENT = ["HOME", "XDG_CONFIG_HOME", "XDG_STATE_HOME"] as const;
const INHERITED_ENVIRONMENT_KEYS = new Set(["PATH", "SSH_AUTH_SOCK", "TMPDIR"]);
const JOB_KEYS = new Set(["Label", "ProgramArguments", "WorkingDirectory", "EnvironmentVariables",
  "RunAtLoad", "KeepAlive", "ThrottleInterval", "StandardOutPath", "StandardErrorPath", "ProcessType", "LimitLoadToSessionType"]);
const USER_SESSION_TYPES = new Set(["Aqua", "Background", "LoginWindow"]);
const HERDR_WRAPPER_SHELLS = new Map([["/bin/sh", "-c"], ["/bin/zsh", "-fc"]]);
const HOST_LABELS = new Set([...PLANE_SERVICES.map(name => HOST_INSTALL_SERVICE_PREFIX + name),
  SNAPSHOT_PRODUCER_LABEL]);
const SYSTEM_ROOT = "/System/Library/";
const MAX_DEFINITION_BYTES = 1024 * 1024;
const INVENTORY_CONCURRENCY = 16;
const READ_TIMEOUT_MILLISECONDS = 8_000;
const DEFAULT_HOST_PORTS = [DEFAULT_INSTALL_SIDECAR_PORT, DEFAULT_INSTALL_UPLINK_PORT, DEFAULT_MODEL_RELAY_PORT];

type Refusal = Extract<DarwinConnectorQualification, { status: "refused" }>;
type Context = Readonly<{ run: EvidenceTool; uid: number; domain: string; directories: readonly [string, string, string] }>;
type JobReading = Readonly<{
  identity: JobIdentity;
  plistFile: string;
  argv: readonly string[];
  environment: Readonly<Record<string, string>>;
}>;
const JOB_FIELDS = new Set(["path", "state", "type", "pid", "program", "arguments", "working directory",
  "environment", "inherited environment", "default environment"]);
const INVENTORY_FIELDS = new Set(["pid", "path", "program", "arguments", "working directory", "type", "managed_by",
  "parent bundle identifier", "program identifier", "BTM uuid"]);
const CONFIG_FIELDS = new Set(["pid", "environment", "inherited environment", "default environment"]);
const WRAPPER_FIELDS = new Set(["pid", "program", "arguments"]);
const DOMAIN_FIELDS = new Set(["service count", "services"]);

class Unqualified extends Error {
  readonly reason: Refusal["reason"];
  readonly subject: string;
  readonly jobLabel: string | undefined;

  constructor(reason: Refusal["reason"], subject: string, jobLabel?: string) {
    super(subject);
    this.reason = reason;
    this.subject = subject;
    this.jobLabel = jobLabel;
  }
}

function requireEvidence(condition: unknown, reason: Refusal["reason"], subject: string): asserts condition {
  if (!condition) throw new Unqualified(reason, subject);
}

async function read<TValue>(task: () => TValue | Promise<TValue>, reason: Refusal["reason"], subject: string): Promise<TValue> {
  try { return await task(); }
  catch (error) {
    if (error instanceof Unqualified) throw error;
    throw new Unqualified(reason, subject);
  }
}

/** Read one supported legacy connector and its external Herdr in the current user's GUI domain. */
export async function qualifyDarwinConnector(
  request: DarwinConnectorQualificationRequest,
  options: DarwinConnectorInspectionOptions = {},
): Promise<DarwinConnectorQualification> {
  const uid = options.userId ?? process.getuid?.();
  if ((options.platform ?? process.platform) !== "darwin" || !Number.isSafeInteger(uid) || uid === undefined || uid <= 0) {
    return { status: "refused", reason: "unsupported-platform", subject: "macOS" };
  }
  const context: Context = {
    run: options.runTool ?? runTool,
    uid,
    domain: `gui/${uid}`,
    directories: [options.agentsDirectory ?? join(homedir(), "Library", "LaunchAgents"),
      options.systemAgentsDirectory ?? "/Library/LaunchAgents", options.systemDaemonsDirectory ?? "/Library/LaunchDaemons"],
  };
  try {
    const { connector, herdr, sockets, configPath } = request;
    requireEvidence(new Set([connector.label, herdr.label, ...request.managedLabels]).size === 4
      && request.managedLabels.every(label => LABEL.test(label)) && sockets[0] !== sockets[1], "job-unreadable", connector.label);
    requireEvidence(connector.programArguments.length === 2 && connector.programArguments[1]?.endsWith(CONNECTOR_ENTRY), "job-unreadable", connector.label);
    const connectorJob = await readJob(context, connector);
    const home = connectorJob.environment.HOME;
    requireEvidence(home !== undefined, "job-unreadable", connector.label);
    const herdrJob = await readJob(context, herdr, home);
    const resolvedConfig = await read(() => resolveConfigFilePath(connectorJob.environment), "job-unreadable", connector.label);
    requireEvidence(resolvedConfig === configPath && connectorJob.identity.pid !== herdrJob.identity.pid, "job-unreadable", connector.label);
    const firstSockets = await Promise.all(sockets.map(path => socketIdentity(context, path, herdrJob.identity.pid)));
    requireEvidence(!sameSocket(firstSockets[0]!, firstSockets[1]!),
      "socket-unqualified", sockets[1]);
    await excludeHost(context, request, connectorJob, herdrJob);
    const currentSockets = await Promise.all(sockets.map(path => socketIdentity(context, path, herdrJob.identity.pid)));
    const currentConnector = await readJob(context, connector);
    const currentHerdr = await readJob(context, herdr, home);
    for (const [before, after] of [[connectorJob, currentConnector], [herdrJob, currentHerdr]] as const) {
      requireEvidence(before.identity.pid === after.identity.pid && before.identity.birth === after.identity.birth
        && before.identity.program === after.identity.program && before.plistFile === after.plistFile
        && before.identity.plistDigest === after.identity.plistDigest && before.environment.PATH === after.environment.PATH, "job-changed", before.identity.label);
    }
    for (const [index, socket] of firstSockets.entries()) {
      const current = currentSockets[index]!;
      requireEvidence(sameSocket(socket, current), "socket-unqualified", socket.path);
    }
    return { status: "qualified", uid, domain: context.domain, configPath, connector: connectorJob.identity, herdr: herdrJob.identity, sockets: firstSockets };
  } catch (error) {
    if (error instanceof Unqualified) return { status: "refused", reason: error.reason, subject: error.subject,
      ...(error.jobLabel === undefined ? {} : { jobLabel: error.jobLabel }) };
    throw error;
  }
}

/** The arguments a named user agent's plist declares; undefined when it cannot be read safely. Qualification still checks them against launchd. */
export async function readDarwinJobArguments(label: string, options: Pick<DarwinConnectorInspectionOptions, "agentsDirectory" | "runTool" | "userId"> = {}): Promise<ExpectedJob["programArguments"] | undefined> {
  const uid = options.userId ?? process.getuid?.();
  if (!LABEL.test(label) || uid === undefined) return undefined;
  try {
    const { bytes } = await readDefinition(join(await realpath(options.agentsDirectory ?? join(homedir(), "Library", "LaunchAgents")), label + ".plist"), uid);
    return await readJobArguments(bytes, options.runTool ?? runTool);
  } catch { return undefined; }
}

async function readJobArguments(bytes: Buffer, run: EvidenceTool): Promise<ExpectedJob["programArguments"] | undefined> {
  const result = await run(PLUTIL, ["-extract", "ProgramArguments", "json", "-expect", "array", "-o", "-", "--", "-"], bytes);
  const value: unknown = result.exitCode === 0 && result.stderr === "" ? JSON.parse(result.stdout) : undefined;
  return Array.isArray(value) && value.length > 0 && value.every(arg => typeof arg === "string") ? value as [string, ...string[]] : undefined;
}

function herdrWrapperArguments(args: readonly string[]): [string, string] | undefined {
  if (args.length !== 3) return undefined;
  const [shell, option, script] = args as readonly [string, string, string];
  const execShell = option === HERDR_WRAPPER_SHELLS.get(shell);
  if (!execShell && !(shell === "/bin/zsh" && option === "-lc")) return undefined;
  const exec = execShell ? /^exec (\/[A-Za-z0-9_./-]+\/herdr) server$/u.exec(script) : null;
  const restart = /^(\/[A-Za-z0-9_./-]+\/herdr) server stop 2>\/dev\/null; sleep [0-9]+; exec \1 server$/u.exec(script);
  const herdr = (exec ?? restart)?.[1];
  return herdr === undefined ? undefined : [herdr, "server"];
}

async function readJob(context: Context, expected: ExpectedJob, herdrHome?: string): Promise<JobReading> {
  return read(async () => {
    const { label, programArguments } = expected;
    requireEvidence(LABEL.test(label) && programArguments.every(arg => !/[\r\n\0]/u.test(arg))
      && isAbsolute(programArguments[0]), "job-unreadable", label);
    const target = `${context.domain}/${label}`;
    const result = await context.run(LAUNCHCTL, ["print", target], undefined, JOB_FIELDS);
    requireEvidence(result.exitCode === 0 && result.stderr === "", "job-unreadable", label);
    const fields = launchdFields(result.stdout, target, "job-unreadable", JOB_FIELDS);
    const pidText = one(fields, "pid");
    const pid = Number(pidText);
    requireEvidence(one(fields, "state") === "running" && one(fields, "type") === "LaunchAgent"
      && /^[1-9]\d*$/u.test(pidText ?? "") && Number.isSafeInteger(pid), "job-unreadable", label);

    const plistPath = join(await realpath(context.directories[0]), label + ".plist");
    requireEvidence(one(fields, "path") === plistPath, "job-unreadable", label);
    const { value: definition, digest: plistDigest, identity: plistFile } = await readPlist(context, plistPath, context.uid);
    requireEvidence(definition.Label === label && sameArguments(definition.ProgramArguments, programArguments)
      && sameArguments(block(fields, "arguments", "job-unreadable", label), programArguments)
      && one(fields, "program") === programArguments[0]
      && definition.WorkingDirectory === one(fields, "working directory"), "job-unreadable", label);

    const environment = jobEnvironment(definition, fields, label);
    let argv: readonly [string, ...string[]] = programArguments;
    if (herdrHome !== undefined && HERDR_WRAPPER_SHELLS.has(argv[0])) {
      const wrapper = herdrWrapperArguments(argv);
      requireEvidence(wrapper?.[0] === join(herdrHome, ".local", "bin", "herdr"), "job-unreadable", label);
      argv = wrapper;
    }
    const program = await resolveDarwinExecutable(argv[0]);
    requireEvidence(program !== undefined, "job-unreadable", label);
    for (const arg of argv.slice(1).filter(isAbsolute)) requireEvidence((await stat(arg)).isFile(), "job-unreadable", label);
    const identity = await processIdentity(context, pid, program, argv, label);
    return { identity: { label, plistPath, plistDigest, ...identity }, plistFile, argv, environment };
  }, "job-unreadable", expected.label);
}

function launchdFields(stdout: string, target: string, reason: Refusal["reason"], selected: ReadonlySet<string>): LaunchdReading {
  const fields = parseLaunchdReading(stdout, target, selected);
  requireEvidence(fields !== undefined && [...fields.fields.values()].every(values => values.length === 1), reason, target);
  return fields;
}

function one(fields: LaunchdReading, key: string): string | undefined {
  return fields.fields.get(key)?.[0];
}

function block(fields: LaunchdReading, key: string, reason: Refusal["reason"], subject: string): string[] | undefined {
  if (!fields.fields.has(key)) return undefined;
  const lines = fields.blocks.get(key);
  requireEvidence(one(fields, key) === "{" && lines !== undefined, reason, subject);
  return lines;
}

function sameArguments(value: unknown, expected: readonly string[]): boolean {
  return Array.isArray(value) && value.length === expected.length && expected.every((arg, index) => value[index] === arg);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

async function readDefinition(path: string, owner?: number) {
  const file = owner === undefined ? await realpath(path) : path;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat({ bigint: true });
    const identity = (entry: typeof before) => `${entry.dev}:${entry.ino}:${entry.ctimeNs}:${entry.mtimeNs}:${entry.size}`;
    if (!before.isFile() || before.size === 0n || before.size > BigInt(MAX_DEFINITION_BYTES)
      || owner !== undefined && (before.uid !== BigInt(owner) || (before.mode & 0o022n) !== 0n)) throw Error("unsafe plist");
    const bytes = await handle.readFile();
    if (identity(before) !== identity(await handle.stat({ bigint: true })) || identity(before) !== identity(await lstat(file, { bigint: true }))
      || owner === undefined && await realpath(path) !== file) throw Error("plist changed");
    return { bytes, digest: createHash("sha256").update(bytes).digest("hex"), identity: identity(before) };
  } finally { await handle.close(); }
}

async function readPlist(context: Context, path: string, owner: number) {
  const { bytes, ...identity } = await readDefinition(path, owner);
  const names = await context.run(PLUTIL, ["-extract", "EnvironmentVariables", "raw", "-expect", "dictionary", "-n", "-o", "-", "--", "-"], bytes);
  const missing = names.exitCode === 1 && names.stdout === ""
    && names.stderr.includes("No value at that key path or invalid key path: EnvironmentVariables");
  if (!missing && (names.exitCode !== 0 || names.stderr !== ""
    || names.stdout !== "" && !names.stdout.split("\n").every(key => CONNECTOR_ENVIRONMENT_KEYS.has(key)))) {
    throw Error("unsupported plist environment");
  }
  const converted = await context.run(PLUTIL, ["-convert", "json", "-o", "-", "--", "-"], bytes);
  const value = converted.exitCode === 0 && converted.stderr === "" ? record(JSON.parse(converted.stdout)) : undefined;
  if (value === undefined || !Object.keys(value).every(key => JOB_KEYS.has(key))
    || missing === Object.hasOwn(value, "EnvironmentVariables")) throw Error("unreadable plist");
  const session = value.LimitLoadToSessionType;
  const sessions = Array.isArray(session) ? session : [session];
  if (session !== undefined && (sessions.length === 0 || !sessions.every(type => typeof type === "string" && USER_SESSION_TYPES.has(type)))) {
    throw Error("unsupported launchd session type");
  }
  return { value, ...identity };
}

function environmentBlock(fields: LaunchdReading, key: string, reason: Refusal["reason"], subject: string): Map<string, string> {
  const environment = new Map<string, string>();
  for (const line of block(fields, key, reason, subject) ?? []) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*) => (.*)$/u.exec(line);
    requireEvidence(match && !environment.has(match[1]!), reason, subject);
    environment.set(match[1]!, match[2]!);
  }
  return environment;
}

function jobEnvironment(definition: Record<string, unknown>, fields: LaunchdReading, label: string): Record<string, string> {
  const parsed = definition.EnvironmentVariables === undefined ? {} : record(definition.EnvironmentVariables);
  requireEvidence(parsed && Object.entries(parsed).every(([key, value]) => CONNECTOR_ENVIRONMENT_KEYS.has(key)
    && typeof value === "string" && value.length > 0 && !/[\r\n\0]/u.test(value)), "job-unreadable", label);
  const environment = parsed as Record<string, string>;
  requireEvidence(CONFIG_ENVIRONMENT.every(key => environment[key] === undefined || isAbsolute(environment[key])), "job-unreadable", label);
  const loaded = environmentBlock(fields, "environment", "job-unreadable", label);
  const inherited = environmentBlock(fields, "inherited environment", "job-unreadable", label);
  const defaults = environmentBlock(fields, "default environment", "job-unreadable", label);
  requireEvidence(fields.fields.has("environment")
    && [...loaded.keys()].every(key => CONNECTOR_ENVIRONMENT_KEYS.has(key) || key === "OSLogRateLimit" || key === "XPC_SERVICE_NAME"),
    "job-unreadable", label);
  for (const key of CONNECTOR_ENVIRONMENT_KEYS) requireEvidence(environment[key] === loaded.get(key), "job-unreadable", label);
  requireEvidence([...defaults.keys(), ...inherited.keys()].every(key => INHERITED_ENVIRONMENT_KEYS.has(key)), "job-unreadable", label);
  const path = loaded.get("PATH") ?? inherited.get("PATH") ?? defaults.get("PATH");
  requireEvidence(path && path.split(":").every(isAbsolute), "job-unreadable", label);
  return { ...environment, PATH: path };
}

async function observeProcess(context: Pick<Context, "run">, pid: number, subject: string, reason: Refusal["reason"], observation: "program" | "argv" = "argv") {
  const result = await read(() => context.run(RUBY, darwinProcessProbeArguments(pid, observation)), reason, subject);
  const reading = parseDarwinProcessProbe(result.stdout);
  requireEvidence(result.exitCode === 0 && result.stderr === "" && reading?.pid === pid && !reading.dead
    && reading.program && (observation === "program" || reading.argv), reason, subject);
  return { ...reading, program: reading.program };
}

async function processIdentity(context: Pick<Context, "run" | "uid">, pid: number, program: string, argumentsList: readonly string[], label: string) {
  const sample = await observeProcess(context, pid, label, "job-unreadable");
  requireEvidence(sample.uid === context.uid && await realpath(sample.program) === program
    && sameArguments(sample.argv, argumentsList), "job-unreadable", label);
  return { pid, birth: sample.birth, startedAt: sample.startedAt, program };
}

async function socketIdentity(context: Pick<Context, "run" | "uid">, path: string, ownerPid: number): Promise<SocketIdentity> {
  return read(async () => {
    const directory = dirname(path);
    requireEvidence(isAbsolute(path) && await realpath(directory) === directory, "socket-unqualified", path);
    const parent = await lstat(directory);
    requireEvidence(parent.isDirectory() && parent.uid === context.uid && (parent.mode & 0o022) === 0, "socket-unqualified", path);
    const entry = await lstat(path, { bigint: true });
    requireEvidence(entry.isSocket() && entry.uid === BigInt(context.uid), "socket-unqualified", path);
    // A pathname can still appear on its old descriptor after another process rebinds it.
    const peer = await context.run(RUBY, ["--disable-gems", "-rsocket", "-rfiddle", "-e", DARWIN_SOCKET_PEER_PROBE, path]);
    requireEvidence(peer.exitCode === 0 && peer.stderr === "" && peer.stdout === `${ownerPid} ${context.uid} ${entry.dev} ${entry.ino}\n`,
      "socket-unqualified", path);
    const after = await lstat(path, { bigint: true });
    requireEvidence(after.dev === entry.dev && after.ino === entry.ino && after.uid === entry.uid && after.isSocket(), "socket-unqualified", path);
    return { path, device: String(entry.dev), inode: String(entry.ino) };
  }, "socket-unqualified", path);
}

export type DarwinHerdrVerificationTools = Readonly<{
  runTool?: ToolRunner | undefined;
  runPlist?: EvidenceTool | undefined;
}>;

export async function verifyDarwinHerdrOwner(
  manager: Pick<ServiceManager, "inspect">,
  external: Readonly<{ label: string; plistPath: string; definitionDigest: string; programPath: string }>,
  sockets: readonly SocketIdentity[],
  tools: DarwinHerdrVerificationTools = {},
  expected?: Readonly<{ pid: number; birth: string }> | "requalify",
): Promise<boolean> {
  const uid = process.getuid?.();
  const runner = tools.runTool;
  if (uid === undefined || uid <= 0 || process.platform !== "darwin" && runner === undefined) return false;
  const context = { uid, run: runner ?? runTool };
  const { label, plistPath, definitionDigest, programPath } = external;
  async function runningJob(): Promise<{ pid: number; argv?: readonly string[] } | undefined> {
    const state = await manager.inspect({ kind: "launchd", label });
    if (state.status !== "present" || !state.loaded || !state.running || state.pid === undefined
      || state.definitions.length !== 1 || state.definitions[0]?.path !== plistPath) return undefined;
    const { bytes, digest } = await readDefinition(plistPath, uid);
    if (digest !== definitionDigest) return undefined;
    const args = await readJobArguments(bytes, tools.runPlist ?? runTool);
    if (args === undefined || state.loadedProgram === undefined) return undefined;
    if (!HERDR_WRAPPER_SHELLS.has(args[0])) {
      const programs = await Promise.all([args[0], state.loadedProgram].map(resolveDarwinExecutable));
      return programs.every(program => program === programPath) ? { pid: state.pid } : undefined;
    }
    if (args[0] !== state.loadedProgram) return undefined;
    const argv = herdrWrapperArguments(args);
    if (argv === undefined || await resolveDarwinExecutable(argv[0]) !== programPath) return undefined;
    const target = `gui/${uid}/${label}`;
    const printArgs = ["print", target];
    const result = await (runner === undefined ? runTool(LAUNCHCTL, printArgs, undefined, WRAPPER_FIELDS) : runner(LAUNCHCTL, printArgs));
    if (result.exitCode !== 0 || result.stderr !== "") return undefined;
    const fields = launchdFields(result.stdout, target, "job-unreadable", WRAPPER_FIELDS);
    return one(fields, "pid") === String(state.pid) && one(fields, "program") === state.loadedProgram
      && sameArguments(block(fields, "arguments", "job-unreadable", target), args) ? { pid: state.pid, argv } : undefined;
  }
  try {
    const job = await runningJob();
    if (job === undefined || typeof expected === "object" && job.pid !== expected.pid) return false;
    const observe = async () => {
      const sample = await observeProcess(context, job.pid, label, "job-unreadable", job.argv === undefined ? "program" : "argv");
      return sample.uid === uid && await resolveDarwinExecutable(sample.program) === programPath
        && (job.argv === undefined || sameArguments(sample.argv, job.argv)) ? sample : undefined;
    };
    const before = await observe();
    if (before === undefined || typeof expected === "object" && before.birth !== expected.birth) return false;
    const observed = await Promise.all(sockets.map(socket => socketIdentity(context, socket.path, job.pid)));
    if (expected === "requalify") {
      if (observed.some((socket, index) => observed.slice(0, index).some(previous => sameSocket(socket, previous)))) return false;
    } else if (!sockets.every((socket, index) => sameSocket(socket, observed[index]!))) return false;
    const current = await runningJob();
    if (current?.pid !== job.pid || (current.argv !== undefined || job.argv !== undefined)
      && (job.argv === undefined || !sameArguments(current.argv, job.argv))) return false;
    return (await observe())?.birth === before.birth;
  } catch { return false; }
}

type LaunchCommand = Readonly<{ program?: string | undefined; args: readonly string[]; cwd?: string | undefined }>;
type ProcessIdentity = Pick<JobIdentity, "pid" | "birth" | "program"> & { uid: number };
type ProcessObservation = ProcessIdentity & { argv?: readonly string[] | undefined };
type ProcessEvidence = Omit<ProcessIdentity, "uid"> & { argv: readonly string[]; subject: string };
type CensusProcess = Readonly<{ uid: number; program: string }>;
type CommandRole = "host" | "connector" | "herdr" | "standalone-publisher" | undefined;
const HOST_ENTRY = /(?:^|\/)packages\/(?:sidecar|model-relay|notify)\/dist\/bin\.js$/iu;
const CONNECTOR_SCRIPT = /(?:^|\/)packages\/connector\/dist\/bin\.js$/iu;
const PRODUCER_SCRIPT = /(?:^|\/)aidb-corpus\/bin\/(?:install|snapshot)\.mts$/iu;
const HOST_CONFIG = /(?:^|\/)cairn\/cloudflared\.ya?ml$/iu;
const EXECUTABLES = /^(?:node|cloudflared|herdr)$/iu;
const NODE_SWITCHES = new Set(["--experimental-strip-types", "--no-experimental-strip-types", "--experimental-transform-types",
  "--enable-source-maps", "--no-warnings", "--trace-warnings", "--no-deprecation"]);
const NODE_OPTIONAL_VALUE = new Set(["--inspect", "--inspect-brk", "--inspect-wait", "--experimental-specifier-resolution"]);
const NODE_VALUE_OPTIONS = new Set(["-r", "--require", "--import", "--loader", "--experimental-loader", "--conditions",
  "-C", "--inspect-port", "--env-file", "--env-file-if-exists", "--title"]);

async function excludeHost(context: Context, request: DarwinConnectorQualificationRequest, connector: JobReading, herdr: JobReading): Promise<void> {
  const publisher = request.standalonePublisher;
  if (publisher !== undefined) {
    const current = await read(() => publisher.verify(), "inventory-unreadable", publisher.path);
    requireEvidence(current, "host-present", publisher.path);
  }
  for (const path of request.hostPaths) {
    const present = await read(async () => {
      if (!isAbsolute(path)) throw Error("relative host path");
      try { return await lstat(path); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
    }, "inventory-unreadable", path);
    requireEvidence(present === undefined, "host-present", path);
  }
  const domains = [context.domain, `user/${context.uid}`, "system"];
  const inventories = await Promise.all(domains.map(domain => listLaunchdJobs(context, domain)));
  const known = new Map<number, ProcessEvidence>([
    [connector.identity.pid, { ...connector.identity, argv: connector.argv, subject: connector.identity.label }],
    [herdr.identity.pid, { ...herdr.identity, argv: herdr.argv, subject: herdr.identity.label }],
  ]);
  for (const [index, domain] of domains.entries()) {
    const jobs = inventories[index]!;
    for (const { identity } of [connector, herdr]) {
      if (domain === context.domain) requireEvidence(jobs.get(identity.label) === identity.pid, "job-changed", identity.label);
      else requireEvidence(!jobs.has(identity.label), "job-unreadable", `${domain}/${identity.label}`);
    }
    await inspectLoadedJobs(context, domain, jobs, request, known);
  }
  for (const directory of context.directories) await inspectPlistDirectory(context, directory, request);
  const listening = await listHostListeners(context, request);
  const observed = await inspectProcesses(context, request, known, listening);
  await verifyListeners(context, await listHostListeners(context, request), observed);
}

async function listLaunchdJobs(context: Context, domain: string): Promise<Map<string, number>> {
  return read(async () => {
    const result = await context.run(LAUNCHCTL, ["print", domain], undefined, DOMAIN_FIELDS);
    requireEvidence(result.exitCode === 0 && result.stderr === "", "inventory-unreadable", domain);
    const fields = launchdFields(result.stdout, domain, "inventory-unreadable", DOMAIN_FIELDS);
    const services = block(fields, "services", "inventory-unreadable", domain);
    const count = one(fields, "service count");
    requireEvidence(services && /^\d+$/u.test(count ?? "") && services.length === Number(count), "inventory-unreadable", domain);
    const jobs = new Map<string, number>();
    for (const line of services) {
      const match = /^\s*(\d+|-)\s+(?:-?\d+|-|\((?:jt|pe)\))\s+(\S+)$/u.exec(line);
      requireEvidence(match && !jobs.has(match[2]!), "inventory-unreadable", domain);
      jobs.set(match[2]!, match[1] === "-" ? 0 : Number(match[1]));
    }
    return jobs;
  }, "inventory-unreadable", domain);
}

async function inspectLoadedJobs(context: Context, domain: string, jobs: ReadonlyMap<string, number>,
  request: DarwinConnectorQualificationRequest, known: Map<number, ProcessEvidence>): Promise<void> {
  const selected = domain === context.domain ? [request.connector.label, request.herdr.label] : [];
  const vanished: string[] = [];
  const inspect = async (label: string, pid: number, retry: boolean): Promise<void> => {
    const target = `${domain}/${label}`;
    checkLabel(label, target, request);
    const result = await read(() => context.run(LAUNCHCTL, ["print", target], undefined, INVENTORY_FIELDS), "inventory-unreadable", target);
    if (!retry && result.exitCode === 113 && /could not find service/iu.test(result.stderr)) {
      vanished.push(label);
      return;
    }
    requireEvidence(result.exitCode === 0 && result.stderr === "", "inventory-unreadable", target);
    const fields = launchdFields(result.stdout, target, "inventory-unreadable", INVENTORY_FIELDS);
    const program = one(fields, "program");
    const args = block(fields, "arguments", "inventory-unreadable", target) ?? [];
    const cwd = one(fields, "working directory");
    const path = one(fields, "path");
    const role = commandRole({ program, args, cwd }, request, target, label);
    checkRole(role, target);
    if (role === "connector" || role === "standalone-publisher") {
      const environment = await readLoadedEnvironment(context, target, one(fields, "pid"));
      if (role === "connector") await requireDifferentConfig(request, effectiveConfig(environment), target);
      else {
        requireEvidence(domain === context.domain, "host-present", target);
        await checkLoadedPublisher(context.directories[0], { program, args, cwd }, path, environment, request.standalonePublisher?.home, target);
      }
    }
    if (pid > 0 && (role === "connector" || role === "standalone-publisher")) {
      requireEvidence(program && isAbsolute(program) && args.length > 0, "inventory-unreadable", target);
      const identity = await read(async () => processIdentity(context, pid, await realpath(program), args, target), "inventory-unreadable", target);
      requireEvidence(!known.has(pid), "job-changed", target);
      known.set(pid, { ...identity, argv: args, subject: target });
    }
    if (path?.startsWith(SYSTEM_ROOT) || serviceManagementBundle(fields, path)) return;
    requireEvidence(program || args[0], "inventory-unreadable", target);
  };
  await inspectBatches([...jobs].filter(([label]) => !selected.includes(label)), ([label, pid]) => inspect(label, pid, false));
  if (vanished.length === 0) return;
  const current = await listLaunchdJobs(context, domain);
  const changed = [...current].filter(([label, pid]) => !selected.includes(label)
    && (vanished.includes(label) || jobs.get(label) !== pid));
  await inspectBatches(changed, ([label, pid]) => inspect(label, pid, true));
}

async function readLoadedEnvironment(context: Pick<Context, "run">, target: string, pid: string | undefined) {
  const reading = await context.run(LAUNCHCTL, ["print", target], undefined, CONFIG_FIELDS);
  requireEvidence(reading.exitCode === 0 && reading.stderr === "", "inventory-unreadable", target);
  const fields = launchdFields(reading.stdout, target, "inventory-unreadable", CONFIG_FIELDS);
  requireEvidence(one(fields, "pid") === pid, "inventory-unreadable", target);
  return new Map(["default environment", "inherited environment", "environment"]
    .flatMap(key => [...environmentBlock(fields, key, "inventory-unreadable", target)]));
}

function checkPublisherEnvironment(expectedHome: string | undefined, home: unknown, names: Iterable<string>, subject: string) {
  requireEvidence(typeof home === "string" && home === expectedHome
    && !Array.from(names).some(name => name === "AIDB_CORPUS_CONFIG" || name === "NODE_OPTIONS" || name.startsWith("DYLD_")),
  "host-present", subject);
}

async function checkPublisherEntry(command: LaunchCommand, subject: string) {
  const path = publisherEntry(command, subject);
  requireEvidence(path !== undefined, "host-present", subject);
  const resolved = await read(() => realpath(path), "inventory-unreadable", subject);
  const regular = await read(async () => (await stat(resolved)).isFile(), "inventory-unreadable", subject);
  requireEvidence(regular && isStandalonePublisherEntry(resolved), "host-present", subject);
  return { path, resolved };
}

async function checkLoadedPublisher(agents: string, command: LaunchCommand, path: string | undefined,
  environment: ReadonlyMap<string, string>, home: string | undefined, target: string) {
  const directory = await read(() => realpath(agents), "inventory-unreadable", target);
  requireEvidence(path === join(directory, LEGACY_SNAPSHOT_PRODUCER_LABEL + ".plist"), "host-present", target);
  checkPublisherEnvironment(home, environment.get("HOME"), environment.keys(), target);
  return checkPublisherEntry(command, target);
}

async function publisherRuntime(command: LaunchCommand, entry: Awaited<ReturnType<typeof checkPublisherEntry>>, subject: string) {
  const executable = command.program ?? command.args[0];
  const program = await resolveDarwinExecutable(executable);
  requireEvidence(executable && program, "inventory-unreadable", subject);
  const paths = [executable, program, entry.path, dirname(dirname(entry.resolved))];
  const links = new Set<string>();
  for (const path of paths) await collectPublisherLinks(path, links);
  return { program, paths: [...paths, ...links] };
}

async function collectPublisherLinks(path: string, links: Set<string>): Promise<void> {
  for (let current = path; current !== dirname(current); current = dirname(current)) {
    if (links.has(current)) return;
    if (!(await lstat(current)).isSymbolicLink()) continue;
    links.add(current);
    await collectPublisherLinks(resolve(dirname(current), await readlink(current)), links);
  }
}

/** Read the dependencies to keep for a verified standalone publisher. */
export async function verifyDarwinStandalonePublisher(publisher: StandalonePublisher, agents: string, tool: EvidenceTool = runTool): Promise<Readonly<{ paths: readonly string[] }> | undefined> {
  const uid = process.getuid?.();
  if (uid === undefined || uid <= 0) return undefined;
  const context = { run: tool, uid };
  const target = `gui/${uid}/${LEGACY_SNAPSHOT_PRODUCER_LABEL}`;
  const path = join(agents, LEGACY_SNAPSHOT_PRODUCER_LABEL + ".plist");
  try {
    const reading = await tool(LAUNCHCTL, ["print", target], undefined, INVENTORY_FIELDS);
    const absent = reading.exitCode === 113 && reading.stdout.trim() === "" && /could not find service/iu.test(reading.stderr);
    const definition = await lstat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return undefined;
    });
    if (definition === undefined) return absent && await publisher.verify() ? { paths: [] } : undefined;
    const { bytes } = await readDefinition(path, uid);
    const field = await plistFields(context, bytes, path);
    requireEvidence(await field("Label") === LEGACY_SNAPSHOT_PRODUCER_LABEL, "host-present", path);
    const savedCommand = await plistCommand(field, path);
    const savedEntry = await checkPublisherPlist(context, bytes, field, savedCommand, publisher.home, path);
    const { paths } = await publisherRuntime(savedCommand, savedEntry, path);
    if (!absent) {
      requireEvidence(reading.exitCode === 0 && reading.stderr === "", "inventory-unreadable", target);
      const fields = launchdFields(reading.stdout, target, "inventory-unreadable", INVENTORY_FIELDS);
      const args = block(fields, "arguments", "inventory-unreadable", target) ?? [];
      const pid = one(fields, "pid");
      const environment = await readLoadedEnvironment(context, target, pid);
      const command = { program: one(fields, "program"), args, cwd: one(fields, "working directory") };
      const entry = await checkLoadedPublisher(agents, command, one(fields, "path"), environment, publisher.home, target);
      const runtime = await publisherRuntime(command, entry, target);
      if (pid !== undefined) {
        requireEvidence(/^[1-9]\d*$/u.test(pid) && Number.isSafeInteger(Number(pid)), "inventory-unreadable", target);
        await processIdentity(context, Number(pid), runtime.program, args, target);
      }
      paths.push(...runtime.paths);
    }
    return await publisher.verify() ? { paths: [...new Set(paths)] } : undefined;
  } catch {
    return undefined;
  }
}

function serviceManagementBundle(fields: LaunchdReading, path: string | undefined): boolean {
  return Boolean(one(fields, "type") === "Submitted" && one(fields, "managed_by") === "com.apple.xpc.ServiceManagement"
    && one(fields, "parent bundle identifier") && one(fields, "program identifier") && one(fields, "BTM uuid")
    && path?.startsWith("(submitted by smd."));
}

function checkLabel(label: string, subject: string, request: DarwinConnectorQualificationRequest): void {
  requireEvidence(!HOST_LABELS.has(label), "host-present", subject);
  requireEvidence(![request.connector.label, request.herdr.label, ...request.managedLabels].includes(label), "job-unreadable", subject);
}

function checkRole(role: CommandRole, subject: string): void {
  requireEvidence(role !== "host", "host-present", subject);
  requireEvidence(role !== "herdr", "job-unreadable", subject);
}

async function inspectPlistDirectory(context: Context, directory: string, request: DarwinConnectorQualificationRequest): Promise<void> {
  const paths = await read(async () => {
    try { return await readdir(directory); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
  }, "inventory-unreadable", directory);
  const selected = directory === context.directories[0] ? [request.connector.label + ".plist", request.herdr.label + ".plist"] : [];
  await inspectBatches(paths.filter(path => path.endsWith(".plist") && !selected.includes(path)), path => inspectOtherPlist(context, join(directory, path), request));
}

async function inspectOtherPlist(context: Context, path: string, request: DarwinConnectorQualificationRequest): Promise<void> {
  const filenameLabel = basename(path, ".plist");
  let jobLabel = HOST_LABELS.has(filenameLabel)
    || [request.connector.label, request.herdr.label, ...request.managedLabels].includes(filenameLabel) ? filenameLabel : undefined;
  await read(async () => {
    checkLabel(filenameLabel, path, request);
    const definition = await readDefinition(path).catch(async (error: unknown) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (dirname(path) !== context.directories[2] || (code !== "EACCES" && code !== "EPERM")
        || !(await lstat(path)).isFile()) throw error;
      jobLabel = filenameLabel;
      await inspectUnreadableSystemDaemon(context, path, filenameLabel, request);
      return undefined;
    });
    if (definition === undefined) return;
    const { bytes } = definition;
    const lint = await context.run(PLUTIL, ["-lint", "--", "-"], bytes);
    // launchd schedules may be stored as standalone calendar arrays beside the jobs.
    if (lint.exitCode !== 0 && filenameLabel !== LEGACY_SNAPSHOT_PRODUCER_LABEL && calendarIntervalArray(bytes)) return;
    requireEvidence(lint.exitCode === 0 && lint.stderr === "", "inventory-unreadable", path);
    const field = (key: string, array = false) => readPlistField(context, bytes, key, path, array);
    const label = await field("Label");
    if (typeof label === "string") jobLabel = label;
    if (filenameLabel === LEGACY_SNAPSHOT_PRODUCER_LABEL || label === LEGACY_SNAPSHOT_PRODUCER_LABEL) {
      requireEvidence(label === filenameLabel && dirname(path) === context.directories[0], "host-present", path);
    }
    if (label === undefined) return;
    requireEvidence(typeof label === "string" && label !== "", "inventory-unreadable", path);
    checkLabel(label, path, request);
    const command = await plistCommand(field, path);
    const role = commandRole(command, request, path, label);
    checkRole(role, path);
    if (role === "connector") {
      const [home, configHome] = await Promise.all([field("EnvironmentVariables.HOME"), field("EnvironmentVariables.XDG_CONFIG_HOME")]);
      await requireDifferentConfig(request, effectiveConfig(new Map([
        ...(typeof home === "string" ? [["HOME", home] as const] : []),
        ...(typeof configHome === "string" ? [["XDG_CONFIG_HOME", configHome] as const] : []),
      ])), path);
    } else if (role === "standalone-publisher") {
      await checkPublisherPlist(context, bytes, field, command, request.standalonePublisher?.home, path);
    }
  }, "inventory-unreadable", path).catch((error: unknown) => {
    if (!(error instanceof Unqualified) || jobLabel === undefined || !LABEL.test(jobLabel)) throw error;
    throw new Unqualified(error.reason, error.subject, jobLabel);
  });
}

async function inspectUnreadableSystemDaemon(context: Context, path: string, label: string, request: DarwinConnectorQualificationRequest): Promise<void> {
  requireEvidence(LABEL.test(label), "inventory-unreadable", path);
  requireEvidence(label !== LEGACY_SNAPSHOT_PRODUCER_LABEL && !/(?:^|[.-])(?:cairn|herdr)(?:[.-]|$)/iu.test(label), "host-present", path);
  const target = `system/${label}`;
  const result = await context.run(LAUNCHCTL, ["print", target], undefined, INVENTORY_FIELDS);
  requireEvidence(result.exitCode === 0 && result.stderr === "", "inventory-unreadable", path);
  const fields = launchdFields(result.stdout, target, "inventory-unreadable", INVENTORY_FIELDS);
  const program = one(fields, "program");
  requireEvidence(one(fields, "path") === path && one(fields, "type") === "LaunchDaemon"
    && program && isAbsolute(program) && resolve(program) === program, "inventory-unreadable", path);
  const args = block(fields, "arguments", "inventory-unreadable", path) ?? [];
  const cwd = one(fields, "working directory");
  requireEvidence(!/^(?:cairn|herdr)(?:[._-]|$)/iu.test(basename(program))
    && !HOST_ENTRY.test(program) && !CONNECTOR_SCRIPT.test(program) && !PRODUCER_SCRIPT.test(program)
    && commandRole({ program, args, cwd }, request, path) === undefined, "host-present", path);
  const [definition, directory] = await Promise.all([lstat(path), lstat(dirname(path))]);
  requireEvidence(definition.isFile() && directory.isDirectory() && definition.uid === directory.uid
    && ((definition.mode | directory.mode) & 0o022) === 0
    && program === join("/Library/PrivilegedHelperTools", label) && one(fields, "pid") === undefined
    && args.length === 0 && cwd === undefined, "inventory-unreadable", path);
  const helper = await lstat(program).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  });
  requireEvidence(helper === undefined, "inventory-unreadable", path);
  const boot = await context.run(SYSCTL, ["-n", "kern.boottime"]);
  const seconds = Number(/^\{ sec = ([1-9]\d*), usec = \d+ \}/u.exec(boot.stdout)?.[1]);
  // A post-boot plist change can leave launchd describing an older definition.
  requireEvidence(boot.exitCode === 0 && boot.stderr === "" && Number.isSafeInteger(seconds)
    && Math.max(definition.ctimeMs, definition.mtimeMs) < seconds * 1_000, "inventory-unreadable", path);
}

function calendarIntervalArray(bytes: Buffer): boolean {
  try {
    const value: unknown = JSON.parse(bytes.toString("utf8"));
    return Array.isArray(value) && value.length > 0 && value.every(interval => {
      const fields = record(interval);
      return fields !== undefined && Object.keys(fields).length > 0
        && Object.entries(fields).every(([key, value]) => /^(?:Minute|Hour|Day|Weekday|Month)$/u.test(key) && Number.isInteger(value));
    });
  } catch { return false; }
}

type PlistField = (key: string, array?: boolean) => Promise<unknown>;

async function plistFields(context: Pick<Context, "run">, bytes: Buffer, path: string): Promise<PlistField> {
  const lint = await context.run(PLUTIL, ["-lint", "--", "-"], bytes);
  requireEvidence(lint.exitCode === 0 && lint.stderr === "", "inventory-unreadable", path);
  return (key, array = false) => readPlistField(context, bytes, key, path, array);
}

async function plistCommand(field: PlistField, path: string): Promise<LaunchCommand> {
  const [program, bundle, argumentsList, cwd] = await Promise.all([
    field("Program"), field("BundleProgram"), field("ProgramArguments", true), field("WorkingDirectory"),
  ]);
  const args = argumentsList ?? [];
  requireEvidence(Array.isArray(args) && args.every(part => typeof part === "string")
    && (program === undefined || typeof program === "string") && (bundle === undefined || typeof bundle === "string")
    && (cwd === undefined || typeof cwd === "string"), "inventory-unreadable", path);
  return { program: program ?? bundle, args, cwd };
}

async function checkPublisherPlist(context: Pick<Context, "run">, bytes: Buffer, field: PlistField, command: LaunchCommand, home: string | undefined, path: string) {
  const [actualHome, names] = await Promise.all([
    field("EnvironmentVariables.HOME"),
    context.run(PLUTIL, ["-extract", "EnvironmentVariables", "raw", "-expect", "dictionary", "-n", "-o", "-", "--", "-"], bytes),
  ]);
  requireEvidence(names.exitCode === 0 && names.stderr === "", "host-present", path);
  checkPublisherEnvironment(home, actualHome, names.stdout.split("\n"), path);
  return checkPublisherEntry(command, path);
}

async function readPlistField(context: Pick<Context, "run">, bytes: Buffer, key: string, path: string, array: boolean): Promise<unknown> {
  const result = await context.run(PLUTIL, ["-extract", key, array ? "json" : "raw", "-expect", array ? "array" : "string",
    ...(array ? [] : ["-n"]), "-o", "-", "--", "-"], bytes);
  if (result.exitCode === 1 && result.stdout === "" && result.stderr.includes("No value at that key path or invalid key path: " + key)) return undefined;
  requireEvidence(result.exitCode === 0 && result.stderr === "", "inventory-unreadable", path);
  return array ? JSON.parse(result.stdout) as unknown : result.stdout;
}

function effectiveConfig(environment: ReadonlyMap<string, string>): string | undefined {
  const home = environment.get("HOME");
  const configHome = environment.get("XDG_CONFIG_HOME");
  if (home === undefined || !isAbsolute(home) || configHome !== undefined && !isAbsolute(configHome)) return undefined;
  return resolveConfigFilePath({ HOME: home, ...(configHome === undefined ? {} : { XDG_CONFIG_HOME: configHome }) });
}

async function requireDifferentConfig(request: DarwinConnectorQualificationRequest, other: string | undefined, subject: string): Promise<void> {
  requireEvidence(other, "inventory-unreadable", subject);
  const canonical = (path: string) => read(async () => {
    try { return await realpath(path); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return join(await realpath(dirname(path)), basename(path));
    }
  }, "inventory-unreadable", subject);
  const paths = await Promise.all([canonical(other), canonical(request.configPath)]);
  requireEvidence(paths[0] !== paths[1], "job-unreadable", subject);
}

function commandRole(command: LaunchCommand, request: DarwinConnectorQualificationRequest, subject: string, label?: string): CommandRole {
  if (label === LEGACY_SNAPSHOT_PRODUCER_LABEL) return publisherEntry(command, subject) === undefined ? "host" : "standalone-publisher";
  const { cwd } = command;
  const args = serviceProgramArguments(command.args);
  requireEvidence(args !== undefined, "inventory-unreadable", subject);
  const program = (args === command.args ? command.program ?? args[0] : args[0]) ?? "";
  const executable = basename(program).toLowerCase();
  const herdrArgs = request.herdr.programArguments;
  if (executable === basename(herdrArgs[0]).toLowerCase()
    && sameArguments(args.slice(1), herdrArgs.slice(1))) return "herdr";
  const expectedHerdr = herdrWrapperArguments(herdrArgs) ?? herdrArgs;
  const wrapped = herdrWrapperArguments(args);
  if (wrapped !== undefined || executable === "herdr" && sameArguments(args.slice(1), expectedHerdr.slice(1))) return "herdr";
  const entry = commandEntry(executable, args, request, subject);
  const path = entry === undefined ? undefined : commandPath(entry.value, cwd, entry.relevant, subject);
  if (path === undefined) return undefined;
  if (executable === "cloudflared") return HOST_CONFIG.test(path) || request.hostPaths.includes(path) ? "host" : undefined;
  if (HOST_ENTRY.test(path) || PRODUCER_SCRIPT.test(path)) return "host";
  return CONNECTOR_SCRIPT.test(path) ? "connector" : undefined;
}

function publisherEntry({ program, args, cwd }: LaunchCommand, subject: string): string | undefined {
  if (basename(program ?? args[0] ?? "").toLowerCase() !== "node" || args.length !== 2 || args[1]!.startsWith("-")) return undefined;
  const path = commandPath(args[1]!, cwd, isPossibleEntry(args[1]!), subject);
  return path !== undefined && isStandalonePublisherEntry(path) ? path : undefined;
}

function isStandalonePublisherEntry(path: string): boolean {
  return basename(path) === "install.mts" && PRODUCER_SCRIPT.test(path);
}

function commandEntry(executable: string, args: readonly string[], request: DarwinConnectorQualificationRequest, subject: string) {
  if (executable === "cloudflared") {
    const options = args.slice(1);
    if (!options.includes("tunnel") || !options.includes("run")) return undefined;
    const config = options.flatMap((arg, index) => arg === "--config" ? [options[index + 1]] :
      arg.startsWith("--config=") ? [arg.slice("--config=".length)] : []);
    if (config.length === 0) return undefined;
    const [value] = config;
    requireEvidence(config.length === 1 && value && !value.startsWith("-"), "inventory-unreadable", subject);
    return { value, relevant: true };
  }
  if (!nodeExecutable(executable, request)) return undefined;
  const value = nodeEntryArgument(args, subject);
  return value === undefined ? undefined : { value, relevant: isPossibleEntry(value) };
}

function nodeExecutable(executable: string, request: DarwinConnectorQualificationRequest): boolean {
  return executable === "node" || executable === basename(request.connector.programArguments[0]).toLowerCase();
}

function nodeEntryArgument(args: readonly string[], subject: string): string | undefined {
  for (let index = 1; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--") return args[index + 1];
    if (!arg.startsWith("-")) return arg;
    if (NODE_SWITCHES.has(arg)) continue;
    const option = arg.split("=", 1)[0]!;
    if (NODE_OPTIONAL_VALUE.has(option)) continue;
    if (NODE_VALUE_OPTIONS.has(option)) {
      if (option === arg) index += 1;
      continue;
    }
    requireEvidence(!args.slice(index + 1).some(isPossibleEntry), "inventory-unreadable", subject);
    return undefined;
  }
  return undefined;
}

function commandPath(value: string, cwd: string | undefined, relevant: boolean, subject: string): string | undefined {
  if (isAbsolute(value)) return resolve(value);
  if (cwd && isAbsolute(cwd)) return resolve(cwd, value);
  requireEvidence(!relevant, "inventory-unreadable", subject);
  return undefined;
}

function isPossibleEntry(entry: string): boolean {
  return HOST_ENTRY.test(entry) || CONNECTOR_SCRIPT.test(entry) || PRODUCER_SCRIPT.test(entry)
    || /^(?:bin\.js|install\.mts|snapshot\.mts)$/iu.test(basename(entry));
}

async function inspectProcesses(context: Context, request: DarwinConnectorQualificationRequest,
  known: ReadonlyMap<number, ProcessEvidence>, listeners: ReadonlySet<number>): Promise<Map<number, ProcessObservation>> {
  const programs = await listProcesses(context);
  const withEvidence = new Map<number, ProcessObservation>();
  const expectedPrograms = [...known.values()].flatMap(({ program, argv }) =>
    [program, ...argv.slice(0, 1)].map(path => basename(path).toLowerCase()));
  const isCandidate = (program: string) => EXECUTABLES.test(basename(program)) || expectedPrograms.includes(basename(program).toLowerCase());
  const relevant = [...programs].filter(([pid, row]) => known.has(pid) || listeners.has(pid) || isCandidate(row.program));
  await inspectBatches(relevant, async ([pid, row]) => {
    const candidate = isCandidate(row.program);
    const expected = known.get(pid);
    const subject = expected?.subject ?? `PID ${pid}`;
    const sample = await censusEvidence(context, pid, row, expected !== undefined || listeners.has(pid), candidate || expected !== undefined, subject);
    if (sample === undefined) return;
    if (expected !== undefined) {
      requireEvidence(sample.birth === expected.birth && await realpath(sample.program) === expected.program
        && sameArguments(sample.argv, expected.argv), "job-changed", subject);
    } else if (candidate) {
      await inspectCandidateProcess(context, request, sample);
    }
    if (listeners.has(pid)) withEvidence.set(pid, sample);
  });
  for (const [pid, { subject }] of known) requireEvidence(programs.has(pid), "job-changed", subject);
  return withEvidence;
}

async function listProcesses(context: Context): Promise<Map<number, CensusProcess>> {
  const result = await read(() => context.run(PS, ["-axww", "-o", "pid=,uid=,comm="]), "inventory-unreadable", "processes");
  requireEvidence(result.exitCode === 0 && result.stderr === "" && result.stdout !== "", "inventory-unreadable", "processes");
  const programs = new Map<number, CensusProcess>();
  for (const line of result.stdout.replace(/\n$/u, "").split("\n")) {
    const match = /^\s*([1-9]\d*)\s+(-?\d+)\s+(\S.*)$/u.exec(line);
    requireEvidence(match && !programs.has(Number(match[1])), "inventory-unreadable", "processes");
    programs.set(Number(match[1]), { uid: Number(match[2]) >>> 0, program: match[3]! });
  }
  return programs;
}

async function censusEvidence(context: Context, pid: number, row: CensusProcess, required: boolean, candidate: boolean, subject: string) {
  try {
    const sample = await observeProcess(context, pid, subject, "inventory-unreadable", candidate ? "argv" : "program");
    requireEvidence(sample.uid === row.uid && basename(sample.program) === basename(row.program), "inventory-unreadable", subject);
    return sample;
  } catch (error) {
    if (!(error instanceof Unqualified) || required) throw error;
    const current = await context.run(PS, ["-ww", "-p", String(pid), "-o", "uid=,args="]);
    if (current.exitCode === 1 && current.stdout === "" && current.stderr === "") return undefined;
    // A display can rule out the supported Node entry names for a foreign PID. It cannot qualify a command.
    const [uid, argv0, ...parts] = current.stdout.trim().split(/\s+/u);
    if (row.uid !== context.uid && basename(row.program) === "node" && current.exitCode === 0 && current.stderr === ""
      && uid === String(row.uid) && argv0 && basename(argv0) === "node" && parts.length > 0 && !parts.some(isPossibleEntry)) return undefined;
    throw error;
  }
}

async function inspectCandidateProcess(context: Context, request: DarwinConnectorQualificationRequest,
  sample: ProcessObservation): Promise<void> {
  const subject = `PID ${sample.pid}`;
  const args = sample.argv!;
  const entry = commandEntry(basename(sample.program).toLowerCase(), args, request, subject);
  let cwd: string | undefined;
  if (entry?.relevant && !isAbsolute(entry.value)) {
    cwd = await processWorkingDirectory(context, sample.pid);
    const current = await observeProcess(context, sample.pid, subject, "inventory-unreadable");
    requireEvidence(sameProcess(sample, current) && sameArguments(current.argv, args), "inventory-unreadable", subject);
  }
  const role = commandRole({ program: sample.program, args, cwd }, request, subject);
  checkRole(role, subject);
  requireEvidence(role !== "connector", "job-unreadable", subject);
}

function sameProcess(before: ProcessIdentity, after: ProcessIdentity): boolean {
  return before.pid === after.pid && before.uid === after.uid && before.birth === after.birth && before.program === after.program;
}

async function processWorkingDirectory(context: Context, pid: number): Promise<string> {
  const label = `PID ${pid} working directory`;
  const file = await context.run(LSOF, ["-anP", "-p", String(pid), "-d", "cwd", "-F0pfn"]);
  const records = file.stdout.replace(/\n$/u, "").split("\n");
  const cwd = records[1]?.split("\0").find(field => field.startsWith("n/"))?.slice(1);
  requireEvidence(file.exitCode === 0 && file.stderr === "" && records.length === 2 && records[0] === `p${pid}\0`
    && records[1]?.startsWith("fcwd\0") && cwd, "inventory-unreadable", label);
  return cwd;
}

async function listHostListeners(context: Context, request: DarwinConnectorQualificationRequest): Promise<ReadonlySet<number>> {
  const ports = [...new Set([...DEFAULT_HOST_PORTS, ...(request.hostPorts ?? [])])];
  requireEvidence(ports.every(port => Number.isInteger(port) && port > 0 && port <= 65535), "inventory-unreadable", "host listeners");
  // lsof can exit 1 for a mixed set containing a port with no listener.
  const listeners = await Promise.all(ports.map(port => readPortListeners(context, port)));
  return new Set(listeners.flatMap(pids => [...pids]));
}

async function readPortListeners(context: Context, port: number): Promise<ReadonlySet<number>> {
  const listeners = await read(() => context.run(LSOF, ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-F0pftn"]), "inventory-unreadable", "host listeners");
  if (listeners.exitCode === 1 && listeners.stdout === "" && listeners.stderr === "") return new Set();
  requireEvidence(listeners.exitCode === 0 && listeners.stdout !== "" && listeners.stderr === "", "inventory-unreadable", "host listeners");
  const pids = new Set<number>();
  let awaitingDescriptor = false;
  for (const line of listeners.stdout.replace(/\n$/u, "").split("\n")) {
    const process = /^p([1-9]\d*)\0$/u.exec(line);
    if (process !== null) {
      requireEvidence(!awaitingDescriptor && !pids.has(Number(process[1])), "inventory-unreadable", "host listeners");
      pids.add(Number(process[1]));
      awaitingDescriptor = true;
      continue;
    }
    const fields = line.split("\0");
    requireEvidence(pids.size > 0 && /^f\d+$/u.test(fields[0]!) && (fields.includes("tIPv4") || fields.includes("tIPv6"))
      && fields.some(field => field.startsWith("n") && Number(field.slice(field.lastIndexOf(":") + 1)) === port),
    "inventory-unreadable", "host listeners");
    awaitingDescriptor = false;
  }
  requireEvidence(pids.size > 0 && !awaitingDescriptor, "inventory-unreadable", "host listeners");
  return pids;
}

async function verifyListeners(context: Context, listeners: ReadonlySet<number>,
  observed: ReadonlyMap<number, ProcessObservation>): Promise<void> {
  await inspectBatches([...listeners], async pid => {
    const subject = `PID ${pid} host listener`;
    const previous = observed.get(pid);
    requireEvidence(previous, "inventory-unreadable", subject);
    const current = await observeProcess(context, pid, subject, "inventory-unreadable", previous.argv === undefined ? "program" : "argv");
    requireEvidence(sameProcess(previous, current) && (previous.argv === undefined || sameArguments(current.argv, previous.argv)),
      "inventory-unreadable", subject);
  });
}

async function inspectBatches<TValue>(items: readonly TValue[], inspect: (item: TValue) => Promise<void>): Promise<void> {
  for (let offset = 0; offset < items.length; offset += INVENTORY_CONCURRENCY) {
    await Promise.all(items.slice(offset, offset + INVENTORY_CONCURRENCY).map(inspect));
  }
}

function runTool(executable: string, argumentsList: readonly string[], input?: Buffer, selected?: ReadonlySet<string>): Promise<ToolRun> {
  if (selected !== undefined) return runSelectedLaunchd(executable, argumentsList, selected);
  return new Promise(settle => {
    const child = execFile(executable, [...argumentsList], {
      encoding: "utf8",
      env: { LC_ALL: "C", TZ: "UTC" },
      timeout: READ_TIMEOUT_MILLISECONDS,
      killSignal: "SIGKILL",
      maxBuffer: 4 * MAX_DEFINITION_BYTES,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      settle({ exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout, stderr });
    });
    if (input !== undefined) {
      child.stdin?.on("error", () => child.kill());
      child.stdin?.end(input);
    }
  });
}

function runSelectedLaunchd(executable: string, argumentsList: readonly string[], selected: ReadonlySet<string>): Promise<ToolRun> {
  return new Promise(settle => {
    const child = spawn(executable, [...argumentsList], {
      env: { LC_ALL: "C", TZ: "UTC" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: READ_TIMEOUT_MILLISECONDS,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    const selectLine = selectLaunchdLine(selected);
    const captured: string[] = [];
    let size = 0;
    let stderr = "";
    let fragment = "";
    const capture = (line: string) => {
      const selectedLine = selectLine(line);
      if (selectedLine === undefined) return;
      size += selectedLine.length + 1;
      if (size > MAX_DEFINITION_BYTES) child.kill("SIGKILL");
      else captured.push(selectedLine);
    };
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = (fragment + chunk).split("\n");
      fragment = lines.pop()!;
      if (fragment.length > MAX_DEFINITION_BYTES) child.kill("SIGKILL");
      for (const line of lines) capture(line);
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(0, 4096);
    });
    child.on("error", () => settle({ exitCode: -1, stdout: "", stderr: "" }));
    child.on("close", code => {
      if (fragment !== "") capture(fragment);
      const diagnostic = stderr === "" ? "" : /could not find service/iu.test(stderr) ? "Could not find service" : "launchctl diagnostic";
      settle({ exitCode: code ?? -1, stdout: captured.join("\n") + "\n", stderr: diagnostic });
    });
  });
}

export type QualifiedDarwinConnector = Extract<DarwinConnectorQualification, { status: "qualified" }>;

export async function verifyQualifiedHerdr(saved: QualifiedDarwinConnector, manager: Pick<ServiceManager, "inspect">, recovery: boolean,
  runner?: ToolRunner): Promise<void> {
  const { herdr } = saved;
  requireEvidence(saved.uid === process.getuid?.() && await verifyDarwinHerdrOwner(manager,
    { ...herdr, definitionDigest: herdr.plistDigest, programPath: herdr.program }, saved.sockets,
    { runTool: runner }, recovery ? "requalify" : herdr), "job-changed", herdr.label);
}

export async function darwinProcessGone(pid: number, birth?: string, runner?: ToolRunner): Promise<boolean> {
  return await readOwnProcess(pid, "program", runner, current => current.dead || (birth !== undefined && current.birth !== birth)) ?? true;
}

/** Whether a connector owner record still names a live process of this user: same start second (ps lstart, UTC) and entrypoint. */
export async function darwinOwnerAlive(owner: Readonly<{ pid: number; entrypoint: string; startTime?: string }>, runner?: ToolRunner): Promise<boolean> {
  const started = Date.parse(`${owner.startTime ?? "-"} UTC`) / 1000;
  if (!Number.isFinite(started)) throw Error(`Cannot read process ${String(owner.pid)} start time.`);
  return await readOwnProcess(owner.pid, "argv", runner, current => !current.dead && current.uid === process.getuid?.()
    && started === Number(current.birth.split(":")[1]) && current.argv?.includes(owner.entrypoint) === true) ?? false;
}

/** undefined when the PID is not ours: gone (ESRCH) or another user's (EPERM). Re-checked if the probe fails, since it may exit in between. */
async function readOwnProcess<T>(pid: number, mode: "program" | "argv", runner: ToolRunner | undefined,
  judge: (current: NonNullable<ReturnType<typeof parseDarwinProcessProbe>>) => T): Promise<T | undefined> {
  if (runner === undefined && processExited(pid)) return undefined;
  const result = await (runner ?? runTool)(RUBY, darwinProcessProbeArguments(pid, mode));
  const current = parseDarwinProcessProbe(result.stdout);
  if (result.exitCode === 0 && result.stderr === "" && current?.pid === pid) return judge(current);
  if (processExited(pid)) return undefined;
  throw Error(`Cannot read process ${String(pid)}.`);
}

export async function runDarwinLaunchctl(args: readonly string[]): Promise<ToolRun> {
  return runTool(LAUNCHCTL, args);
}
