import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { teamClaudeVerdict, type KeyVerdict } from "@cairn/connector";
import { ConfigPublicationError, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { findGatewayPin, isPaidKeyAccount, isPlaceholderAccount, MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_STOP_SECONDS } from "@cairn/contract/fleet";
import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { clientKeyPath } from "./fleet-model-gateway.ts";
import { configuredGatewayClientKeyPath } from "./gateway-docker-endpoint.ts";
import type { GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { NETWORK_CHECK_MILLISECONDS, newContainerNetworkProblem } from "./gateway-network-check.ts";
import { readInstallRecord, writeInstallRecord } from "./host-install-record.ts";
import { bindInstallProgress, installWait, type InstallProgress } from "./install-progress.ts";
import { markInstallReceipt, receiptSite } from "./install-receipt-writes.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import {
  buildPlan, confirmLogin, createContainerArguments, inspectContainer, inspectContainerById, inspectImageSettings,
  normalizePublicCertificateBundle, onPin, readTeamClaudeCa, recordingDockerAdapter, STOP_SIGNALS, TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS, terminalLoginPrompt, verifyPinnedImageDigest,
  type ContainerPlan,
} from "./model-gateway-install.ts";
import { GATEWAY_LOGIN_COMMAND, GATEWAY_MOVE_LABEL, gatewayMoveKind, gatewayMoveOpen, previousGatewayName, type GatewayMove, type GatewayMoveAccount, type ModelGatewayContainerRecord, type UpdatableGatewayKind } from "./model-gateway-record.ts";
import type { DockerCommandResult, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { createWindowsConfigWriteOperations } from "./windows-private-publication.ts";

const DRAIN_LIMIT_MILLISECONDS = 120_000;
const DRAIN_POLL_MILLISECONDS = 2_000;
const STOP_POLL_MILLISECONDS = 1_000;
const STOP_KILL_MARGIN_MILLISECONDS = 5_000;
const STOP_GRACE_SECONDS = MODEL_GATEWAY_STOP_SECONDS.claude;
const KEY_LIMIT_MILLISECONDS = 10_000;
const KEY_POLL_MILLISECONDS = 500;
/** One Docker call after the pull; a stop may take its whole grace. */
const DOCKER_LIMIT_MILLISECONDS = STOP_GRACE_SECONDS * 1000 + 30_000;
const CHECK_MILLISECONDS = TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS + 2 * KEY_LIMIT_MILLISECONDS;
/** Network check, pre-check, drain, stop, new check, then rollback stop, old answer and old check. */
const CLAUDE_LONGEST_MINUTES = Math.ceil((NETWORK_CHECK_MILLISECONDS + CHECK_MILLISECONDS + DRAIN_LIMIT_MILLISECONDS + STOP_GRACE_SECONDS * 1000
  + CHECK_MILLISECONDS + STOP_GRACE_SECONDS * 1000 + STOP_KILL_MARGIN_MILLISECONDS + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS + CHECK_MILLISECONDS) / 60_000);

// Runs inside the container, where TeamClaude asks for no key.
const TEAMCLAUDE_CONTROL_SCRIPT = String.raw`
const operation = process.argv[1];
(async () => {
  const reply = await fetch("http://127.0.0.1:3456/teamclaude/" + operation, { method: operation === "status" ? "GET" : "POST", signal: AbortSignal.timeout(10000) });
  const body = await reply.json();
  if (operation !== "status") return process.stdout.write(JSON.stringify({ ok: reply.ok && body.ok === true }));
  if (!reply.ok || !Array.isArray(body.accounts)) process.exit(2);
  process.stdout.write(JSON.stringify({ draining: body.drain?.draining, inFlight: body.drain?.inFlight,
    accounts: body.accounts.map((account) => ({ name: String(account.name), state: String(account.status), type: String(account["type"]), disabled: account.disabled === true })) }));
})().catch(() => process.exit(2));
`;

/** `accounts` is every row, and what a move compares; `own` leaves out the placeholder and paid keys, for the printed number. */
type TeamClaudeStatus = Readonly<{ draining?: boolean; inFlight?: number; accounts: readonly GatewayMoveAccount[]; own: readonly GatewayMoveAccount[] }>;
type GatewayKeyProbe = (port: number, key: string, timeoutMilliseconds: number) => Promise<KeyVerdict>;
type PinPair = Readonly<{ reference: string; repoDigest: string }>;

export type GatewayUpdateContext = Readonly<{
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  print: (line: string) => void;
  adapter: ModelGatewayDockerAdapter;
  stdinIsTerminal?: boolean;
  loginPrompt?: (question: string, signal?: AbortSignal) => Promise<string>;
  clock?: AdmissionClock;
  progress?: InstallProgress;
  probeKey?: GatewayKeyProbe;
  writeOperations?: ConfigWriteOperations;
}>;

type GatewayUpdateKind = Readonly<{
  id: UpdatableGatewayKind;
  name: string;
  command: string;
  loginCommand: string;
  requestsRefused: string;
  stopGraceSeconds: number;
  longestMinutes: number;
  backupHint: (dockerCommand: string, server: ModelGatewayContainerRecord, from: string) => string;
  imageOf: (pin: PinPair) => string;
  containerPlan: (run: MoveRun, image: string) => ContainerPlan;
  createArguments: (plan: ContainerPlan, oldId: string) => readonly string[];
  settle: (run: MoveRun, oldId: string) => Promise<void>;
  state: (run: MoveRun, oldId: string, targetImage: string) => Promise<Pick<GatewayMove, "accounts" | "keyRequired">>;
  check: (run: MoveRun, move: GatewayMove, id: string) => Promise<void>;
  waitAfterRestore: (run: MoveRun, oldId: string) => Promise<void>;
  finishLine: (run: MoveRun, move: GatewayMove, adapter: ModelGatewayDockerAdapter) => Promise<string>;
}>;

type MoveRun = Readonly<{
  kind: GatewayUpdateKind;
  context: GatewayUpdateContext;
  clock: AdmissionClock;
  progress: InstallProgress;
  record: InstallRecord;
  recordPath: string;
  cairnState: string;
  server: ModelGatewayContainerRecord;
  /** Without the per-call limit: a pull takes as long as it takes. */
  pullAdapter: ModelGatewayDockerAdapter;
  signals: { count: number };
}>;

/** Its message is printed, so it never carries anything read from the accounts. */
export class MoveProblem extends Error {}
/** Only a sign-in repairs these. */
class AccountProblem extends MoveProblem {}
class InterruptedOldStop extends MoveProblem {}

/** Builds `docker create` arguments for a replacement container, keeping every per-kind flag and `--name`. */
export function updateCreateArguments(plan: ContainerPlan, oldId: string): readonly string[] {
  const [, ...settings] = createContainerArguments(plan, false, true);
  // The label finds this container again when Docker's reply with its ID is lost.
  return ["create", "--label", `${GATEWAY_MOVE_LABEL}=${oldId}`, ...settings];
}

const CLAUDE_UPDATE: GatewayUpdateKind = {
  id: "claude",
  name: "TeamClaude",
  command: gatewayMoveOpen("claude").command,
  loginCommand: GATEWAY_LOGIN_COMMAND,
  requestsRefused: "New Claude requests are refused during the update.",
  stopGraceSeconds: STOP_GRACE_SECONDS,
  longestMinutes: CLAUDE_LONGEST_MINUTES,
  backupHint: (dockerCommand, server, from) =>
    `To save its data first: ${dockerCommand} run --rm -v ${server.volume}:/data:ro -v "\${PWD}:/backup" --entrypoint tar ${from} -czf /backup/teamclaude-data.tgz -C /data .`,
  imageOf: (pin) => pin.reference,
  containerPlan: (run, image) => plans(run, image).server,
  createArguments: updateCreateArguments,
  settle: (run, oldId) => installWait(run, "draining TeamClaude", run.clock, () => drain(run, oldId)),
  state: async (run, oldId, targetImage) => {
    await checkNetwork(run, targetImage);
    await removeHelper(run);
    const status = await readStatus(run.context.adapter, oldId);
    if (status === undefined) throw new MoveProblem("The TeamClaude accounts could not be read; nothing changed.");
    const wrong = await installWait(run, "checking TeamClaude's port", run.clock, () => keyVerdict(run, wrongKey()));
    return { accounts: status.accounts, keyRequired: wrong === "rejected" };
  },
  check: verify,
  waitAfterRestore: waitForControl,
  finishLine: async (run, move, adapter) => {
    // The saved list also holds rows that are not Claude accounts, so the number is read from the server. The update is done whether or not it can be.
    const count = await installWait(run, "counting TeamClaude accounts", run.clock, async () => (await readStatus(adapter, move.newId!))?.own.length)
      .catch((error: unknown) => error);
    const holds = typeof count !== "number" ? "." : count === 0 ? ". It has no account yet." : ` with ${count} account${count === 1 ? "" : "s"}.`;
    return `TeamClaude now runs ${version(move.newImage)}${holds}`;
  },
};

export async function runModelGatewayUpdateCommand(argumentsList: readonly string[], context: GatewayUpdateContext): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await updateUnderLock(argumentsList, context, CLAUDE_UPDATE);
    return exitCode;
  } finally {
    await emitCommandRun("model-gateway-update.ts", started, exitCode, context.environment);
  }
}

