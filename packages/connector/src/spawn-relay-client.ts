import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, open, realpath } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { dirname, isAbsolute, resolve } from "node:path";
import { MAX_LANE_ATTEMPTS_REPLY_BYTES, parseAgentRestartsResult, githubTokenResultSchema, laneAttemptsResultSchema, type AgentRestartsResult, type SpawnRelayReply } from "@cairn/contract/fleet";
import { parseMachineCredential } from "@cairn/contract/machine-credential";
import { inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity, withNativeFileHelper } from "@cairn/host-service/native-file";
import { authenticateLocalServer, deriveLaneStartKey, readLocalLine } from "./local-socket.ts";

export const LANE_CANARY_NAME = "cairn-lane-canary";
export const LANE_CANARY_FOLDER = `.${LANE_CANARY_NAME}`;
export type StartOnlyReply = Extract<SpawnRelayReply, { outcome: "start-only" }>;

export function startOnlyFailure(stage: string, code: string, dispatch = "not dispatched"): StartOnlyReply {
  return { relay: 1, outcome: "start-only", ok: false, closed: dispatch === "not dispatched", stage, code, dispatch,
    ...(code === "start-only-unsupported" ? { message: "Upgrade Cairn on the host" } : {}) };
}
export const SPAWN_READINESS_REQUEST = "spawn.readiness";
export type SpawnReadiness = Readonly<{ ready: true } | { ready: false; reason: string }>;

export async function withSpawnRelayConnection<Result>(
  socketPath: string, key: Buffer, signal: AbortSignal, use: (socket: Socket) => Promise<Result>,
): Promise<Result> {
  signal.throwIfAborted();
  const socket = connect(socketPath);
  socket.on("error", () => undefined);
  try {
    await once(socket, "connect", { signal });
    await authenticateLocalServer(socket, key, signal);
    signal.throwIfAborted();
    return await use(socket);
  } finally { socket.destroy(); }
}

async function requirePrivateRelayPath(path: string, kind: "directory" | "file"): Promise<void> {
  const entry = await lstat(path);
  const privatePath = process.platform === "win32"
    ? isPrivateNativeReading(await inspectNativeFile(path, kind), path)
    : await realpath(path) === path && entry.uid === process.getuid?.() && (entry.mode & 0o777) === (kind === "file" ? 0o600 : 0o700);
  if (!isAbsolute(path) || resolve(path) !== path || entry.isSymbolicLink() || !privatePath || (kind === "file" ? !entry.isFile() : !entry.isDirectory())) throw new Error("spawn-relay-private-path-required");
}

type SpawnRelayIdentity = {
  credential: ReturnType<typeof parseMachineCredential>; key: Buffer;
};

export function loadSpawnRelayKey(credentialPath: string, stateRoot: string): Promise<Buffer>;
export function loadSpawnRelayKey(credentialPath: string, stateRoot: string, options: { includeCredential: true }): Promise<SpawnRelayIdentity>;
export async function loadSpawnRelayKey(
  credentialPath: string, stateRoot: string, options?: { includeCredential: true },
): Promise<Buffer | SpawnRelayIdentity> {
  return withNativeFileHelper(() => readSpawnRelayIdentity(credentialPath, stateRoot, options));
}

/** The same checks in the PowerShell session that is open anyway, so a question in passing starts none of its own. */
export async function loadSpawnRelayKeyInOpenSession(credentialPath: string, stateRoot: string): Promise<Buffer> {
  const identity = await readSpawnRelayIdentity(credentialPath, stateRoot);
  return "key" in identity ? identity.key : identity;
}

async function readSpawnRelayIdentity(credentialPath: string, stateRoot: string, options?: { includeCredential: true }) {
  for (const [path, kind] of [[stateRoot, "directory"], [dirname(credentialPath), "directory"], [credentialPath, "file"]] as const) await requirePrivateRelayPath(path, kind);
  const handle = await open(credentialPath, constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK));
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw new Error("spawn-relay-private-path-required");
    if (process.platform === "win32" && !isPrivateNativeReading(await inspectNativeFile(credentialPath, "file"), credentialPath, nativeHandleIdentity(before))) throw new Error("spawn-relay-private-path-required");
    if (process.platform !== "win32" && (before.uid !== BigInt(process.getuid!()) || (before.mode & 0o777n) !== 0o600n)) throw new Error("spawn-relay-private-path-required");
    const text = await handle.readFile("utf8");
    for (const after of [await handle.stat({ bigint: true }), await lstat(credentialPath, { bigint: true })]) {
      if (before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeNs !== after.mtimeNs) throw new Error("spawn-relay-credential-changed");
    }
    if (process.platform === "win32" && !isPrivateNativeReading(await inspectNativeFile(credentialPath, "file"), credentialPath, nativeHandleIdentity(before))) throw new Error("spawn-relay-private-path-required");
    try {
      const credential = parseMachineCredential(JSON.parse(text) as unknown);
      const key = deriveLaneStartKey(credential.secret);
      return options?.includeCredential === true ? { credential, key } : key;
    }
    catch { throw new Error("spawn-relay-credential-invalid"); }
  } finally { await handle.close(); }
}

