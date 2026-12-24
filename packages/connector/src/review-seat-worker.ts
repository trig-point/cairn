import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { basename, delimiter, dirname, join, sep } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { GITHUB_HOST, loadConfig, MAXIMUM_TIMER_DELAY_MILLISECONDS, scheduledReviewRepositorySchema } from "@cairn/contract/config";
import { darwinProcessProbeArguments, parseDarwinProcessProbe } from "@cairn/host-service";
import {
  COMMITTED_VIEW_DIRECTORY, DRAIN_MS, DRAIN_PROBE_MS, fetchPinnedReview, isReviewSeatWorkspaceName, launchSignedInReviewSeat, type RemoteReviewSeatInput,
  preparationGroupGone, privateCredentialDirectory, privateReviewFile, REVIEW_SEAT_SCRATCH_PREFIX, REVIEW_SEAT_SLOT,
  REVIEW_SEAT_WORKSPACE_PREFIX, VIEW_GROUP_DIRECTORY, verifyCredentialAncestors, viewProgram,
  resolveReviewExecutable, ReviewFetchRefusal, reviewBootIdentity, reviewDigest, reviewProcessIdentity, setViewDirectories,
  stopReviewGroup, trustedSeatPath, type PinnedReviewFetch, type SeatProcessGate, type SignedInReviewResult,
} from "@cairn/critic-harness";
import { acquireNodeLock, NodeLockUnavailableError } from "./actions/node-lock.ts";
import { writeFileDurably } from "./durable-write.ts";
import { relayGitEnvironment } from "./github-relay-git.ts";
import { GatewayLaunchRoute } from "./model-gateway/launch-route.ts";
import { resolveCodexHome } from "./transcript/codex/app-server.ts";

const preparingPrefix = ".preparing-";
const drainedPrefix = ".drained-";
const nodeProgram = realpathSync.native(process.execPath);
type Request = Omit<PinnedReviewFetch, "remote" | "checkoutDeadlineAt"> & {
  requestId: string; seatId: string; repository: string; deadlineAt: number; prompt: string;
};
type Group = { pid: number; birth: string };
type ViewGroup = Group & { operatorRulesDigest: string };
type Intent = { boot: string; expiresAt: number; groups: Group[]; workspace?: string };
type Lease = Awaited<ReturnType<GatewayLaunchRoute["openReviewCodexRoute"]>>;
type Reply = { refusal: string } | (SignedInReviewResult & { operatorRulesDigest?: string });
const safeId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/u;
const roundName = (request: Request) => `${request.requestId}.${request.seatId}`;
const validRoundName = (name: string) => name.split(".").length === 2 && name.split(".").every(part => safeId.test(part));
const isGroup = (group: Group) => group && Number.isSafeInteger(group.pid) && group.pid > 1 &&
  typeof group.birth === "string" && /^(?:darwin:\d+:\d+|linux:\d+)$/u.test(group.birth);
const validOid = (value: unknown) => typeof value === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value);

function readPrivateJson(path: string): unknown {
  privateReviewFile(path);
  return JSON.parse(readFileSync(path, "utf8")) as unknown;
}

function readIntent(directory: string): Intent {
  const intent = readPrivateJson(join(directory, "intent.json")) as Intent;
  if (!intent || typeof intent.boot !== "string" || !Number.isSafeInteger(intent.expiresAt) ||
      !Array.isArray(intent.groups) || !intent.groups.every(isGroup) ||
      (intent.workspace !== undefined && (typeof intent.workspace !== "string" ||
        dirname(intent.workspace) !== workspaceParent() || !isReviewSeatWorkspaceName(basename(intent.workspace))))) {
    throw new Error("Review intent is invalid");
  }
  return intent;
}

function workspaceParent(): string {
  // The daemon and the local CLI can inherit different TMPDIR values.
  const parent = realpathSync.native("/tmp");
  verifyCredentialAncestors(parent);
  return parent;
}

function readViewGroups(directory: string): ViewGroup[] {
  if (!lstatSync(directory, { throwIfNoEntry: false })) return [];
  privateCredentialDirectory(directory);
  const registered = join(directory, VIEW_GROUP_DIRECTORY);
  if (!lstatSync(registered, { throwIfNoEntry: false })) return [];
  privateCredentialDirectory(registered);
  return readdirSync(registered).filter(name => !/^\d+\.pending$/u.test(name)).map(name => {
    const group = readPrivateJson(join(registered, name)) as ViewGroup;
    if (!isGroup(group) || name !== `${group.pid}.json` || !/^[a-f0-9]{64}$/u.test(group.operatorRulesDigest)) {
      throw new Error("Review view registration is invalid");
    }
    return group;
  });
}