async function updateUnderLock(argumentsList: readonly string[], context: GatewayUpdateContext, kind: GatewayUpdateKind): Promise<number> {
  const [, flag, ...extra] = argumentsList;
  if (flag !== undefined && flag !== "--yes" || extra.length > 0) {
    context.print(`Usage: ${kind.command} [--yes]`);
    return 2;
  }
  try {
    return await withGatewayRecord(context, kind.command, async ({ record, paths, clock, progress }) => {
      const move = record.modelGateway?.move;
      if (move !== undefined && gatewayMoveKind(move) !== kind.id) throw new MoveProblem(gatewayMoveOpen(move).message);
      const server = record.modelGateway?.resources.find((entry): entry is ModelGatewayContainerRecord => entry.kind === "container"
        && entry.created && entry.containerId !== undefined && (move === undefined
          // A move left open may name a pin this release no longer lists, so its own IDs find the server.
          ? findGatewayPin(kind.id, entry.image) !== undefined && !entry.name.endsWith("-login")
          : entry.containerId === move.oldId || entry.containerId === move.newId));
      if (server === undefined) {
        context.print(`No ${kind.name} that Cairn made is installed here.`);
        return 1;
      }
      const callLimit = kind.stopGraceSeconds * 1000 + 30_000;
      const run: MoveRun = { kind, context: { ...context, adapter: limited(context.adapter, clock, callLimit) }, pullAdapter: context.adapter, clock, progress, record,
        recordPath: paths.recordPath, cairnState: paths.cairnState, server, signals: { count: 0 } };
      return move === undefined ? await startMove(run, flag === "--yes") : await continueMove(run, move);
    });
  } catch (error) {
    context.print(reason(error, `The ${kind.name} update failed.`));
    return 1;
  }
}