export const GITHUB_TOKEN_LINK_DOWN = "github-token-link-down";
export const GITHUB_TOKEN_LINK_UP = "github-token-link-up";

export class GitHubHostLinkDownError extends Error {
  public constructor(options?: ErrorOptions) { super("This computer's link to the host is down. Try again.", options); }
}

export async function readGitHubTokenViaRelay(socketPath: string, key: Buffer, owner: string, signal: AbortSignal, deadlineAt?: number) {
  return withSpawnRelayConnection(socketPath, key, signal, async socket => {
    socket.write(`${JSON.stringify({ githubOwner: owner, deadlineAt })}\n`);
    let linkDown = false;
    const consumeInterim = deadlineAt === undefined ? undefined : (line: string): boolean => {
      if (line !== GITHUB_TOKEN_LINK_DOWN && line !== GITHUB_TOKEN_LINK_UP) return false;
      linkDown = line === GITHUB_TOKEN_LINK_DOWN;
      return true;
    };
    const line = await readLocalLine(socket, 1024, signal, consumeInterim).catch((error: unknown) => {
      if (signal.aborted && linkDown) throw new GitHubHostLinkDownError({ cause: error });
      throw error;
    });
    const result = githubTokenResultSchema.parse(JSON.parse(line));
    if (result.kind === "unavailable" && linkDown) throw new GitHubHostLinkDownError();
    return result;
  });
}

export async function requestSpawnReadiness(socketPath: string, key: Buffer, signal: AbortSignal): Promise<SpawnReadiness> {
  return withSpawnRelayConnection(socketPath, key, signal, async socket => {
    socket.write(`${JSON.stringify({ type: SPAWN_READINESS_REQUEST })}\n`);
    const reply: unknown = JSON.parse(await readLocalLine(socket, 1_024, signal));
    if (typeof reply === "object" && reply !== null && "ready" in reply) {
      if (reply.ready === true) return { ready: true };
      if (reply.ready === false && "reason" in reply && typeof reply.reason === "string" && reply.reason.trim()) {
        return { ready: false, reason: reply.reason };
      }
    }
    throw new Error("Invalid spawn readiness reply");
  });
}

export async function requestLaneAttemptPage(socketPath: string, key: Buffer, after: number, signal: AbortSignal) {
  return withSpawnRelayConnection(socketPath, key, signal, async socket => {
    socket.write(`${JSON.stringify({ type: "lane-attempts.read", after })}\n`);
    return laneAttemptsResultSchema.parse(JSON.parse(await readLocalLine(socket, MAX_LANE_ATTEMPTS_REPLY_BYTES, signal)));
  });
}

export const AGENT_RESTARTS_REQUEST = "agent.restarts";
/** A list entry is a few hundred bytes, so this holds far more agents than one machine runs. */
const MAX_AGENT_RESTARTS_REPLY_BYTES = 1_048_576;

export type LocalAgentRestarts = Readonly<
  /** "off" is an answer too: this connector starts nothing after a restart. */
  | { state: "answered"; result: AgentRestartsResult }
  | { state: "waiting" }
  | { state: "no-answer"; reason: string }>;

/** This machine's not-back list with its reasons, asked of its own connector. Never throws. */
export async function askAgentRestarts(socketPath: string, key: Buffer, signal: AbortSignal): Promise<LocalAgentRestarts> {
  try {
    return await withSpawnRelayConnection(socketPath, key, signal, async (socket): Promise<LocalAgentRestarts> => {
      socket.write(`${JSON.stringify({ type: AGENT_RESTARTS_REQUEST })}\n`);
      const reply: unknown = JSON.parse(await readLocalLine(socket, MAX_AGENT_RESTARTS_REPLY_BYTES, signal));
      // A connector that could not read its list says why.
      if (typeof reply === "object" && reply !== null && "error" in reply) return { state: "no-answer", reason: String(reply.error) };
      const result = parseAgentRestartsResult(reply);
      return result.state === "waiting" ? { state: "waiting" } : { state: "answered", result };
    });
  } catch (error) {
    return { state: "no-answer", reason: error instanceof Error ? error.message : String(error) };
  }
}
