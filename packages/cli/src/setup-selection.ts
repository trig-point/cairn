import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import { lstat, mkdir, open, readFile, rename, rmdir, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import type { ModelBalancerId } from "@cairn/contract/config";
import { isSetupAgent, SETUP_AGENTS, setupAgents, type AbsentAgents, type SetupAgent } from "./setup-agent-types.ts";
import { requireOneAgent } from "./setup-prerequisites.ts";

export type SetupSelection = Readonly<{
  role: "host" | "member"; nodeId: string; agents: SetupAgent[];
  modelGatewayMachine: string | null; gatewayKinds?: ModelBalancerId[]; join?: string; hostMode?: "local" | "web-address";
}>;
// The bootstrap loads this file before any package is installed, so the list cannot be imported.
const GATEWAY_KINDS = { claude: true, codex: true, gemini: true } satisfies Record<ModelBalancerId, true>;
const isGatewayKind = (name: unknown): name is ModelBalancerId => typeof name === "string" && Object.hasOwn(GATEWAY_KINDS, name);
/** The fleet's gateways as this host's config has them. */
export type InstalledGateways = Readonly<{ kinds: ModelBalancerId[]; machine: string; relayHostname: string | undefined; kept?: true }>;
type Prompt = (question: string, fallback: string, signal: AbortSignal) => Promise<string>;
export type AbsentAgentsReader = () => Promise<AbsentAgents>;

export function setupSelectionPath(environment: NodeJS.ProcessEnv): string {
  const root = environment.XDG_CONFIG_HOME || join(environment.HOME || homedir(), ".config");
  if (!isAbsolute(root)) throw new Error("Set XDG_CONFIG_HOME to an absolute directory.");
  return join(root, "cairn", "setup-selection.json");
}

/** Whether Claude Code already has Cairn's tools. `cairn mcp install` goes by Cairn's own record on a Mac host; elsewhere setup reads Claude's config. */
export async function hasClaudeRegistration(role: "host" | "member", platform: string, environment: NodeJS.ProcessEnv): Promise<boolean> {
  const home = (platform === "win32" ? environment.USERPROFILE : environment.HOME) || homedir();
  const ownRecord = role === "host" && platform === "darwin";
  const path = ownRecord ? join(environment.XDG_STATE_HOME || join(home, ".local", "state"), "cairn", "mcp-registration.json")
    : join(environment.CLAUDE_CONFIG_DIR || home, ".claude.json");
  const saved = await readFile(path, "utf8").then(content => JSON.parse(content) as { owned?: unknown; mcpServers?: Record<string, unknown> } | null)
    .catch((error: unknown) => ({ unreadable: error }));
  if (saved === null || "unreadable" in saved) return false;
  return (ownRecord ? saved.owned : saved.mcpServers?.["cairn-corpus"]) !== undefined;
}

type InstalledConfig = { sidecar?: { hostMode?: unknown; fleet?: object }; modelRelay?: { balancers?: unknown[]; gatewayNodeId?: unknown }; tunnel?: { relayHostname?: string; webhookHostname?: unknown }; fleet?: { reviewResearchHostNodeId?: unknown } };
async function readInstalledConfig(environment: NodeJS.ProcessEnv): Promise<InstalledConfig | undefined> {
  const config = await readFile(join(dirname(setupSelectionPath(environment)), "config.json"), "utf8")
    .then((content) => JSON.parse(content) as InstalledConfig | null).catch((error: unknown) => ({ unreadable: error }));
  return config === null || "unreadable" in config ? undefined : config;
}
/** Installed defaults for setup when there are no saved answers. */
export type InstalledValues = Readonly<{ reviewResearchHost?: string; webhookHostname?: string; hostMode?: SetupSelection["hostMode"] }>;
export async function readInstalledValues(environment: NodeJS.ProcessEnv): Promise<InstalledValues> {
  const config = await readInstalledConfig(environment);
  const review = config?.fleet?.reviewResearchHostNodeId, webhook = config?.tunnel?.webhookHostname;
  const sidecar = config?.sidecar;
  const hostMode = sidecar?.hostMode === undefined && sidecar?.fleet !== undefined ? "web-address" : sidecar?.hostMode;
  return { ...(hostMode === "local" || hostMode === "web-address" ? { hostMode } : {}), ...(typeof review === "string" ? { reviewResearchHost: review } : {}), ...(typeof webhook === "string" ? { webhookHostname: webhook } : {}) };
}
/** A missing or unreadable config reads as none; setup's answers step reports an unreadable one. */
export async function readInstalledGateways(environment: NodeJS.ProcessEnv): Promise<InstalledGateways | undefined> {
  const config = await readInstalledConfig(environment);
  if (config?.modelRelay === undefined) return undefined;
  const { balancers = ["claude", "codex"], gatewayNodeId } = config.modelRelay;
  if (typeof gatewayNodeId !== "string" || !Array.isArray(balancers) || balancers.length === 0 || !balancers.every(isGatewayKind)) return undefined;
  return { kinds: balancers, machine: gatewayNodeId, relayHostname: config.tunnel?.relayHostname };
}

/** Enter on saved answers keeps the installed gateways, which flags may have changed since. */
export function keepInstalledGateways(saved: SetupSelection | undefined, installed: InstalledGateways | undefined): SetupSelection | undefined {
  return saved?.role !== "host" || saved.hostMode === "local" || installed === undefined ? saved
    : { ...saved, gatewayKinds: installed.kinds, modelGatewayMachine: saved.modelGatewayMachine ?? installed.machine };
}

async function readPrivateJson(path: string): Promise<unknown> {
  const before = await lstat(path, { bigint: true });
  if (!before.isFile() || before.size > 16_384n || before.nlink !== 1n || (process.platform !== "win32" && (before.mode & 0o077n) !== 0n)) throw new Error("Unsafe saved selection.");
  const handle = await open(path, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const current = await handle.stat({ bigint: true });
    if (current.dev !== before.dev || current.ino !== before.ino || current.size > 16_384n
      || (process.platform !== "win32" && ((current.mode & 0o077n) !== 0n || (process.getuid !== undefined && current.uid !== BigInt(process.getuid()))))) throw new Error("Saved selection changed.");
    return JSON.parse(await handle.readFile("utf8"));
  } finally { await handle.close(); }
}

function completeAnswersSelection(raw: unknown): unknown {
  const answers = raw as { role?: unknown; hostMode?: unknown; cloudflare?: unknown; nodeId?: unknown; agents?: unknown; gatewayKinds?: unknown; destination?: { modelGatewayMachine?: unknown; publicationMarker?: unknown } } | null;
  // Older answers carry publicationMarker, which the host's join no longer has.
  const destination = { ...answers?.destination };
  delete destination.publicationMarker;
  return { role: answers?.role, nodeId: answers?.nodeId, agents: answers?.agents, modelGatewayMachine: answers?.destination?.modelGatewayMachine,
    gatewayKinds: answers?.gatewayKinds, hostMode: answers?.hostMode === undefined && answers?.role === "host" && answers.cloudflare !== undefined
      ? "web-address" : answers?.hostMode,
    ...(answers?.role === "member" ? { join: setupJoinPayload(destination) } : {}) };
}

function savedAnswersPath(environment: NodeJS.ProcessEnv): string {
  return join(dirname(setupSelectionPath(environment)), "setup-answers.json");
}

/** Setup removes the selection once it saves complete answers, so one still there is newer, readable or not. */
export async function hasUnfinishedSelection(environment: NodeJS.ProcessEnv): Promise<boolean> {
  const found = await lstat(setupSelectionPath(environment))
    .catch((error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : { unreadable: error });
  return found !== undefined;
}
export const NEWER_SELECTION = "An unfinished setup choice is newer.";

/** Whether setup may write new answers over what is at the path: its owner's single plain file. */
export function replaceableAnswers(found: Readonly<{ isFile(): boolean; nlink: number; uid: number }>): boolean {
  return found.isFile() && found.nlink === 1 && (process.getuid === undefined || found.uid === process.getuid());
}

/** The saved answers as a selection that needs no question, refusing before any question a path setup could not replace. */
export async function readConfirmedSelection(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform,
  print: (line: string) => void): Promise<SetupSelection | undefined> {
  const path = savedAnswersPath(environment);
  const refused = `Cannot replace saved answers: ${path}`;
  const found = await lstat(path).catch((error: unknown) => {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(refused, { cause: error });
  });
  if (found === undefined) return undefined;
  if (!replaceableAnswers(found)) throw new Error(refused);
  // Windows cannot replace a file it may not read.
  if (platform === "win32" && found.size === 0) throw new Error(refused);
  if (platform === "win32") await readFile(path).catch((error: unknown) => { throw new Error(refused, { cause: error }); });
  if (!await hasUnfinishedSelection(environment)) return readSavedSetupSelection(environment, print);
  print(NEWER_SELECTION);
  return undefined;
}

export async function readSavedSetupSelection(environment: NodeJS.ProcessEnv, print: (line: string) => void, source?: "pending"): Promise<SetupSelection | undefined> {
  let path = "";
  try {
    path = setupSelectionPath(environment);
    // Setup removes the selection once it saves complete answers, so a later stop leaves only those.
    const raw = await readPrivateJson(path).catch(async (error: unknown) => {
      if (source === "pending" || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      path = savedAnswersPath(environment);
      return completeAnswersSelection(await readPrivateJson(path));
    });
    const selection = readSetupSelection(raw);
    if (selection.role === "member") selectionJoinDestination(selection.join!);
    return selection;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") print(`Cannot read saved answers: ${path}`);
    return undefined;
  }
}

function makeWindowsSelectionPrivate(path: string, directory: boolean, environment: NodeJS.ProcessEnv): void {
  if (environment.SystemRoot === undefined || !isAbsolute(environment.SystemRoot)) throw new Error("SystemRoot must be absolute.");
  const system = join(environment.SystemRoot, "System32");
  const identity = execFileSync(join(system, "whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  const sid = identity.match(/,"?(S-1-\d+(?:-\d+)+)"?\s*$/mu)?.[1];
  if (sid === undefined) throw new Error("Cannot identify the owner of saved answers.");
  execFileSync(join(system, "icacls.exe"), [path, "/reset"], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
  execFileSync(join(system, "icacls.exe"), [path, "/inheritance:r", "/grant:r", `*${sid}:${directory ? "(OI)(CI)" : ""}F`], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
}

export async function saveSetupSelection(selection: SetupSelection, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform): Promise<void> {
  const path = setupSelectionPath(environment);
  const folder = dirname(path);
  const created = await mkdir(folder, { recursive: true, mode: 0o700 });
  if (platform === "win32" && created !== undefined) {
    try { makeWindowsSelectionPrivate(folder, true, environment); }
    catch (error) { await rmdir(folder); throw error; }
  }
  const temporary = `${path}.${randomUUID()}.tmp`;
  const handle = await open(temporary, "wx", 0o600);
  try {
    if (platform === "win32") makeWindowsSelectionPrivate(temporary, false, environment);
    await handle.writeFile(`${JSON.stringify(readSetupSelection(selection), null, 2)}\n`);
    await handle.sync();
    await handle.close();
    await rename(temporary, path);
  } finally {
    await handle.close();
    await unlink(temporary).catch(error => { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; });
  }
}

export async function removeSavedSetupSelection(environment: NodeJS.ProcessEnv): Promise<void> {
  try { const path = setupSelectionPath(environment); if ((await lstat(path)).isFile()) await unlink(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
}

export async function askSelectionYesNo(prompt: Prompt, question: string, fallback: boolean, signal: AbortSignal): Promise<boolean> {
  for (;;) {
    signal.throwIfAborted();
    const answer = (await prompt(question, fallback ? "Y/n" : "y/N", signal)).trim().toLowerCase();
    signal.throwIfAborted();
    if (answer === "") return fallback;
    if (answer === "y" || answer === "yes") return true;
    if (answer === "n" || answer === "no") return false;
  }
}

function requireSelectionHostMode({ hostMode, role, modelGatewayMachine }: SetupSelection): void {
  if (hostMode === undefined) return;
  if (role !== "host" || (hostMode !== "local" && hostMode !== "web-address")) throw new Error("Invalid host mode.");
  if (hostMode === "local" && modelGatewayMachine !== null && modelGatewayMachine !== undefined) throw new Error("Local setup cannot use a gateway.");
}

export function readSetupSelection(raw: unknown): SetupSelection {
  if (raw === null || typeof raw !== "object") throw new Error("Invalid setup selection.");
  const value = raw as SetupSelection;
  const { hostMode } = value;
  requireSelectionHostMode(value);
  const modelGatewayMachine = hostMode === "local" ? null : value.modelGatewayMachine;
  if (Array.isArray(value.agents) && value.agents.length === 0) throw new Error("Choose at least one agent.");
  if ((value.role !== "host" && value.role !== "member") || typeof value.nodeId !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/u.test(value.nodeId)
    || !Array.isArray(value.agents) || value.agents.length === 0 || !value.agents.every(isSetupAgent)
    || new Set(value.agents).size !== value.agents.length
    || (modelGatewayMachine !== null && typeof modelGatewayMachine !== "string")
    || (value.join !== undefined && typeof value.join !== "string")) throw new Error("Invalid setup selection.");
  if (value.gatewayKinds !== undefined && !Array.isArray(value.gatewayKinds)) throw new Error("Invalid gateway selection.");
  const gatewayKinds: ModelBalancerId[] = value.gatewayKinds ?? (modelGatewayMachine === null ? [] : ["claude", "codex"]);
  if (!gatewayKinds.every(isGatewayKind)
    || new Set(gatewayKinds).size !== gatewayKinds.length
    || (value.role === "host" && (gatewayKinds.length === 0) !== (modelGatewayMachine === null))) throw new Error("Invalid gateway selection.");
  return { role: value.role, nodeId: value.nodeId, agents: [...value.agents], modelGatewayMachine,
    ...(hostMode === undefined ? {} : { hostMode }),
    ...(value.role === "host" ? { gatewayKinds: [...gatewayKinds] } : {}),
    ...(value.join === undefined ? {} : { join: value.join }) };
}

export function setupJoinPayload(destination: unknown): string {
  const data = Buffer.from(JSON.stringify({ version: 1, destination })).toString("base64url");
  return `${data}.${createHash("sha256").update(data).digest("hex")}`;
}

/** Returns the host's served destination for a host address, or undefined for a join line. */
export type JoinDetailsReader = (value: string, signal: AbortSignal) => Promise<unknown>;
/** A host address becomes the long join line, so everything after this reads one form. */
export async function resolveSetupJoin(value: string, read: JoinDetailsReader, signal: AbortSignal): Promise<string> {
  const destination = await read(value, signal);
  if (destination !== undefined) return setupJoinPayload(destination);
  // Every join line ends in its 64-character checksum; anything else was meant as an address.
  if (!/\.[a-f0-9]{64}$/u.test(value.trim())) throw new Error("Use the host's uplink hostname or its join line.");
  return value;
}

export function selectionJoinDestination(payload: string): { modelGatewayMachine: string | null } {
  const [data, checksum, extra] = payload.split(".");
  if (payload.length > 4096 || data === undefined || checksum === undefined || extra !== undefined
    || createHash("sha256").update(data).digest("hex") !== checksum) throw new Error("Invalid join payload.");
  const value = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as { version?: unknown; destination?: { modelGatewayMachine?: unknown } };
  const gateway = value.destination?.modelGatewayMachine;
  if (value.version !== 1 || (gateway !== null && typeof gateway !== "string")) throw new Error("Invalid join payload.");
  return { modelGatewayMachine: gateway };
}

function printSetupSelection(selection: SetupSelection, print: (line: string) => void): void {
  print(`Machine: ${selection.nodeId} (${selection.role})`);
  print(`Agents here: ${selection.agents.join(", ")}`);
  print(`Gateway machine: ${selection.modelGatewayMachine ?? "none"}`);
  const gatewayKinds = selection.gatewayKinds ?? (selection.modelGatewayMachine === null ? [] : ["claude", "codex"]);
  if (selection.role === "host") print(`Gateway agents: ${gatewayKinds.join(", ") || "none"}`);
  if (selection.join !== undefined) print(`Join payload: ${selection.join}`);
}

async function askGatewayKinds(ask: (question: string, fallback: string) => Promise<string>, offered: ModelBalancerId[], removable: boolean): Promise<ModelBalancerId[]> {
  const fallback = offered.join(", ") || "none";
  let question = "Which model gateways (claude, codex, gemini or none)?";
  for (;;) {
    const answer = await ask(question, fallback);
    if (answer === fallback) return [...offered];
    const names = answer.toLowerCase().split(/[\s,]+/u).filter(name => name !== "");
    if (names.length > 0 && names.every(isGatewayKind)) return Object.keys(GATEWAY_KINDS).filter(isGatewayKind).filter(kind => names.includes(kind));
    if (names.join() !== "none") continue;
    if (removable) return [];
    question = "An installed gateway can't be removed. Which ones (claude, codex or gemini)?";
  }
}

async function askGatewaySelection(ask: (question: string, fallback: string) => Promise<string>,
  nodeId: string, saved: SetupSelection | undefined, installed: InstalledGateways | undefined, unsaved: ModelBalancerId[]): Promise<Pick<SetupSelection, "gatewayKinds" | "modelGatewayMachine">> {
  const savedGateway = saved?.modelGatewayMachine ?? installed?.machine;
  const fallback = savedGateway === undefined || savedGateway === saved?.nodeId ? nodeId : savedGateway;
  const offered = saved?.gatewayKinds ?? installed?.kinds ?? unsaved;
  const gatewayKinds = await askGatewayKinds(ask, offered, installed === undefined || installed.kept === true);
  const modelGatewayMachine = gatewayKinds.length === 0 ? null : await ask("Gateway machine's node ID?", fallback);
  return { gatewayKinds, modelGatewayMachine };
}

function textAsker(prompt: Prompt, signal: AbortSignal): (question: string, fallback: string) => Promise<string> {
  return async (question, fallback) => {
    signal.throwIfAborted();
    const answer = (await prompt(question, fallback, signal)).trim();
    signal.throwIfAborted();
    return answer === "" ? fallback : answer;
  };
}

/**
 * A saved host's selection with only the gateway questions asked (`cairn setup --add-gateway`); undefined when the answer is none.
 * `current` holds answers already given in this run, offered again as defaults.
 */
export async function askAddedGateway(prompt: Prompt, signal: AbortSignal, saved: Pick<SetupSelection, "nodeId" | "agents">,
  current?: Pick<SetupSelection, "gatewayKinds" | "modelGatewayMachine">, installed?: InstalledGateways): Promise<SetupSelection | undefined> {
  const gateway = await askGatewaySelection(textAsker(prompt, signal), saved.nodeId, current === undefined ? undefined : { ...current, role: "host", nodeId: saved.nodeId, agents: saved.agents }, installed,
    Object.keys(GATEWAY_KINDS).filter(isGatewayKind));
  return gateway.modelGatewayMachine === null ? undefined : readSetupSelection({ role: "host", nodeId: saved.nodeId, agents: saved.agents, ...gateway });
}

async function askAgents(prompt: Prompt, signal: AbortSignal, saved: SetupSelection | undefined, readAbsentAgents: AbsentAgentsReader | undefined): Promise<SetupAgent[]> {
  const absent: AbsentAgents = saved === undefined ? await readAbsentAgents?.() ?? {} : {};
  const agents: SetupAgent[] = [];
  for (const agent of setupAgents) {
    const question = `Use ${SETUP_AGENTS[agent].name} here?${absent[agent] === undefined ? "" : ` (${absent[agent]})`}`;
    if (await askSelectionYesNo(prompt, question, saved?.agents.includes(agent) ?? absent[agent] === undefined, signal)) agents.push(agent);
  }
  if (agents.length === 0 && setupAgents.every(agent => absent[agent] !== undefined)) requireOneAgent(absent);
  return agents;
}

async function askHostMode(ask: ReturnType<typeof textAsker>, fallback: SetupSelection["hostMode"]): Promise<"local" | "web-address"> {
  for (;;) {
    const answer = await ask("Where will you use Cairn? (1. Only on this computer, 2. With a web address)", fallback === "web-address" ? "2" : "1");
    if (answer === "1") return "local";
    if (answer === "2") return "web-address";
  }
}

async function askRole(ask: ReturnType<typeof textAsker>, hostMode: SetupSelection["hostMode"], previous: SetupSelection | undefined): Promise<SetupSelection["role"]> {
  if (hostMode === undefined) return "member";
  if (hostMode === "local") return "host";
  const answer = await ask("Host or member?", previous?.role ?? "host");
  if (answer === "host") return answer;
  if (answer === "member" || answer === "fleet") return "member";
  throw new Error("Choose host or member.");
}

async function askMemberJoin(ask: ReturnType<typeof textAsker>, fallback: string, readJoin: JoinDetailsReader | undefined, signal: AbortSignal): Promise<string> {
  const typed = await ask("Host's uplink address or join line?", fallback);
  return readJoin === undefined ? typed : resolveSetupJoin(typed, readJoin, signal);
}

export async function askSetupSelection(prompt: Prompt, defaultNodeId: string, signal: AbortSignal,
  joined?: { modelGatewayMachine: string | null }, previous?: SetupSelection, join?: string, print?: (line: string) => void,
  readJoin?: JoinDetailsReader, installed?: InstalledGateways, readAbsentAgents?: AbsentAgentsReader, installedHostMode?: SetupSelection["hostMode"]): Promise<SetupSelection> {
  if (print !== undefined && previous !== undefined && (join === undefined || join === previous.join)) {
    printSetupSelection(previous, print);
    if (await askSelectionYesNo(prompt, "Use these answers?", true, signal)) return readSetupSelection(previous);
  }
  const ask = textAsker(prompt, signal);
  const defaultMode = previous?.role === "member" ? "web-address" : previous?.hostMode ?? installedHostMode;
  const hostMode = joined !== undefined || join !== undefined ? undefined : await askHostMode(ask, defaultMode);
  const role = await askRole(ask, hostMode, previous);
  const saved = previous?.role === role ? previous : undefined;
  const nodeId = await ask("Node ID (permanent)?", saved?.nodeId ?? defaultNodeId);
  const agents = await askAgents(prompt, signal, saved, readAbsentAgents);
  if (role === "member") {
    const payload = join ?? (joined === undefined ? await askMemberJoin(ask, saved?.join ?? "", readJoin, signal) : undefined);
    const destination = joined ?? selectionJoinDestination(payload!);
    return readSetupSelection({ role: "member", nodeId, agents, modelGatewayMachine: destination.modelGatewayMachine, ...(payload === undefined ? {} : { join: payload }) });
  }
  if (hostMode === "local") return readSetupSelection({ role: "host", nodeId, agents, hostMode });
  return readSetupSelection({ role: "host", nodeId, agents, hostMode, ...await askGatewaySelection(ask, nodeId, saved?.hostMode === "local" ? undefined : saved, installed, []) });
}