export type OpenedRecord = Readonly<{ record: InstallRecord; paths: ReturnType<typeof resolveHostInstallPaths>; clock: AdmissionClock; progress: InstallProgress }>;

/** Holds the run lock while `operation` works on the record. Every refusal is thrown, before anything is touched. */
export async function withGatewayRecord<Result>(context: Pick<GatewayUpdateContext, "environment" | "clock" | "progress">, command: string,
  operation: (opened: OpenedRecord) => Promise<Result>, mode: "change" | "stop" = "change"): Promise<Result> {
  const paths = resolveHostInstallPaths(context.environment, "");
  const attempt = await tryTakeRunLock(paths.lockPath, command);
  if (attempt.kind === "busy") throw Object.assign(new MoveProblem("Model gateway is busy."), { code: "GATEWAY_BUSY" });
  if (attempt.kind !== "held") throw new MoveProblem("Model gateway lock unavailable.");
  try {
    if (mode === "change") {
      const refusal = await readGatewayMoveRefusal(context.environment);
      if (refusal !== undefined) throw new MoveProblem(refusal);
    }
    await requireNoMemberHandoff(context.environment);
    const clock = context.clock ?? admissionClock;
    const progress = context.progress ?? bindInstallProgress();
    const problems: string[] = [];
    const record = await installWait({ progress }, "reading gateway install record", clock, () => readInstallRecord(paths.recordPath, problems));
    if (problems.length > 0) throw new MoveProblem("Model gateway install record unavailable.");
    return await operation({ record, paths, clock, progress });
  } finally {
    attempt.lock.release();
  }
}

const version = (reference: string) => reference.slice(reference.lastIndexOf(":") + 1);
const moveTargetImage = (kind: GatewayUpdateKind, move: GatewayMove) => kind.imageOf({ reference: move.newImage, repoDigest: move.newDigest });

function plans(run: MoveRun, image: string) {
  const plan = buildPlan(run.cairnState, undefined, ["claude"]);
  if (plan === undefined) throw new MoveProblem("Model gateway settings are invalid.");
  const named = { ...plan.teamClaude, name: run.server.name, volume: run.server.volume,
    ports: [{ hostPort: run.server.ports[0]!, containerPort: 3456 }] };
  return { server: onPin(named, image), helper: { ...plan.teamClaudeLogin, name: `${run.server.name}-login`, volume: run.server.volume } };
}

async function startMove(run: MoveRun, agreed: boolean): Promise<number> {
  const { context, kind, record, server } = run;
  const current = MODEL_GATEWAY_IMAGES[kind.id];
  const live = await inspectContainer(context.adapter, kind.containerPlan(run, server.image));
  if ("reason" in live) throw new MoveProblem(live.reason);
  if (!live.exists || live.settings.id !== server.containerId) throw new MoveProblem(`${kind.name} is not the container Cairn made; nothing changed.`);
  const pin = findGatewayPin(kind.id, live.settings.image);
  if (pin === undefined) throw new MoveProblem(`${kind.name} runs an image you chose; left alone.`);
  if (pin.reference === current.reference) {
    context.print(`${kind.name} already runs ${version(current.reference)}.`);
    return 0;
  }
  if (record.modelGateway?.unfinished?.includes(kind.id)) throw new MoveProblem(`${kind.name} setup is not finished. Run: ${kind.loginCommand}`);
  if (!live.running || live.settings.restarting) throw new MoveProblem(`${kind.name} is not running; nothing changed.`);
  if (!agreed && !await consent(run, pin.reference, current.reference)) return 1;

  const receipt = receiptSite(context.environment, context.platform, "model-gateway");
  if (receipt === undefined) return prepare(run, live.settings.id, pin);
  await markInstallReceipt(receipt, "begin");
  // A refusal ends the run too, so uninstall does not report it as unfinished.
  try {
    return await prepare({ ...run, pullAdapter: recordingDockerAdapter(run.pullAdapter, receipt),
      context: { ...context, adapter: recordingDockerAdapter(context.adapter, receipt) } }, live.settings.id, pin);
  } finally { await markInstallReceipt(receipt, "end"); }
}

async function prepare(run: MoveRun, oldId: string, pin: PinPair): Promise<number> {
  const { kind } = run;
  const current = MODEL_GATEWAY_IMAGES[kind.id];
  const targetImage = kind.imageOf(current);
  const adapter = run.pullAdapter;
  await installWait(run, `pulling the ${kind.name} image`, run.clock, async () => {
    const image = await inspectImageSettings(adapter, targetImage, true);
    if ("reason" in image) throw new MoveProblem(image.reason);
    const digest = await verifyPinnedImageDigest(adapter, targetImage);
    if (digest !== undefined) throw new MoveProblem(digest);
  });
  const captured = await kind.state(run, oldId, targetImage);
  const move: GatewayMove = { ...(kind.id === "gemini" ? { kind: "gemini" as const } : {}), step: "draining", oldId, oldImage: pin.reference, oldDigest: pin.repoDigest,
    newImage: current.reference, newDigest: current.repoDigest, ...captured };
  // A server that fails a check now could not pass it on the way back either, and the update would stay open.
  await kind.check(run, move, move.oldId);
  return whileInterruptible(run, () => forward(run, move));
}