function lockSlot(stateRoot: string, compromised: () => void) {
  return acquireNodeLock({ stateRoot, nodeId: REVIEW_SEAT_SLOT, onCompromised: compromised });
}

function openSlot(stateRoot: string): string {
  mkdirSync(stateRoot, { mode: 0o700, recursive: true });
  const root = join(realpathSync.native(stateRoot), REVIEW_SEAT_SLOT);
  mkdirSync(root, { mode: 0o700, recursive: true });
  privateCredentialDirectory(root);
  return root;
}

function removeRound(directory: string): void {
  for (const child of readdirSync(directory, { withFileTypes: true })) {
    if (child.isDirectory() && child.name.startsWith(REVIEW_SEAT_SCRATCH_PREFIX)) {
      setViewDirectories(join(directory, child.name, COMMITTED_VIEW_DIRECTORY), 0o700);
    }
  }
  rmSync(directory, { recursive: true });
}

function syncDirectory(directory: string): void {
  const handle = openSync(directory, "r");
  try { fsyncSync(handle); } finally { closeSync(handle); }
}

function clearRound(root: string, directory: string, intent: Intent): void {
  if (intent.workspace && lstatSync(intent.workspace, { throwIfNoEntry: false })) {
    privateCredentialDirectory(intent.workspace);
    removeRound(intent.workspace);
  }
  // A restart can finish an interrupted deletion without rechecking groups that were already drained.
  const cleared = join(root, drainedPrefix + basename(directory));
  renameSync(directory, cleared);
  syncDirectory(root);
  removeRound(cleared);
}

async function drainGroup({ pid, birth }: Group): Promise<boolean> {
  if (preparationGroupGone(pid)) return true;
  const identity = reviewProcessIdentity(pid);
  if (identity !== birth && identity !== "dead") return preparationGroupGone(pid);
  const stopAt = performance.now() + DRAIN_MS;
  const cancel = stopReviewGroup(pid);
  try {
    while (!preparationGroupGone(pid)) {
      if (performance.now() >= stopAt) return false;
      await delay(DRAIN_PROBE_MS);
    }
    return true;
  } finally { cancel(); }
}

function isViewLaunch(argv: string[], directory: string): boolean {
  const program = argv[1];
  const view = argv[2];
  const scratch = typeof view === "string" ? dirname(view) : undefined;
  return program === viewProgram && typeof view === "string" && scratch !== undefined &&
    dirname(scratch) === directory && basename(scratch).startsWith(REVIEW_SEAT_SCRATCH_PREFIX) &&
    basename(view) === COMMITTED_VIEW_DIRECTORY;
}