/** A Docker that can start no new container would otherwise be found only after the old server is gone. */
async function checkNetwork(run: MoveRun, image: string): Promise<void> {
  const leftovers: GatewayMoveRefusal[] = [];
  let problem: string | undefined;
  try {
    // A Ctrl+C here must still remove the probe.
    await whileInterruptible(run, () => installWait(run, "checking a new container's network", run.clock, async () => {
      problem = await newContainerNetworkProblem({ adapter: run.context.adapter, cleanup: survivingSignals(run), image, clock: run.clock, stopped: () => stopIfInterrupted(run) }, leftovers);
      return 0;
    }, () => problem === undefined));
    stopIfInterrupted(run);
  } finally {
    for (const { message } of leftovers) run.context.print(message);
  }
  if (problem !== undefined) throw new MoveProblem(problem);
}

async function consent(run: MoveRun, from: string, to: string): Promise<boolean> {
  const { context, kind, server } = run;
  if (!(context.stdinIsTerminal ?? process.stdin.isTTY === true)) {
    context.print("Add --yes to run without a terminal.");
    return false;
  }
  context.print(kind.requestsRefused);
  context.print("Long replies may be cut.");
  context.print(`It can take up to ${kind.longestMinutes} minutes.`);
  context.print(kind.backupHint(context.adapter.commandPrefix ?? "docker", server, from));
  const yes = await confirmLogin(`Update ${kind.name} from ${version(from)} to ${version(to)}? [y/N] `, context.loginPrompt ?? terminalLoginPrompt, undefined, false);
  if (!yes) context.print("Nothing changed.");
  return yes;
}

/** A Ctrl+C or a closed terminal counts as a failed step, so it must not end the process. */
export async function whileInterruptible(run: Pick<MoveRun, "signals">, operation: () => Promise<number>): Promise<number> {
  const interrupt = () => { run.signals.count += 1; };
  for (const name of STOP_SIGNALS) process.on(name, interrupt);
  // A closed terminal fails later writes; the way back still has to run.
  process.stdout.on("error", interrupt);
  try { return await operation(); }
  finally {
    for (const name of STOP_SIGNALS) process.removeListener(name, interrupt);
    process.stdout.removeListener("error", interrupt);
  }
}

/** Each step is saved before the Docker call it describes. */
async function forward(run: MoveRun, start: GatewayMove): Promise<number> {
  const { adapter } = run.context, { kind } = run;
  let move = start;
  const step = async (next: Partial<GatewayMove>) => {
    await save(run, { ...move, ...next });
    move = { ...move, ...next };
    stopIfInterrupted(run);
  };
  // Outside the try: with no step saved there is nothing to put back.
  await save(run, move);
  try {
    stopIfInterrupted(run);
    await kind.settle(run, move.oldId);
    await step({ step: "stopping" });
    await installWait(run, `stopping ${kind.name}`, run.clock, () => stopOld(run, move.oldId));
    await step({ step: "renaming" });
    await docker(adapter, ["container", "rename", move.oldId, previousGatewayName(run.server.name)], `Docker could not rename the old ${kind.name}.`);
    await step({ step: "creating" });
    const newId = await installWait(run, `creating the new ${kind.name}`, run.clock, () => create(run, move));
    await step({ step: "starting", newId });
    await docker(adapter, ["container", "start", newId], `Docker could not start the new ${kind.name}.`);
    await kind.check(run, move, newId);
    stopIfInterrupted(run);
  } catch (error) {
    return goBack(run, move, error);
  }
  return accept(run, move);
}

function stopIfInterrupted(run: MoveRun): void {
  if (run.signals.count > 0) throw new MoveProblem("The update was interrupted.");
}

async function drain(run: MoveRun, id: string): Promise<void> {
  if (!await control(run.context.adapter, id, "drain")) throw new MoveProblem("TeamClaude did not start draining.");
  const deadline = run.clock.now() + DRAIN_LIMIT_MILLISECONDS;
  while (run.clock.now() < deadline) {
    stopIfInterrupted(run);
    if ((await readStatus(run.context.adapter, id))?.inFlight === 0) return;
    await run.clock.wait(DRAIN_POLL_MILLISECONDS, new AbortController().signal);
  }
}

/** Two containers never run on one volume, so the old one is read back before the new one exists. */
async function stopOld(run: MoveRun, id: string): Promise<void> {
  const { adapter } = run.context, { kind } = run;
  await docker(adapter, ["container", "update", "--restart", "no", id], `Docker could not change the old ${kind.name}.`);
  const before = run.signals.count;
  const result = await docker(adapter, ["container", "stop", "--time", String(kind.stopGraceSeconds), id], undefined);
  if (result.exitCode !== 0) {
    // Docker's client can exit before the interrupt is delivered here.
    await new Promise((resolve) => setImmediate(resolve));
    const message = `Docker could not stop the old ${kind.name}.`;
    if (run.signals.count > before) throw new InterruptedOldStop(message);
    throw new MoveProblem(message);
  }
  const stopped = await inspectContainerById(adapter, kind.containerPlan(run, run.server.image), id);
  if ("reason" in stopped || !stopped.exists || stopped.running || stopped.settings.restarting || stopped.settings.restart !== "no") {
    throw new MoveProblem(`The old ${kind.name} is not confirmed stopped.`);
  }
}

async function create(run: MoveRun, move: GatewayMove): Promise<string> {
  const { adapter } = run.context, { kind } = run;
  const targetImage = moveTargetImage(kind, move);
  const digest = await verifyPinnedImageDigest(adapter, targetImage);
  if (digest !== undefined) throw new MoveProblem(digest);
  const created = await docker(adapter, kind.createArguments(kind.containerPlan(run, targetImage), move.oldId),
    `Docker could not create the new ${kind.name}.`);
  const id = created.stdout.trim();
  if (!/^[a-f0-9]{64}$/u.test(id)) throw new MoveProblem(`Docker did not report the new ${kind.name}'s ID.`);
  return id;
}

/** The checks a server must pass to be kept, the new one and the old one alike. */
async function verify(run: MoveRun, move: GatewayMove, id: string): Promise<void> {
  const { context, clock } = run;
  const polling = { now: () => clock.now(), wait: (milliseconds: number) => clock.wait(milliseconds, new AbortController().signal) };
  const certificate = await readTeamClaudeCa(context.adapter, id, polling, false, run);
  if ("reason" in certificate) throw new MoveProblem(certificate.reason);
  const saved = await readFile(run.record.modelGateway!.publicCaPath, "utf8").catch((cause: unknown) => {
    throw new MoveProblem("The saved TeamClaude certificate could not be read.", { cause });
  });
  if (normalizePublicCertificateBundle(saved) !== certificate.certificate) throw new MoveProblem("The TeamClaude certificate changed.");
  await installWait(run, "checking TeamClaude accounts", clock, async () => {
    const status = await readStatus(context.adapter, id);
    if (status === undefined) throw new MoveProblem("The TeamClaude accounts could not be read.");
    if (status.draining !== false) throw new MoveProblem("TeamClaude is still draining.");
    checkAccounts(move.accounts, status.accounts);
    await checkKeys(run, move.keyRequired);
  });
}

function checkAccounts(before: readonly GatewayMoveAccount[], now: readonly GatewayMoveAccount[]): void {
  const unmatched = [...now];
  for (const account of before) {
    const index = unmatched.findIndex((entry) => entry.name === account.name && entry.disabled === account.disabled);
    if (index < 0) throw new AccountProblem("A TeamClaude account is missing or changed.");
    const [found] = unmatched.splice(index, 1);
    if (found!.state === "error" && account.state !== "error") throw new AccountProblem("A TeamClaude account newly fails.");
  }
}

const wrongKey = () => `cairn-wrong-${randomUUID()}`;

/** Asked as members ask, through CONNECT. No answer yet is asked again until the deadline. */
async function keyVerdict(run: MoveRun, key: string): Promise<Exclude<KeyVerdict, "unknown">> {
  const deadline = run.clock.now() + KEY_LIMIT_MILLISECONDS;
  while (true) {
    const verdict = await (run.context.probeKey ?? teamClaudeVerdict)(run.server.ports[0]!, key, Math.max(1, deadline - run.clock.now()));
    if (verdict !== "unknown") return verdict;
    if (run.clock.now() >= deadline) throw new MoveProblem("TeamClaude did not answer on its port.");
    await run.clock.wait(KEY_POLL_MILLISECONDS, new AbortController().signal);
  }
}

async function checkKeys(run: MoveRun, keyRequired: boolean): Promise<void> {
  if (keyRequired && await keyVerdict(run, wrongKey()) !== "rejected") throw new MoveProblem("TeamClaude did not refuse a wrong key.");
  let configured: string | undefined;
  try { configured = configuredGatewayClientKeyPath(run.context.environment); }
  catch (cause) { throw new MoveProblem("The Cairn config could not be read.", { cause }); }
  const key = await readFile(configured ?? clientKeyPath(run.cairnState), "utf8").catch((cause: NodeJS.ErrnoException) => {
    // A machine outside a fleet has no key of its own.
    if (cause.code === "ENOENT") return undefined;
    throw new MoveProblem("This machine's gateway key could not be read.", { cause });
  });
  if (key === undefined) return run.context.print("This machine's key was not checked.");
  if (await keyVerdict(run, key.trim()) === "rejected") throw new MoveProblem("TeamClaude refused this machine's key.");
}

async function accept(run: MoveRun, move: GatewayMove): Promise<number> {
  const accepted: GatewayMove = { ...move, step: "accepted" };
  try { await save(run, accepted, withNewServer(run, moveTargetImage(run.kind, move), move.newId!)); }
  catch (error) { return goBack(run, move, error); }
  return removeOld(run, accepted);
}

const withNewServer = (run: MoveRun, image: string, containerId: string) => run.record.modelGateway!.resources.map((entry) =>
  entry.kind === "container" && entry.name === run.server.name ? { ...entry, image, containerId } : entry);

async function removeOld(run: MoveRun, move: GatewayMove): Promise<number> {
  const { kind } = run;
  const adapter = survivingSignals(run);
  await docker(adapter, ["container", "rm", "--force", move.oldId], undefined);
  const left = await nameOf(adapter, move.oldId);
  if (left !== "") {
    run.context.print(`The old ${kind.name} container is still there. Run: ${kind.command}`);
    return 1;
  }
  await save(run, undefined);
  run.context.print(await kind.finishLine(run, move, adapter));
  return 0;
}

export const reason = (error: unknown, otherwise: string) => error instanceof MoveProblem || error instanceof MemberHandoffPending || error instanceof ConfigPublicationError ? error.message : otherwise;