function readViewProcess(pid: number, timeout: number, directory: string): Group | undefined {
  if (process.platform === "darwin") {
    const identity = parseDarwinProcessProbe(execFileSync("/usr/bin/ruby", darwinProcessProbeArguments(pid, "argv"), {
      env: {}, encoding: "utf8", timeout, killSignal: "SIGKILL", windowsHide: true,
    }));
    if (!identity?.argv) throw new Error("Review view identity unavailable");
    if (!identity.dead && identity.uid === process.getuid?.() && identity.program === nodeProgram && isViewLaunch(identity.argv, directory)) {
      return { pid, birth: identity.birth };
    }
  } else {
    const birth = reviewProcessIdentity(pid, timeout);
    if (birth === "unknown") throw new Error("Review view identity unavailable");
    if (birth !== "dead" && realpathSync.native(`/proc/${pid}/exe`) === nodeProgram &&
        isViewLaunch(readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0"), directory)) return { pid, birth };
  }
  return undefined;
}

function startingViewGroups(directory: string): Group[] {
  const stopAt = performance.now() + DRAIN_MS;
  const timeLeft = () => Math.max(1, Math.floor(stopAt - performance.now()));
  const rows = execFileSync("/bin/ps", ["-axww", "-o", "pid=,pgid=,uid=,command="], {
    env: { LC_ALL: "C" }, encoding: "utf8", timeout: timeLeft(), killSignal: "SIGKILL", windowsHide: true,
  });
  if (!rows.trim()) throw new Error("Review group census unavailable");
  return rows.split("\n").flatMap(row => {
    if (!row.includes(viewProgram) || !row.includes(directory + sep)) return [];
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s/u.exec(row);
    if (match?.[1] !== match?.[2] || Number(match?.[3]) !== process.getuid?.()) return [];
    const pid = Number(match?.[1]);
    if (preparationGroupGone(pid)) return [];
    try {
      const group = readViewProcess(pid, timeLeft(), directory);
      return group ? [group] : [];
    } catch (error) {
      if (!preparationGroupGone(pid)) throw error;
      return [];
    }
  });
}

async function drainRound(directory: string, intent: Intent): Promise<ViewGroup[] | undefined> {
  if (intent.boot !== reviewBootIdentity()) return [];
  const workspace = intent.workspace ?? directory;
  if (!(await Promise.all(intent.groups.map(drainGroup))).every(Boolean)) return undefined;
  // Codex can exit before the view server reaches its registration code.
  const groups = new Map([...startingViewGroups(workspace), ...readViewGroups(workspace)].map(group => [group.pid, group]));
  const viewsGone = (await Promise.all([...groups.values()].map(drainGroup))).every(Boolean);
  if (!viewsGone || startingViewGroups(workspace).length) return undefined;
  return readViewGroups(workspace);
}

export async function sweepReviewSeatWorker(stateRoot: string): Promise<boolean> {
  const root = openSlot(stateRoot);
  let compromised = false;
  const lock = await lockSlot(root, () => { compromised = true; });
  try {
    const directories = readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory());
    for (const entry of directories) {
      if (compromised) return false;
      const directory = join(root, entry.name);
      const cleanup = [preparingPrefix, drainedPrefix].find(prefix => entry.name.startsWith(prefix));
      if (!validRoundName(cleanup ? entry.name.slice(cleanup.length) : entry.name)) return false;
      if (cleanup) removeRound(directory);
      else {
        const intent = readIntent(directory);
        if (!(await drainRound(directory, intent)) || compromised) return false;
        clearRound(root, directory, intent);
      }
    }
    return true;
  } finally { await lock.release(); }
}

export async function runReviewSeatWorker(stateRoot: string, request: Request, openRoute: () => Promise<Lease>,
  stop: AbortSignal, codexHome = resolveCodexHome(undefined, process.env, homedir()).path): Promise<Reply> {
  const remaining = request?.deadlineAt - Date.now();
  if (typeof request?.requestId !== "string" || !safeId.test(request.requestId) ||
      typeof request.seatId !== "string" || !safeId.test(request.seatId) ||
      !scheduledReviewRepositorySchema.safeParse(request?.repository).success || !Number.isSafeInteger(request.pr) || request.pr <= 0 ||
      !validOid(request.head) || !validOid(request.baseTip) || !validOid(request.mergeBase) ||
      typeof request.baseBranch !== "string" || !request.baseBranch || typeof request.prompt !== "string" || !request.prompt.trim() ||
      !Number.isSafeInteger(request.deadlineAt) || !Number.isSafeInteger(remaining) || remaining < 1 || remaining >= MAXIMUM_TIMER_DELAY_MILLISECONDS) {
    return { refusal: "invalid-request" };
  }
  const controller = new AbortController();
  const signal = AbortSignal.any([stop, controller.signal, AbortSignal.timeout(remaining)]);
  const root = openSlot(stateRoot);
  const lock = await lockSlot(root, () => controller.abort()).catch((error: unknown) => {
    if (error instanceof NodeLockUnavailableError) return undefined;
    throw error;
  });
  if (!lock) return { refusal: "worker-busy" };
  const directory = join(root, roundName(request));
  const staging = join(root, preparingPrefix + roundName(request));
  let staged = false;
  let prepared = false;
  let rulesDigest: string | undefined;
  let release: (() => void) | undefined;
  let reply: Reply;
  const intent: Intent = { boot: "", expiresAt: request.deadlineAt + DRAIN_MS, groups: [] };
  const persist = (target = directory) => {
    if (!writeFileDurably(join(target, "intent.json"), JSON.stringify(intent), 0o600).written) throw new Error("Review intent write failed");
  };
  const gate: SeatProcessGate = async <Result>(start: (record: (pid: number | undefined) => void) => Result): Promise<Awaited<Result>> => {
    let group: Group | undefined;
    try {
      return await start(pid => {
        if (pid === undefined) return;
        const birth = reviewProcessIdentity(pid);
        if (birth === "unknown" || birth === "dead") throw new Error("Review process identity unavailable");
        group = { pid, birth };
        intent.groups.push(group);
        persist();
      });
    } finally {
      if (group && preparationGroupGone(group.pid)) {
        intent.groups.splice(intent.groups.indexOf(group), 1);
        persist();
      }
    }
  };
  const run = async (): Promise<Reply> => {
    if (readdirSync(root, { withFileTypes: true }).some(entry => entry.isDirectory())) return { refusal: "drain-unverified" };
    signal.throwIfAborted();
    intent.boot = reviewBootIdentity();
    const workspace = join(workspaceParent(), REVIEW_SEAT_WORKSPACE_PREFIX + randomUUID());
    intent.workspace = workspace;
    mkdirSync(staging, { mode: 0o700 });
    staged = true;
    persist(staging);
    renameSync(staging, directory);
    prepared = true;
    syncDirectory(root);
    mkdirSync(workspace, { mode: 0o700 });
    mkdirSync(join(workspace, VIEW_GROUP_DIRECTORY), { mode: 0o700 });
    const qualified = await openRoute();
    if ("refusal" in qualified) return qualified;
    release = qualified.release;
    const paths = trustedSeatPath(directory, process.env.PATH);
    const git = resolveReviewExecutable(directory, paths, "git");
    if (!git) return { refusal: "git-unavailable" };
    const fetchEnv = relayGitEnvironment({ HOME: homedir() }, [
      [`credential.https://${GITHUB_HOST}.helper`, "!gh auth git-credential"], ["credential.interactive", "false"],
      ["http.followRedirects", "false"], ["protocol.allow", "never"], ["protocol.https.allow", "always"],
    ]);
    const round = await fetchPinnedReview({ ...request, remote: `https://${GITHUB_HOST}/${request.repository}.git`,
      checkoutDeadlineAt: request.deadlineAt }, directory, git, paths.join(delimiter), fetchEnv, signal, gate, () => undefined);
    const operatorRules = readFileSync(join(codexHome, "AGENTS.md"), "utf8");
    if (!operatorRules.trim()) return { refusal: "operator-rules-unavailable" };
    rulesDigest = reviewDigest(operatorRules);
    const seat: RemoteReviewSeatInput = { kind: "codex", repo: round.checkout, head: request.head, baseRef: round.baseRef,
      gateway: { route: qualified.route, roundDirectory: workspace }, prompt: request.prompt, operatorRules,
      signal, timeoutMs: Math.max(1, request.deadlineAt - Date.now()), preparationGate: gate, processGate: gate };
    const result = await launchSignedInReviewSeat(seat);
    return result;
  };
  try { reply = await run(); }
  catch (error) {
    reply = { refusal: error instanceof ReviewFetchRefusal ? error.message : signal.aborted ? "seat-stopped" : "worker-failed" };
  }
  try {
    if (!prepared) {
      if (staged) removeRound(staging);
      return reply;
    }
    const views = await drainRound(directory, intent).catch(() => undefined);
    if (!views || controller.signal.aborted) return { refusal: "drain-unverified" };
    clearRound(root, directory, intent);
    if (signal.aborted) return { refusal: "seat-stopped" };
    if (!("outcome" in reply)) return reply;
    const servedDigest = views[0]?.operatorRulesDigest;
    const rulesVerified = servedDigest !== undefined && servedDigest === rulesDigest &&
      views.every(group => group.operatorRulesDigest === servedDigest);
    if (!rulesVerified && (reply.outcome.status === "reviewed" || reply.outcome.status === "under_delivered")) {
      return { refusal: "operator-rules-unverified" };
    }
    return { ...reply, ...(rulesVerified && { operatorRulesDigest: servedDigest }) };
  } catch {
    return { refusal: "drain-unverified" };
  } finally {
    release?.();
    await lock.release();
  }
}

async function localEntry(): Promise<Reply> {
  const config = (await loadConfig()).connector;
  const gateway = config?.modelGateway;
  if (!config || !gateway?.codex) return { refusal: "gateway-unqualified" };
  const request = JSON.parse(readFileSync(0, "utf8")) as Request;
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel).once("SIGTERM", cancel);
  try {
    const route = new GatewayLaunchRoute({ ports: { codex: gateway.codex.port }, clientKeyPath: gateway.clientKeyPath,
      routeDirectory: join(config.paths.stateRoot, REVIEW_SEAT_SLOT) });
    const codexHome = resolveCodexHome(config.transcript.codexHome, process.env, homedir()).path;
    return await runReviewSeatWorker(config.paths.stateRoot, request, () => route.openReviewCodexRoute(gateway.mode), controller.signal, codexHome);
  } finally { process.off("SIGINT", cancel).off("SIGTERM", cancel); }
}

function isEntryPoint(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync.native(process.argv[1]) === realpathSync.native(fileURLToPath(import.meta.url));
  } catch { return false; }
}

if (isEntryPoint()) {
  const reply = await localEntry().catch(() => ({ refusal: "worker-failed" }));
  process.stdout.write(JSON.stringify(reply) + "\n");
  if ("refusal" in reply) process.exitCode = 1;
}