/** Nothing is removed unless the record already says the move is going back. */
async function goBack(run: MoveRun, move: GatewayMove, cause: unknown): Promise<number> {
  const { context, kind } = run;
  context.print(reason(cause, `The ${kind.name} update failed.`));
  const stopAdapter = context.adapter;
  const adapter = survivingSignals(run);
  const back: MoveRun = { ...run, context: { ...context, adapter } };
  try {
    if (move.step !== "returning") await saveReturning(run, move);
    if (await keptNewServer(back, move)) return 1;
    if (!await installWait(run, `putting the old ${kind.name} back`, run.clock, () => restoreOld(back, move, stopAdapter, cause instanceof InterruptedOldStop))) {
      await closeWithNoServer(back);
      return 1;
    }
  } catch (error) {
    context.print(reason(error, `The old ${kind.name} could not be put back.`));
    context.print(`${kind.name} is not confirmed running. Run: ${kind.command}`);
    return 1;
  }
  context.print(`${kind.name} runs ${version(move.oldImage)} again.`);
  try { await save(run, undefined); }
  catch (error) {
    context.print(reason(error, "The update record could not be saved."));
    context.print(`Run: ${kind.command}`);
    return 1;
  }
  // The update can do nothing more here, and a sign-in, which an open update refuses, may be what repairs this.
  await checkClosed(back, move, move.oldId, `The old ${kind.name} could not be checked.`);
  return 1;
}

/** A failed check after the update is closed is said, and the server stays. */
async function checkClosed(run: MoveRun, move: GatewayMove, id: string, unchecked: string): Promise<void> {
  try { await run.kind.check(run, move, id); }
  catch (error) {
    run.context.print(reason(error, unchecked));
    if (error instanceof AccountProblem) run.context.print(`Check the accounts with: ${run.kind.loginCommand}`);
  }
}

/** The server leaves the record and its volume stays Cairn's, so a sign-in makes it again on the move's newer pin. */
async function closeWithNoServer(run: MoveRun): Promise<void> {
  await save(run, undefined, run.record.modelGateway!.resources.filter((entry) => entry.kind !== "container" || entry.name !== run.server.name));
  run.context.print(`Both ${run.kind.name} containers are gone. Run: ${run.kind.loginCommand}`);
}

/** The way back goes on unsaved only if the next `update` would go back from what the record holds. */
async function saveReturning(run: MoveRun, move: GatewayMove): Promise<void> {
  try { await save(run, { ...move, step: "returning" }); }
  catch (error) {
    const problems: string[] = [];
    const held = (await readInstallRecord(run.recordPath, problems)).modelGateway?.move;
    if (problems.length > 0 || held?.oldId !== move.oldId || held.step === "accepted") throw error;
    run.context.print(reason(error, "The update record could not be saved."));
  }
}

/** With the old container gone, the new one is all there is, so it is kept and not removed. */
async function keptNewServer(run: MoveRun, move: GatewayMove): Promise<boolean> {
  const { adapter } = run.context, { kind } = run;
  const { oldThere, newId } = await installWait(run, `looking for the old ${kind.name}`, run.clock, async () => {
    if (await nameOf(adapter, move.oldId) !== "") return { oldThere: true };
    const [found] = await newIds(adapter, move);
    if (found !== undefined) await docker(adapter, ["container", "start", found], `Docker could not start the new ${kind.name}.`);
    return { oldThere: false, newId: found };
  });
  if (oldThere) return false;
  if (newId === undefined) {
    await closeWithNoServer(run);
    return true;
  }
  await save(run, { ...move, step: "accepted", newId }, withNewServer(run, moveTargetImage(kind, move), newId));
  await save(run, undefined);
  run.context.print(`The old ${kind.name} container is gone; the new one was kept.`);
  await checkClosed(run, move, newId, `The new ${kind.name} could not be checked.`);
  return true;
}

async function containerState(adapter: ModelGatewayDockerAdapter, plan: ContainerPlan, id: string): Promise<"up" | "down" | "gone" | "unread"> {
  const live = await inspectContainerById(adapter, plan, id);
  if (!("reason" in live)) {
    if (!live.exists) return "gone";
    return live.running || live.settings.restarting || live.settings.leaving === "removing" ? "up" : "down";
  }
  const listed = await docker(adapter, ["container", "ls", "--all", "--filter", `id=${id}`, "--format", "{{.Names}}"], undefined);
  return listed.exitCode === 0 && listed.stdout.trim() === "" ? "gone" : "unread";
}

async function waitForStop(run: MoveRun, plan: ContainerPlan, id: string, which: "old" | "new"): Promise<"up" | "down" | "gone"> {
  const { adapter } = run.context, { kind } = run;
  const deadline = run.clock.now() + kind.stopGraceSeconds * 1000 + STOP_KILL_MARGIN_MILLISECONDS;
  while (true) {
    const state = await containerState(adapter, plan, id);
    if (state === "gone" || state === "down") return state;
    if (run.clock.now() >= deadline) {
      // If the old container is still running, the interrupted client may never have sent the stop.
      if (which === "old" && state === "up") return state;
      throw new MoveProblem(`The ${which} ${kind.name} did not stop in time; the update stays open.`);
    }
    await run.clock.wait(STOP_POLL_MILLISECONDS, new AbortController().signal);
  }
}

/** Sends one graceful stop without repeating on Ctrl+C, waits until down, then removes the container. */
async function stopAndRemoveNew(run: MoveRun, stopAdapter: ModelGatewayDockerAdapter, move: GatewayMove, id: string): Promise<void> {
  const { adapter } = run.context, { kind } = run;
  const plan = kind.containerPlan(run, moveTargetImage(kind, move));
  const restart = await docker(adapter, ["container", "update", "--restart", "no", id], undefined);
  const initial = await containerState(adapter, plan, id);
  if (initial === "gone") return;
  if (restart.exitCode !== 0) throw new MoveProblem(`Docker could not change the new ${kind.name}; the update stays open.`);
  if (initial === "unread") throw new MoveProblem(`The new ${kind.name} could not be checked; the update stays open.`);
  if (initial === "up") {
    // One stop only, outside survivingSignals: a second SIGTERM can end TeamClaude at once.
    await docker(stopAdapter, ["container", "stop", "--time", String(kind.stopGraceSeconds), id], undefined);
    if (await waitForStop(run, plan, id, "new") === "gone") return;
  }
  await docker(adapter, ["container", "rm", id], undefined);
}

/** False when the old container turns out to be gone too. */
async function restoreOld(run: MoveRun, move: GatewayMove, stopAdapter: ModelGatewayDockerAdapter, interruptedOldStop: boolean): Promise<boolean> {
  const { adapter } = run.context, { kind } = run;
  for (const id of await newIds(adapter, move)) await stopAndRemoveNew(run, stopAdapter, move, id);
  if ((await newIds(adapter, move)).length > 0) throw new MoveProblem(`The new ${kind.name} could not be removed.`);
  // After the client exits on Ctrl+C, Docker itself can still be stopping the old container.
  if (interruptedOldStop && await waitForStop(run, kind.containerPlan(run, move.oldImage), move.oldId, "old") === "gone") return false;
  const name = await nameOf(adapter, move.oldId);
  if (name === "") return false;
  if (name !== run.server.name) await docker(adapter, ["container", "rename", move.oldId, run.server.name], `Docker could not rename the old ${kind.name}.`);
  await docker(adapter, ["container", "update", "--restart", "always", move.oldId], `Docker could not change the old ${kind.name}.`);
  await docker(adapter, ["container", "start", move.oldId], `Docker could not start the old ${kind.name}.`);
  await kind.waitAfterRestore(run, move.oldId);
  return true;
}

/** A drain that was not lifted leaves a healthy server that refuses every request. */
async function waitForControl(run: MoveRun, id: string): Promise<void> {
  const deadline = run.clock.now() + TEAMCLAUDE_HEALTH_TIMEOUT_MILLISECONDS;
  while (true) {
    const status = await readStatus(run.context.adapter, id);
    if (status?.draining === false) return;
    if (status?.draining === true) await control(run.context.adapter, id, "undrain");
    if (run.clock.now() >= deadline) throw new MoveProblem("The old TeamClaude did not answer, or still drains.");
    await run.clock.wait(DRAIN_POLL_MILLISECONDS, new AbortController().signal);
  }
}

async function continueMove(run: MoveRun, move: GatewayMove): Promise<number> {
  return whileInterruptible(run, async () => {
    const { adapter } = run.context;
    const { kind } = run;
    if (move.step === "accepted") return removeOld(run, move);
    // Both reads come first: an unreadable Docker leaves the move as it is.
    await nameOf(adapter, move.oldId);
    const created = await newIds(adapter, move);
    if (move.step !== "starting" || !created.includes(move.newId!)) return goBack(run, move, new MoveProblem("The last update did not finish."));
    const live = await inspectContainerById(adapter, kind.containerPlan(run, moveTargetImage(kind, move)), move.newId!);
    if ("reason" in live) throw new MoveProblem(live.reason);
    if (!live.exists || !live.running) return goBack(run, move, new MoveProblem(`The new ${kind.name} is not running.`));
    try { await kind.check(run, move, move.newId!); stopIfInterrupted(run); }
    catch (error) { return goBack(run, move, error); }
    return accept(run, move);
  });
}

/** The container this move created, saved ID or not. */
async function newIds(adapter: ModelGatewayDockerAdapter, move: GatewayMove): Promise<string[]> {
  const listed = await docker(adapter, ["container", "ls", "--all", "--no-trunc", "--filter", `label=${GATEWAY_MOVE_LABEL}=${move.oldId}`, "--format", "{{.ID}}"],
    "Docker could not be read.");
  return listed.stdout.split(/\s+/u).filter((id) => id !== "");
}

/** The container's name now, or nothing when Docker says there is none. */
async function nameOf(adapter: ModelGatewayDockerAdapter, id: string): Promise<string> {
  const listed = await docker(adapter, ["container", "ls", "--all", "--filter", `id=${id}`, "--format", "{{.Names}}"], "Docker could not be read.");
  return listed.stdout.trim();
}

/** A call that hits the limit counts as failed; a hung one would keep the lock. */
export function limited(adapter: ModelGatewayDockerAdapter, clock: AdmissionClock, milliseconds = DOCKER_LIMIT_MILLISECONDS): ModelGatewayDockerAdapter {
  const withLimit = async <Result>(signal: AbortSignal | undefined, call: (signal: AbortSignal) => Promise<Result>): Promise<Result> => {
    const limit = new AbortController();
    const cancel = clock.schedule(() => limit.abort(), milliseconds);
    try { return await call(signal === undefined ? limit.signal : AbortSignal.any([signal, limit.signal])); }
    finally { cancel(); }
  };
  const run: ModelGatewayDockerAdapter["run"] = (argumentsList, outputMode, signal, privateArguments) =>
    withLimit(signal, (limit) => adapter.run(argumentsList, outputMode, limit, privateArguments));
  const runWithInput: ModelGatewayDockerAdapter["runWithInput"] = adapter.runWithInput === undefined ? undefined
    : (argumentsList, input, signal, output, mode) => withLimit(signal, (limit) => adapter.runWithInput!(argumentsList, input, limit, output, mode));
  const syncWsl = (signal?: AbortSignal) => withLimit(signal, async (limit) => adapter.syncWsl?.(limit));
  return Object.create(adapter, { run: { value: run, enumerable: true }, ...(runWithInput === undefined ? {} : { runWithInput: { value: runWithInput, enumerable: true } }), syncWsl: { value: syncWsl, enumerable: true } }) as ModelGatewayDockerAdapter;
}

/** With no refusal the caller reads the result back itself. */
export async function docker(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], refusal: string | undefined): Promise<DockerCommandResult> {
  let result: DockerCommandResult;
  try { result = await adapter.run(argumentsList, "capture"); }
  catch (cause) { result = { exitCode: 1, stdout: "", stderr: cause instanceof Error ? cause.message : String(cause) }; }
  if (result.exitCode !== 0 && refusal !== undefined) throw new MoveProblem(refusal);
  return result;
}

/** Ctrl+C reaches the Docker client too, so a call it ended is made again. */
export function survivingSignals(run: Readonly<{ context: Pick<GatewayUpdateContext, "adapter">; signals: MoveRun["signals"] }>): ModelGatewayDockerAdapter {
  const adapter = run.context.adapter;
  const call: ModelGatewayDockerAdapter["run"] = async (argumentsList, outputMode, signal, privateArguments) => {
    while (true) {
      const before = run.signals.count;
      const result = await adapter.run(argumentsList, outputMode, signal, privateArguments);
      // The signal and the client's exit can arrive in either order.
      await new Promise((resolve) => setImmediate(resolve));
      if (result.exitCode === 0 || run.signals.count === before) return result;
    }
  };
  const runWithInput: ModelGatewayDockerAdapter["runWithInput"] = adapter.runWithInput === undefined ? undefined : async (argumentsList, input, signal, output, mode) => {
    while (true) {
      const before = run.signals.count;
      const chunks: Array<readonly [string, "stdout" | "stderr"]> = [];
      const capture = output === undefined ? undefined : (chunk: string, stream: "stdout" | "stderr") => { chunks.push([chunk, stream]); };
      const result = await adapter.runWithInput!(argumentsList, input, signal, capture, mode);
      await new Promise((resolve) => setImmediate(resolve));
      if (result.exitCode === 0 || run.signals.count === before) {
        if (output !== undefined) for (const [chunk, stream] of chunks) output(chunk, stream);
        return result;
      }
    }
  };
  return Object.create(adapter, { run: { value: call, enumerable: true }, ...(runWithInput === undefined ? {} : { runWithInput: { value: runWithInput, enumerable: true } }) }) as ModelGatewayDockerAdapter;
}

async function control(adapter: ModelGatewayDockerAdapter, id: string, operation: "drain" | "undrain"): Promise<boolean> {
  return (await runControl(adapter, id, operation))?.ok === true;
}

async function readStatus(adapter: ModelGatewayDockerAdapter, id: string): Promise<TeamClaudeStatus | undefined> {
  const body = await runControl(adapter, id, "status");
  if (body === undefined || !Array.isArray(body.accounts)) return undefined;
  // The placeholder and paid keys are told apart here, while the name is still readable.
  const rows = (body.accounts as (GatewayMoveAccount & Record<string, unknown>)[]).map((row) => ({ own: !isPlaceholderAccount(row) && !isPaidKeyAccount(row),
    account: { name: createHash("sha256").update(row.name).digest("hex"), state: row.state, disabled: row.disabled } }));
  return { ...body as unknown as TeamClaudeStatus, accounts: rows.map((row) => row.account), own: rows.filter((row) => row.own).map((row) => row.account) };
}

async function runControl(adapter: ModelGatewayDockerAdapter, id: string, operation: string): Promise<Readonly<Record<string, unknown>> | undefined> {
  const result = await docker(adapter, ["exec", "--user", "1000:1000", id, "node", "-e", TEAMCLAUDE_CONTROL_SCRIPT, operation], undefined);
  if (result.exitCode !== 0) return undefined;
  try {
    const body: unknown = JSON.parse(result.stdout);
    return typeof body === "object" && body !== null ? body as Readonly<Record<string, unknown>> : undefined;
  } catch (error) {
    // The reply names accounts, so only the fact that it was unreadable goes on.
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

async function removeHelper(run: MoveRun): Promise<void> {
  const { adapter } = run.context;
  const { helper } = plans(run, run.server.image);
  const live = await inspectContainer(adapter, helper);
  if ("reason" in live) throw new MoveProblem(live.reason);
  if (!live.exists) return;
  const recorded = run.record.modelGateway?.resources.find((entry) => entry.kind === "container" && entry.name === helper.name);
  if (recorded?.kind !== "container" || !recorded.created || recorded.containerId !== live.settings.id) {
    throw new MoveProblem(`Unowned login helper ${helper.name}: remove it yourself, then run this again.`);
  }
  await docker(adapter, ["container", "rm", "--force", live.settings.id], "Docker could not remove the login helper.");
  await save(run, undefined, run.record.modelGateway!.resources.filter((entry) => entry !== recorded));
}

/** An unconfirmed write is read back: nothing is removed on a step the record may not hold. */
async function save(run: MoveRun, move: GatewayMove | undefined, resources = run.record.modelGateway!.resources): Promise<void> {
  const previous = run.record.modelGateway!;
  const next = { ...previous, resources };
  if (move === undefined) delete next.move;
  else next.move = move;
  run.record.modelGateway = next;
  const { platform, writeOperations } = run.context;
  try {
    await writeInstallRecord(run.recordPath, run.record, writeOperations ?? (platform === "win32" ? createWindowsConfigWriteOperations() : undefined));
  } catch (error) {
    if (error instanceof ConfigPublicationError && error.outcome === "unconfirmed") {
      const problems: string[] = [];
      const saved = await readInstallRecord(run.recordPath, problems);
      if (problems.length === 0 && JSON.stringify(saved.modelGateway) === JSON.stringify(next)) return;
    }
    run.record.modelGateway = previous;
    throw error;
  }
}
