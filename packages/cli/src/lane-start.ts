import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { FENCE_CEILING_MILLISECONDS, FENCE_NOT_READY, retryAfterFenceRefusal } from "./fence-retry.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { constants as osConstants } from "node:os";
import { posix, win32 } from "node:path";
import { readLaneBrief, LaneBriefError } from "./lane-brief.ts";
import { parseArgs, promisify } from "node:util";
import { ConfigResolutionError, loadConfig, resolveDispatchRosterPath, resolveSpawnRelaySocketPath, type CairnConfig } from "@cairn/contract/config";
import { SPAWN_PERSON_GATE_REASONS, isAgentRole, isLaneTicketKey, parseSpawnRelayRequest, type AgentProfileIdentity, type MachineCredential, type SpawnRelayRequest, type SpawnRelayReply } from "@cairn/contract/fleet";
import { LOCAL_RESUME_BUDGET_MS, loadSpawnRelayKey, parseLocalResume, requestLocalResume, requestSpawnRelay, readAgentInputLine, readVerifiedAgentProfile, readWritableDispatchRoster, roleForAgentName, type WritableDispatchRoster } from "@cairn/connector";
import { SYSTEM_TOOL_CLOCK, type ToolClock } from "./herdr-signing/mac-tools.ts";
import { SetupCheckFailure } from "./setup-check-fault.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { agentKindAcceptsEffort, CHECK_AGENT_MODELS, checkAgentModelAvailability, isGroupLeader, ONE_SHOT_NEEDS_PARENT, oneShotRefusal, orchestratorStartRefusal, supportedAgentKindFor, UNRECORDED_LAUNCH_VALUE, type AgentSpawnedMessage, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import { describeConnectCause, CONNECT_RETRY_BUDGET_MILLISECONDS, retryConnect } from "@cairn/contract/connect-retry";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";
import { CALLER_PANE_REFUSALS, OFFLINE_CODES, callerPane, createPaneCheck, planeWaitLine, type PaneCheck, type PlaneConnection, type PlaneRetryOptions, PlaneConnectionError } from "@cairn/host-service/plane-client";
import { INPUT_READING_WAIT_MILLISECONDS, unknownReadingIndex, waitForKnownInput } from "./setup-plane-input.ts";
import type { SetupFinalAgent } from "./setup-final-types.ts";
import { GEMINI_UNCONFIRMED_FAILURE, STARTUP_SCREEN_LINES, isKnownStartupScreen, startupClassifiers } from "@cairn/sidecar";
import { checkLane, LANE_APPROVAL_CHECKER_MISSING, LaneCheckReason, LaneParentFeedUnavailable, LaneParentNotFound, observeManagedGrouping, ticketedManagedLaneName, readLocalFleetAgents, type FleetAgent } from "./managed-lane-start.ts";
import { confirmedLaneReusable, confirmLanePlacement, lanePlacement, readLanePlacement, replayedLane, requestLanePlacement, type PlacementRequest } from "./lane-placement.ts";
import { openLaneStartJournal, type SavedLaneStart } from "./lane-start-journal.ts";
import { runLaneCanaryCommand } from "./lane-canary.ts";
import { runLaneRecentCommand } from "./lane-recent.ts";
import { LANE_REOPEN_USAGE, resolveLaneReopen } from "./lane-reopen.ts";
import { LaneTemplateError, loadLaneTemplate, runLaneTemplatesCommand } from "./lane-templates.ts";
import { connectLanePlane, LANE_SET_PARENT_USAGE, runLaneSetParentCommand } from "./lane-set-parent.ts";
import { LANE_PARENT_USAGE } from "./lane-parent.ts";
import { LANE_DIRECT_USAGE } from "./lane-direct.ts";
import { LANE_SET_TICKET_USAGE, runLaneSetTicketCommand } from "./lane-set-ticket.ts";
import { LANE_STOP_USAGE, runLaneStopCommand } from "./lane-stop.ts";
import { LANE_PULL_REQUEST_USAGE, runLanePullRequestCommand } from "./lane-pull-request.ts";
import { runAgentCommandCommand } from "./agent-command.ts";
import { LANE_NOT_BACK_USAGE, runLaneNotBackCommand } from "./lane-not-back.ts";

export const LANE_START_USAGE = "  cairn lane start <name> [--template <id>] [--machine <node>] [--kind claude|codex|muse|gemini|agy] [--cwd <dir>] --brief <file> [--parent <name> [--parent-machine <node>] | --standalone] --model <model> [--effort <effort>] [--bypass] [--one-shot] [--resume <Claude, Codex or Gemini session ID>] [--managed] [--ticket <KEY>] [--orchestrator]\n"
  + "  --orchestrator is the named director's: the new agent gets the role Orchestrator. Not with --resume or --one-shot.\n"
  + "  --template <id> loads machine, kind, folder (--cwd), model and effort from lane-templates.json; explicit flags override it.\n"
  + "  --model and --effort are required unless --template sets them. --resume may omit both; with --ticket, an installed lane checker can ask for them.\n"
  + "  Gemini model IDs with an effort suffix can omit --effort.\n"
  + "  --parent names an orchestrator, director or their lane. Searches this machine, then --machine.\n"
  + "  --parent-machine limits --parent to one machine during --resume.\n"
  + "  --standalone starts a top-level lane with no parent.\n"
  + "  --ticket takes a key such as ABC-123, of a team in a connected Linear workspace. Without --parent or --standalone it takes the calling agent. --managed requires --ticket.\n"
  + "  For automatic placement, use --managed, omit --machine and use a relative workspace in --cwd.\n"
  + "  Without --machine or --managed, a fresh start uses this machine. Muse runs with --bypass on a Mac only.\n"
  + "  --resume requires --machine.\n"
  + "  --one-shot closes the lane after its DONE report reaches its parent.\n"
  + "  cairn lane resume <name> --kind claude|codex|gemini|agy|muse --pane <id> --terminal <id> [--cwd <dir>] --session <uuid> [--permission-mode default|bypass]\n"
  + "  Muse pane resume is available on macOS. On Linux and Windows, open it in a new pane.\n"
  + "  cairn lane recent\n"
  + `${LANE_REOPEN_USAGE}\n`
  + "  cairn lane templates\n"
  + `${LANE_SET_PARENT_USAGE}\n${LANE_PARENT_USAGE}\n${LANE_SET_TICKET_USAGE}\n${LANE_DIRECT_USAGE}\n`
  + `${LANE_STOP_USAGE}\n${LANE_NOT_BACK_USAGE}\n${LANE_PULL_REQUEST_USAGE}`;
/** Every start a lane start sends. A start-only request, the operator's on a paid key, names no pane. */
type LaneSpawnRequest = Exclude<SpawnRelayRequest, { startOnly: true }>;
type LaneStartArguments = Omit<Exclude<Extract<SpawnRelayRequest, { nodeId: string }>, { startOnly: true }>, "relay" | "firstPrompt" | "profile" | "nodeId">
  & { nodeId?: string; briefPath: string; ticket?: string; managed?: true; standalone?: true };
const execute = promisify(execFile);
const PERSON_GATES: ReadonlySet<string> = new Set(SPAWN_PERSON_GATE_REASONS);
const STARTUP_SCREEN_POLL_MILLISECONDS = 2_000;

type SetupTarget = Pick<AgentSpawnedMessage, "nodeId" | "agentId" | "occurrenceId" | "paneId" | "sessionId">;

export async function startSetupPlaneAgent(plane: PlaneConnection,
  input: { machine: string; name: string; kind: SetupFinalAgent; workingDirectory: string }, signal: AbortSignal,
  inputWaitSignal = (): AbortSignal => AbortSignal.timeout(INPUT_READING_WAIT_MILLISECONDS), promptStallClock: ToolClock = SYSTEM_TOOL_CLOCK): Promise<void> {
  await awaitFeedSnapshot(plane, { feedId: "lane-start-feed", fenceId: "lane-start-fence", nodeId: input.machine, signal });
  const status = plane.history().findLast(message => message.type === "agent.feed.status" && message.nodeId === input.machine);
  if (status?.type !== "agent.feed.status") {
    const known = [...new Set(plane.history().flatMap(message => message.type === "agent.feed.status" && message.nodeId !== undefined ? [message.nodeId] : []))];
    throw new Error(`unknown machine ${input.machine}; the plane knows ${known.length === 0 ? "no machines" : known.join(", ")}`);
  }
  if (status.status !== "feed-available") throw new Error(`machine ${input.machine} is offline (${status.unavailable ?? status.reason ?? "feed unavailable"})`);
  const availability = checkAgentModelAvailability(input.kind, status.launchModels);
  if (availability !== "available") throw new SetupCheckFailure("outside", `check-model-${availability}`,
    `${CHECK_AGENT_MODELS[input.kind].model} ${availability === "unreported" ? "was not reported" : "is not available"} on ${input.machine}.`);
  const spawnId = `lane-start-spawn-${input.name}`;
  plane.send({ type: "agent.spawn", requestId: spawnId, nodeId: input.machine, name: input.name,
    kind: input.kind, workingDirectory: input.workingDirectory, parentAgentId: null, setupCheck: true, ...CHECK_AGENT_MODELS[input.kind] });
  const spawned = await plane.waitFor(message => {
    if (!("requestId" in message) || message.requestId !== spawnId || message.type === "agent.spawn.delivered") return undefined;
    if (message.type === "agent.spawned") return message;
    if (message.type === "agent.spawn.pending") throw new Error(`${input.name} in ${message.paneId} on ${input.machine} was not ready after ${String(message.waitedMs)} ms and may still be running`);
    if (message.type === "error" && message.daemonCode === GEMINI_UNCONFIRMED_FAILURE) {
      throw new Error(`Agent ${input.name} on ${input.machine} may still be running: ${describeSetupReply(message)}`);
    }
    throw new Error(`spawn not started on ${input.machine}: ${describeSetupReply(message)}`);
  }, signal);
  if (spawned.nodeId !== input.machine || spawned.name !== input.name) throw new Error("Started agent identity is unconfirmed.");
  const watch = watchSetupStartup(plane, input, spawned, signal, promptStallClock);
  try {
    await submitBrief(plane, input, spawned, "Reply with READY. Do not use tools.",
      AbortSignal.any([signal, watch.signal]), promptStallClock, inputWaitSignal, watch.stop, async waitSignal => {
        await watch.pause(inputWaitSignal);
        try { await refuseStartupScreen(plane, input, spawned, waitSignal, inputWaitSignal, promptStallClock); }
        finally { watch.resume(); }
      });
  } catch (error: unknown) {
    if (watch.signal.aborted) throw watch.signal.reason;
    throw error;
  } finally { watch.stop(); }
}

function setupQuestion(code: (typeof SPAWN_PERSON_GATE_REASONS)[number], folder: string | undefined): string {
  const notices: Record<(typeof SPAWN_PERSON_GATE_REASONS)[number], string> = {
    "claude-auto-default": "asks about auto mode",
    "hooks-review": "asks to review hooks",
    "folder-trust": `asks to trust ${folder ?? "its folder"}`,
    "custom-api-key": "asks about an API key",
    "codex-sign-in": "asks you to sign in", "claude-login": "asks you to sign in",
    "claude-theme-selection": "asks for a theme",
    "claude-onboarding": "shows its first-run screen",
    "claude-welcome": "shows its welcome screen",
  };
  return notices[code];
}

function setupQuestionFailure(input: { machine: string; kind: SetupFinalAgent; workingDirectory: string },
  person: (typeof SPAWN_PERSON_GATE_REASONS)[number], folder: string | undefined): SetupCheckFailure {
  const program = input.kind === "gemini" ? "agy" : input.kind;
  const folderAction = person === "folder-trust" && folder !== undefined ? ` in ${folder}` : "";
  return new SetupCheckFailure("outside", person,
    `${input.kind} on ${input.machine} ${setupQuestion(person, folder)}. Start ${program} there once${folderAction} and answer, then run cairn setup check`);
}

function setupStartFolder(plane: PlaneConnection, target: SetupTarget): string | undefined {
  const state = plane.history().findLast(message => message.type === "agent.state" && message.nodeId === target.nodeId
    && message.occurrenceId === target.occurrenceId && message.cwd !== undefined);
  const folder = state?.type === "agent.state" ? state.cwd : undefined;
  return folder !== undefined && (posix.isAbsolute(folder) || win32.isAbsolute(folder)) ? folder : undefined;
}

function waitStartupInterval(clock: ToolClock, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = clock.set(() => { signal.removeEventListener("abort", abort); resolve(); }, STARTUP_SCREEN_POLL_MILLISECONDS);
    const abort = (): void => { clock.clear(timer); reject(signal.reason instanceof Error ? signal.reason : new Error("Startup watch stopped", { cause: signal.reason })); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
}

function watchSetupStartup(plane: PlaneConnection, input: { machine: string; kind: SetupFinalAgent; workingDirectory: string }, target: SetupTarget,
  signal: AbortSignal, clock: ToolClock): { signal: AbortSignal; stop: () => void; pause: (limit: () => AbortSignal) => Promise<void>; resume: () => void } {
  const gate = new AbortController();
  const stopped = new AbortController();
  const active = AbortSignal.any([signal, stopped.signal, gate.signal]);
  let timer: unknown; let paused = false;
  let pending: Promise<unknown> | undefined; let reading: AbortController | undefined;
  let previous: string | undefined; let sequence = 0;
  const schedule = (): void => { if (!active.aborted && !paused) timer = clock.set(() => { pending = read(); }, STARTUP_SCREEN_POLL_MILLISECONDS); };
  const read = async (): Promise<unknown> => {
    timer = undefined;
    if (active.aborted) return undefined;
    const requestId = `setup-startup-screen-${String(sequence++)}`; reading = new AbortController();
    try {
      const code = await readSetupStartupScreen(plane, input, target, requestId, AbortSignal.any([active, reading.signal]));
      const person = SPAWN_PERSON_GATE_REASONS.find(reason => reason === code);
      if (person !== undefined && person === previous && !active.aborted) {
        gate.abort(setupQuestionFailure(input, person, setupStartFolder(plane, target)));
      }
      previous = person;
    } catch (error: unknown) {
      previous = undefined;
      return error;
    } finally {
      pending = undefined;
      schedule();
    }
    return undefined;
  };
  schedule();
  return { signal: gate.signal, stop: () => { stopped.abort(); if (timer !== undefined) clock.clear(timer); },
    pause: async limit => {
      paused = true; previous = undefined; if (timer !== undefined) clock.clear(timer);
      if (pending !== undefined) {
        const wait = AbortSignal.any([active, limit()]);
        let abort = (): void => undefined;
        try { await Promise.race([pending, new Promise<void>(resolve => { abort = () => { resolve(); }; wait.addEventListener("abort", abort, { once: true }); if (wait.aborted) abort(); })]); }
        finally { wait.removeEventListener("abort", abort); }
        active.throwIfAborted(); if (wait.aborted) { reading?.abort(); await pending; }
        await waitStartupInterval(clock, active);
      }
      previous = undefined;
    },
    resume: () => { paused = false; schedule(); } };
}

function readSetupStartupScreen(plane: PlaneConnection, input: { machine: string; kind: SetupFinalAgent }, target: SetupTarget, requestId: string,
  signal: AbortSignal): Promise<string | null | undefined> {
  const fromIndex = plane.history().length; const answer = plane.waitFor(message => {
    if (!("requestId" in message) || message.requestId !== requestId) return undefined;
    if (message.type !== "pane.recent") return false;
    if (message.nodeId !== input.machine || message.paneId !== target.paneId) { message.text = ""; return false; }
    const screen = message.text.split("\n").slice(-STARTUP_SCREEN_LINES).join("\n");
    const state = plane.history().findLast(frame => frame.type === "agent.state" && frame.nodeId === input.machine && frame.occurrenceId === target.occurrenceId);
    const ready = state?.type === "agent.state" && (state.hasWorked === true || input.kind === "codex"
      && (state.inputReady === true || state.state === "waiting" && state.sessionId !== null));
    const inputLine = readAgentInputLine(input.kind, screen);
    const found = !ready && isKnownStartupScreen(screen) && inputLine.state === "unclear"
      ? startupClassifiers.find(classifier => classifier.matches(screen))?.code : undefined;
    message.text = "";
    return found ?? null;
  }, signal, fromIndex);
  // A late reply can arrive after the check stops waiting, and still enters the connection history.
  void plane.waitFor(message => {
    if (!("requestId" in message) || message.requestId !== requestId) return undefined;
    if (message.type === "pane.recent") message.text = "";
    return true;
  }, new AbortController().signal, fromIndex).catch((error: unknown) => error);
  plane.send({ type: "pane.recent.read", requestId, nodeId: input.machine, paneId: target.paneId });
  return answer.then(code => code === false ? undefined : code);
}

async function refuseStartupScreen(
  plane: PlaneConnection,
  command: { machine: string; name: string; kind: SetupFinalAgent; workingDirectory: string },
  target: SetupTarget,
  signal: AbortSignal,
  inputWaitSignal: () => AbortSignal,
  clock: ToolClock,
): Promise<void> {
  const wait = inputWaitSignal();
  const read = (requestId: string): Promise<string | null | undefined> => readSetupStartupScreen(
    plane, command, target, requestId, AbortSignal.any([signal, wait]));
  let person: (typeof SPAWN_PERSON_GATE_REASONS)[number] | undefined;
  try {
    const first = await read("lane-start-screen");
    person = SPAWN_PERSON_GATE_REASONS.find(reason => reason === first);
    if (person !== undefined) await waitStartupInterval(clock, AbortSignal.any([signal, wait]));
    const confirmation = person === undefined ? null : await read("lane-start-screen-confirm");
    if (person !== undefined && (confirmation === undefined || confirmation === person)) {
      throw setupQuestionFailure(command, person, setupStartFolder(plane, target));
    }
  } catch (error: unknown) {
    if (!signal.aborted && person !== undefined) throw setupQuestionFailure(command, person, setupStartFolder(plane, target));
    if (!signal.aborted && wait.aborted) return;
    throw error;
  }
}

export type TrackedLease =
  | { kind: "occurrence"; occurrenceId: string; epoch: number; ownerId: string | undefined }
  | { kind: "session"; sessionId: string; epoch: number; ownerId: string | undefined };

export function trackTransferredLease(
  plane: PlaneConnection,
  machine: string,
  fromIndex: number,
  initial: TrackedLease,
): TrackedLease {
  let current: TrackedLease = initial;
  for (const message of plane.history().slice(fromIndex)) {
    if (message.type !== "lease.transferred" || message.nodeId !== machine || message.ownerId !== initial.ownerId) continue;
    const matchesOccurrence = current.kind === "occurrence"
      && "replacedOccurrenceId" in message && message.replacedOccurrenceId === current.occurrenceId;
    const matchesSession = current.kind === "session"
      && (("replacedSessionId" in message && message.replacedSessionId === current.sessionId) || message.sessionId === current.sessionId);
    if (matchesOccurrence || matchesSession) {
      current = { kind: "session", sessionId: message.sessionId, epoch: message.epoch, ownerId: initial.ownerId };
    }
  }
  return current;
}

async function submitBrief(
  plane: PlaneConnection,
  command: { machine: string; name: string; kind: SetupFinalAgent },
  spawned: SetupTarget,
  brief: string,
  signal: AbortSignal,
  promptStallClock: ToolClock,
  inputWaitSignal = (): AbortSignal => AbortSignal.timeout(INPUT_READING_WAIT_MILLISECONDS),
  onAccepted: () => void = () => undefined,
  checkSessionless: (signal: AbortSignal) => Promise<void> = () => Promise.resolve(),
): Promise<string> {
  const { occurrenceId } = spawned;
  const stall = new AbortController();
  let stallArmed = false;
  let stallTimer: unknown;
  const ready = await plane.waitFor((message) => {
    if (message.type === "agent.gone" && message.occurrenceId === occurrenceId) {
      throw new Error(`started on ${command.machine}, brief not sent: ${command.name} exited (${message.reason})`);
    }
    if (message.type !== "agent.state" || message.occurrenceId !== occurrenceId) {
      return undefined;
    }
    if (message.sessionId !== null && message.state === "waiting") {
      return { sessionId: message.sessionId, agentId: message.agentId };
    }
    if (command.kind === "gemini" && message.sessionId === null && message.inputReady === true) {
      return { sessionId: null, agentId: message.agentId };
    }
    if (message.state === "starting" && message.inputReady === true && !stallArmed) {
      stallArmed = true;
      stallTimer = promptStallClock.set(() => stall.abort(), 60_000);
    }
    return undefined;
  }, AbortSignal.any([signal, stall.signal])).catch((error: unknown) => {
    if (stall.signal.aborted && !signal.aborted) {
      throw new Error(`started on ${command.machine}, brief not sent: ${command.name} is at its prompt but still starting`);
    }
    const lastState = plane.history().findLast((message): message is AgentStateMessage => message.type === "agent.state" && message.occurrenceId === occurrenceId);
    throw new Error(`started on ${command.machine}, brief not sent: ${command.name} never reached waiting `
      + `(last state ${lastState?.state ?? "none"}): ${(error instanceof Error ? error.message : String(error))}`);
  }).finally(() => { if (stallArmed) promptStallClock.clear(stallTimer); });

  if (ready.sessionId === null) await checkSessionless(signal);

  const claimFrom = plane.history().length;
  plane.send({
    type: "lease.claim",
    requestId: "lane-start-lease",
    nodeId: command.machine,
    ...(ready.sessionId === null ? { occurrenceId } : { sessionId: ready.sessionId }),
  });
  const granted = await plane.waitFor((message) => {
    if (setupReplyTo(message, "lane-start-lease") === undefined) {
      return undefined;
    }
    if (message.type === "lease.granted") {
      return message;
    }
    throw new Error(`started on ${command.machine}, brief not sent: ${describeSetupReply(message)}`);
  }, signal);
  const initialLease: TrackedLease = "sessionId" in granted
    ? { kind: "session", sessionId: granted.sessionId, epoch: granted.epoch, ownerId: granted.ownerId }
    : { kind: "occurrence", occurrenceId: granted.occurrenceId, epoch: granted.epoch, ownerId: granted.ownerId };
  const leaseNow = () => trackTransferredLease(plane, command.machine, claimFrom, initialLease);
  const waitForInput = (fromIndex: number): Promise<unknown> => waitForKnownInput(plane, command.machine, occurrenceId,
    fromIndex, AbortSignal.any([signal, inputWaitSignal()])).catch((error: unknown) => {
    throw new Error(`started on ${command.machine}, brief not sent: ${command.name} ${(error instanceof Error ? error.message : String(error))}`);
  });
  try {
    const unknownAt = unknownReadingIndex(plane, command.machine, occurrenceId);
    if (unknownAt !== undefined) await waitForInput(unknownAt + 1);
    let sent = await sendBriefOnce(plane, command, ready.sessionId, ready.agentId, occurrenceId, leaseNow().epoch, brief, "lane-start-brief", signal);
    // The guard read the agent's input as unknown; nothing was typed, so one resend after a known reading is safe.
    if ("refusedAt" in sent) {
      await waitForInput(sent.refusedAt);
      sent = await sendBriefOnce(plane, command, ready.sessionId, ready.agentId, occurrenceId, leaseNow().epoch, brief, "lane-start-brief-resend", signal);
      if ("refusedAt" in sent) {
        throw new Error(`started on ${command.machine}, brief not sent: ${command.name} input state still unknown after a known reading and one resend`);
      }
    }
    const { startedBy, sentAt: promptSentAt } = sent;
    onAccepted();
    if (startedBy !== "working") {
      // "text" means the brief's text appeared in the pane, which an unsubmitted input box also shows.
      await plane.waitFor((message) => message.type === "agent.state" && message.occurrenceId === occurrenceId
        && (message.state === "running" || (ready.sessionId === null && message.sessionId !== null && message.state === "waiting"))
        ? true
        : undefined, signal, promptSentAt).catch((error: unknown) => {
        throw new Error(`started on ${command.machine}, brief text seen in the pane but ${command.name} was never seen running: ${(error instanceof Error ? error.message : String(error))}`);
      });
    }
    if (ready.sessionId === null) {
      const sessionWait = inputWaitSignal();
      await plane.waitFor((message) => {
        if (message.type === "agent.gone" && message.occurrenceId === occurrenceId) {
          throw new Error(`started on ${command.machine}, session was not reported: ${command.name} exited (${message.reason})`);
        }
        return message.type === "agent.state" && message.occurrenceId === occurrenceId && message.sessionId !== null ? message : undefined;
      }, AbortSignal.any([signal, sessionWait]), promptSentAt).catch((error: unknown) => {
        if (sessionWait.aborted && !signal.aborted) {
          throw new Error(`started on ${command.machine}, session was not reported after initial brief`, { cause: error });
        }
        throw error;
      });
    }
    return startedBy === "working" ? "seen working" : "text seen, then running";
  } finally {
    const releaseLease = leaseNow();
    plane.send({ type: "lease.release", requestId: "lane-start-release", nodeId: command.machine, epoch: releaseLease.epoch,
      ...(releaseLease.kind === "occurrence" ? { occurrenceId: releaseLease.occurrenceId } : { sessionId: releaseLease.sessionId }) });
    await plane.waitFor((message) => setupReplyTo(message, "lane-start-release"), signal).catch(() => undefined);
  }
}

/** One brief send: how the plane saw it start, or where in the history the guard refused it as input unknown. */
async function sendBriefOnce(
  plane: PlaneConnection,
  command: { machine: string; name: string },
  sessionId: string | null,
  agentId: string,
  occurrenceId: string,
  epoch: number,
  brief: string,
  requestId: string,
  signal: AbortSignal,
): Promise<{ startedBy: "working" | "text"; sentAt: number } | { refusedAt: number }> {
  const sentAt = plane.history().length;
  if (sessionId === null) {
    plane.send({ type: "occurrence.keys", requestId, nodeId: command.machine, agentId, occurrenceId, epoch, data: `${brief}\r` });
  } else {
    plane.send({ type: "session.prompt", requestId, nodeId: command.machine, sessionId, occurrenceId, epoch, prompt: brief });
  }
  const reply = await plane.waitFor((message) => {
    if (setupReplyTo(message, requestId) === undefined || message.type === "prompt.delivered" || message.type === "keys.accepted") {
      return undefined;
    }
    if (message.type === "prompt.accepted") {
      return message;
    }
    if (message.type === "prompt.pending") {
      throw new Error(`started on ${command.machine}, brief written but not seen submitted after ${String(message.waitedMs)} ms`
        + (message.deliveryNote === undefined ? "" : `: ${message.deliveryNote}`));
    }
    if (message.type === "error" && message.code === "operator-session-required") {
      return message;
    }
    throw new Error(`started on ${command.machine}, brief not sent: ${describeSetupReply(message)}`);
  }, signal);
  return reply.type === "prompt.accepted"
    ? { startedBy: reply.startedBy, sentAt }
    : { refusedAt: plane.history().lastIndexOf(reply) + 1 };
}


export async function promptSetupPlaneAgent(plane: PlaneConnection, target: SetupTarget, prompt: string, signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const state = plane.history().findLast(message => (message.type === "agent.state" || message.type === "agent.gone")
    && message.nodeId === target.nodeId && message.agentId === target.agentId && message.occurrenceId === target.occurrenceId && message.paneId === target.paneId);
  if (state?.type !== "agent.state") throw new Error("fleet snapshot has no target");
  if (target.sessionId === null || state.sessionId !== target.sessionId || state.state !== "waiting") {
    throw new Error(`not sent: ${state.name} is not ready for a prompt (${state.state})`);
  }
  const claimId = `setup-check-prompt-claim-${randomUUID()}`;
  const ownerId = plane.history().find(message => message.type === "hello.ack")?.ownerId;
  const claimFrom = plane.history().length;
  plane.send({ type: "lease.claim", requestId: claimId, nodeId: target.nodeId, sessionId: target.sessionId });
  const grant = await plane.waitFor(message => {
    if (message.type === "lease.granted" && (message.ownerId !== ownerId || message.nodeId !== target.nodeId
      || !("sessionId" in message) || message.sessionId !== target.sessionId)) return undefined;
    return setupReplyTo(message, claimId);
  }, signal, claimFrom);
  if (grant.type !== "lease.granted") throw new Error(describeSetupReply(grant));
  const { epoch } = grant;
  const requestId = "setup-check-prompt";
  const fromIndex = plane.history().length;
  try {
    plane.send({ type: "session.prompt", requestId, nodeId: target.nodeId, sessionId: target.sessionId,
      occurrenceId: target.occurrenceId, epoch, prompt });
    return await plane.waitFor(message => {
      if (message.type === "agent.gone" && message.occurrenceId === target.occurrenceId && message.nodeId === target.nodeId) return false;
      if (!("requestId" in message) || message.requestId !== requestId) return undefined;
      if (message.type === "prompt.delivered" || message.type === "prompt.accepted" || message.type === "prompt.pending") {
        if (("nodeId" in message && message.nodeId !== undefined && message.nodeId !== target.nodeId) || !("sessionId" in message)
          || message.sessionId !== target.sessionId || message.epoch !== epoch) throw new Error("Prompt reply names another lease");
        if (message.type === "prompt.delivered") return undefined;
        if (message.type === "prompt.pending") throw new Error(`prompt delivery unconfirmed after ${String(message.waitedMs)} ms${message.deliveryNote === undefined ? "" : `: ${message.deliveryNote}`} (${message.type})`);
        return true;
      }
      throw new Error(`${describeSetupReply(message)} (${message.type})`);
    }, signal, fromIndex);
  } finally {
    if (plane.closedError() === undefined) {
      const releaseId = "setup-check-prompt-release";
      const releaseFrom = plane.history().length;
      plane.send({ type: "lease.release", requestId: releaseId, nodeId: target.nodeId, sessionId: target.sessionId, epoch });
      await plane.waitFor(message => "requestId" in message && message.requestId === releaseId ? true : undefined, signal, releaseFrom).catch(() => undefined);
    }
  }
}

export async function readSetupPlaneAgent(plane: PlaneConnection, target: SetupTarget, signal: AbortSignal,
  retry?: { target: () => SetupTarget; wait: (reply: Extract<ServerMessage, { type: "error" }>) => Promise<void> }): Promise<boolean> {
  let lastRefusal: Extract<ServerMessage, { type: "error" }> | undefined;
  for (;;) {
    const live = retry?.target() ?? target;
    const requestId = "setup-check-read";
    const fromIndex = plane.history().length;
    plane.send({ type: "pane.recent.read", requestId, nodeId: live.nodeId, paneId: live.paneId });
    const reply = await plane.waitFor(message => setupReplyTo(message, requestId), signal, fromIndex).catch(async (error: unknown) => {
      if (signal.aborted && lastRefusal !== undefined && retry !== undefined) await retry.wait(lastRefusal);
      throw error;
    });
    if (reply.type === "error" && retry !== undefined && OFFLINE_CODES.has(reply.code)) { lastRefusal = reply; await retry.wait(reply); continue; }
    if (reply.type !== "pane.recent") throw new Error(describeSetupReply(reply));
    if (reply.nodeId !== live.nodeId || reply.paneId !== live.paneId) throw new Error("pane reply names another lane");
    const state = plane.history().findLast(message => message.type === "agent.state" && message.nodeId === live.nodeId && message.occurrenceId === live.occurrenceId);
    if (reply.text.length === 0) throw new Error(`no recent output for ${state?.type === "agent.state" ? state.name : live.agentId} on ${live.nodeId}`);
    return true;
  }
}

function describeSetupReply(message: ServerMessage): string {
  if (message.type === "error") return `${message.code}: ${message.message}`;
  if (message.type === "lease.rejected") return `lease ${message.reason}`;
  return `unexpected ${message.type}`;
}

/** A refusal the CLI prints as its one line, without the usage block. */
class LaneStartRefusal extends Error {}

function ownLoginProfile(kind: string | undefined): { profile?: null } {
  return kind === "muse" || kind === "gemini" ? { profile: null } : {};
}

function checkLaneTicket(ticket: string | undefined): void {
  if (ticket === undefined) return;
  if (!isLaneTicketKey(ticket)) throw new Error("lane-start-usage");
}

function needsLaunchPins(kind: string | undefined, model: string | undefined, effort: string | undefined): boolean {
  if (kind === undefined) return false;
  if (model === undefined) return true;
  if (effort !== undefined) return false;
  if (kind !== "gemini") return true;
  const suffixStart = model.lastIndexOf("-");
  return suffixStart <= 0 || !agentKindAcceptsEffort(kind, model.slice(suffixStart + 1));
}

function parsePromptSpawnRequest(text: string) {
  const request = parseSpawnRelayRequest(text);
  if (request.startOnly === true) throw new Error("lane-start-usage");
  return request;
}

/** Refuses a start whose lane could never be closed: it has nobody to report to or cannot be reopened. */
function checkOneShot(kind: string | undefined, name: string, { "one-shot": oneShot, managed, standalone }: Readonly<{ "one-shot"?: boolean; managed?: boolean; standalone?: boolean }>): void {
  if (oneShot !== true) return;
  const refusal = oneShotRefusal({ kind, name, managed, hasParent: standalone !== true });
  if (refusal !== undefined) throw new LaneStartRefusal(refusal);
}

function checkOrchestrator(values: Readonly<{ orchestrator?: boolean | undefined; resume?: string | undefined; "one-shot"?: boolean | undefined }>): void {
  if (values.orchestrator !== true) return;
  const refusal = orchestratorStartRefusal({ resumed: values.resume !== undefined, oneShot: values["one-shot"] === true });
  if (refusal !== undefined) throw new LaneStartRefusal(refusal);
}

export function parseLaneStartArguments(args: readonly string[], environment: NodeJS.ProcessEnv = process.env): LaneStartArguments {
  const { values, positionals, tokens } = parseArgs({
    args: [...args], strict: true, allowPositionals: true, tokens: true,
    options: { template: { type: "string" }, machine: { type: "string" }, kind: { type: "string" }, cwd: { type: "string" },
      brief: { type: "string" }, parent: { type: "string" }, "parent-machine": { type: "string" }, model: { type: "string" },
      effort: { type: "string" }, bypass: { type: "boolean" }, managed: { type: "boolean" }, standalone: { type: "boolean" }, ticket: { type: "string" }, resume: { type: "string" },
      "one-shot": { type: "boolean" }, orchestrator: { type: "boolean" } },
  });
  const options = tokens.filter(token => token.kind === "option");
  if (new Set(options.map(token => token.name)).size !== options.length
    || positionals.length !== 2 || positionals[0] !== "start" || positionals[1]?.trim() === ""
    || values.brief === undefined || values.brief.trim() === ""
    || Object.values(values).some(value => typeof value === "string" && value.trim() === "")) throw new Error("lane-start-usage");
  const template = values.template === undefined ? undefined : loadLaneTemplate(values.template, environment);
  const machine = values.machine ?? template?.machine;
  const rawKind = values.kind ?? template?.kind;
  const normalizedKind = supportedAgentKindFor(rawKind);
  const model = values.model ?? template?.model;
  const effort = values.effort ?? template?.effort;
  if ((machine === undefined && values.resume !== undefined)
    || (values.managed === true && values.ticket === undefined)
    || (values.standalone === true && values.parent !== undefined)) throw new Error("lane-start-usage");
  checkLaneTicket(values.ticket);
  checkOneShot(normalizedKind, positionals[1]!, values);
  checkOrchestrator(values);
  if (values.resume === undefined && needsLaunchPins(normalizedKind, model, effort)) {
    throw new LaneStartRefusal("lane start needs --model and --effort (pass both, or a --template that sets both)");
  }
  const request = parsePromptSpawnRequest(JSON.stringify({
    relay: 1, name: positionals[1], kind: normalizedKind ?? rawKind,
    ...(machine === undefined ? { placement: lanePlacement(undefined) } : { nodeId: machine }),
    workingDirectory: values.cwd ?? template?.folder, firstPrompt: "validate", ...ownLoginProfile(normalizedKind),
    ...(values.parent === undefined ? {} : { parentName: values.parent }),
    ...(values["parent-machine"] === undefined ? {} : { parentNode: values["parent-machine"] }),
    ...(model === undefined ? {} : { model }),
    ...(effort === undefined ? {} : { effort }),
    ...(values.resume === undefined ? {} : { resumeSessionId: values.resume }),
    ...(values.bypass === true ? { permissionMode: "bypass" } : {}),
    oneShot: values["one-shot"] === true,
    orchestrator: values.orchestrator,
  }));
  const { relay, firstPrompt, profile, placement, ticket, ...launch } = { placement: undefined, ticket: undefined, ...request };
  void relay; void firstPrompt; void profile; void placement; void ticket;
  return { ...launch, briefPath: values.brief, ...(values.managed === true ? { managed: true } : {}),
    ...(values.standalone === true ? { standalone: true } : {}), ...(values.ticket === undefined ? {} : { ticket: values.ticket }) };
}

async function callerParent(config: CairnConfig, environment: NodeJS.ProcessEnv,
  readAgents: () => Promise<readonly FleetAgent[]>): Promise<string | undefined> {
  const pane = environment.HERDR_PANE_ID;
  if (pane === undefined || pane.trim() === "") return undefined;
  const result = await execute("herdr", ["agent", "get", pane], {
    env: environment, timeout: config.spawn.daemonCallTimeoutMilliseconds, maxBuffer: 1024 * 1024, windowsHide: true,
  });
  const parsed = JSON.parse(result.stdout) as { result?: { agent?: { name?: unknown; pane_id?: unknown; role?: unknown } } };
  const candidate = parsed.result?.agent;
  if (typeof candidate?.name !== "string" || candidate.name.trim() === ""
    || candidate.pane_id !== pane) throw new Error("parent-unconfirmed");
  const role = isAgentRole(candidate.role) ? candidate.role : roleForAgentName(candidate.name);
  if (isGroupLeader(role)) return candidate.name;
  const agents = await readAgents();
  if (isGroupLeader(agents.find(agent => agent.paneId === pane && agent.name === candidate.name)?.role)) return candidate.name;
  const leads = (name: string) => {
    const rows = agents.filter(agent => agent.name === name);
    return isGroupLeader((rows.length === 1 ? rows[0]?.role : undefined) ?? roleForAgentName(name));
  };
  const roster = await readWritableDispatchRoster(resolveDispatchRosterPath(config.fleet.dispatchRosterPath, environment));
  return parentOrchestrator(candidate.name, candidate.pane_id, config.daemon.nodeId, roster, leads);
}

function parentOrchestrator(name: string, pane: string, nodeId: string, roster: WritableDispatchRoster,
  leads: (name: string) => boolean): string | undefined {
  const entry = roster.agents[name];
  if (entry === undefined) return undefined;
  if ((entry.pane !== undefined && entry.pane !== pane) || (entry.parentNode !== undefined && entry.parentNode !== nodeId)) {
    throw new Error("parent-unconfirmed");
  }
  const visited = new Set([name]);
  let parentName = entry.parentName;
  while (!visited.has(parentName)) {
    visited.add(parentName);
    if (leads(parentName)) return parentName;
    const parent = roster.agents[parentName];
    if (parent === undefined || parent.parentNode !== undefined && parent.parentNode !== nodeId) throw new Error("parent-unconfirmed");
    parentName = parent.parentName;
  }
  throw new Error("parent-unconfirmed");
}

function reasonLine(code: string, message: string | undefined): string {
  return `cairn: ${code}${message === undefined ? "" : `: ${message}`}`;
}

function describeGrouping(parent: string | { name: string } | undefined, unconfirmed: boolean): string {
  if (unconfirmed) return " (grouping unconfirmed)";
  return parent === undefined ? " standalone" : ` under ${typeof parent === "string" ? parent : parent.name}`;
}

function rereadFailureCause(reply: SpawnRelayReply): string {
  return ("message" in reply ? reply.message : undefined) ?? (reply.outcome === "refused" ? reply.code : reply.outcome);
}

async function rereadManagedGrouping(read: (signal: AbortSignal) => Promise<SpawnRelayReply>, cancellation: AbortSignal | undefined) {
  let failure = "cancelled";
  for (let attempt = 0; attempt < 2 && !cancellation?.aborted; attempt += 1) {
    const deadline = AbortSignal.timeout(CONNECT_RETRY_BUDGET_MILLISECONDS / 2);
    const signal = cancellation === undefined ? deadline : AbortSignal.any([cancellation, deadline]);
    try {
      const reply = await read(signal);
      if (reply.outcome === "placement" && reply.status === "replay" && reply.message === undefined) {
        return reply.result === undefined ? { kind: "legacy" as const } : { kind: "receipt" as const, receipt: reply.result };
      }
      failure = deadline.aborted ? "local-socket-timeout" : rereadFailureCause(reply);
    } catch (error) {
      failure = deadline.aborted ? "local-socket-timeout" : failureDetail(error) ?? "unexpected-error";
    }
  }
  return { kind: "failed" as const, failure };
}

async function reportManagedStart(result: SpawnRelayReply, read: ((signal: AbortSignal) => Promise<SpawnRelayReply>) | undefined,
  grouping: Awaited<ReturnType<typeof observeManagedGrouping>> | undefined, lane: PrintedLane,
  options: StartOptions, endLine: () => void,
): Promise<{ exitCode: number; ungrouped?: true }> {
  const reply = replayedLane(result);
  const { name, parentName } = lane;
  if (!("agentId" in reply)) {
    endLine();
    return { exitCode: printReply(reply, lane, "", options, true) };
  }
  if (grouping === undefined) {
    endLine();
    return { exitCode: printReply(reply, lane, describeGrouping(undefined, false), options, true) };
  }
  const reread = read === undefined ? undefined : await rereadManagedGrouping(read, options.signal);
  const receipt = reread?.kind === "receipt" ? reread.receipt
    : reread === undefined && result.outcome === "placement" && result.status === "replay" ? result.result : undefined;
  const matched = reread?.kind === "legacy" || (receipt !== undefined && receipt.nodeId === reply.nodeId && receipt.paneId === reply.paneId
    && receipt.occurrenceId === reply.occurrenceId && (receipt.cairnAgentId ?? receipt.agentId) === reply.agentId);
  if (matched && receipt?.groupingStatus === "ungrouped") {
    endLine();
    options.laneMayRun();
    printNotGrouped(name, reply, receipt.groupingReason, "", options.print, options.warn);
    printRole(reply, lane, options.print, options.warn);
    return { exitCode: 1, ungrouped: true };
  }
  const observedParent = matched
    ? await grouping.confirm(reply, result !== reply, receipt).catch(() => undefined) : undefined;
  endLine();
  const groupingText = observedParent !== undefined && (observedParent.name !== parentName || observedParent.nodeId !== grouping.namedParentNode)
    ? ` under ${observedParent.name} on ${observedParent.nodeId} (leader of ${parentName})`
    : describeGrouping(observedParent, observedParent === undefined);
  const exitCode = printReply(reply, lane, groupingText, options, true);
  if (reread?.kind === "failed") options.warn(reasonLine("grouping reread failed", reread.failure));
  if (observedParent === undefined) options.warn("cairn: grouping unconfirmed");
  return { exitCode: observedParent === undefined ? 1 : exitCode };
}

function printNotGrouped(name: string, lane: Readonly<{ nodeId: string; paneId: string }>, reason: string | undefined, brief: string,
  print: (line: string) => void, warn: (line: string) => void): void {
  print(`started, not grouped: ${name} on ${lane.nodeId} in ${lane.paneId}${brief}`);
  warn(`cairn: ${reason ?? "parent link unconfirmed"}`);
}

function warnRefusedStart(reply: Extract<SpawnRelayReply, { outcome: "refused" }>, warn: (line: string) => void): number {
  warn(reasonLine(reply.code, reply.message));
  if (reply.code === "mcp-list-unavailable") warn("Nothing started. Safe to retry.");
  return 1;
}

// The sidecar sends the unrecorded value when neither the request nor a saved record named one.
function printLaunched({ model, effort }: Readonly<{ model?: string | undefined; effort?: string | undefined }>, print: (line: string) => void): void {
  const named = (value: string | undefined) => value === undefined || value === UNRECORDED_LAUNCH_VALUE ? "machine default" : value;
  if (model !== undefined) print(`model ${named(model)}, effort ${named(effort)}`);
}

function printStartedLane(reply: Extract<SpawnRelayReply, { agentId: string }>, name: string, { grouping, ungrouped }: Readonly<{ grouping: string; ungrouped: boolean }>,
  print: (line: string) => void, warn: (line: string) => void): void {
  if (ungrouped) printNotGrouped(name, reply, reply.groupingReason, describeBrief(reply), print, warn);
  else print(`started ${name} on ${reply.nodeId} in ${reply.paneId}${grouping}${describeBrief(reply)}`);
  print(`Cairn agent ID ${reply.agentId}`);
  print(`workspace trust: ${reply.trustSeeded ?? "unreported"}`);
  if (reply.route !== undefined) print(`route: ${reply.route === "gateway" ? "gateway" : "own sign-in"}`);
  printLaunched(reply, print);
  printOwnCopy(reply, print);
  if (reply.modelUnchecked === true) warn("cairn: screen could not be read; model was not checked");
}

function printOwnCopy({ ownCopy, ownCopyLine }: Extract<SpawnRelayReply, { agentId: string }>, print: (line: string) => void): void {
  if (ownCopyLine !== undefined) print(ownCopyLine);
  if (ownCopy === undefined) return;
  print(`own copy: ${ownCopy.folder} on ${ownCopy.branch}`);
  for (const folder of ownCopy.others) print(`another copy for this ticket: --cwd ${folder}`);
}

function warnUndelivered(reply: Exclude<SpawnRelayReply, { outcome: "placement" | "refused" | "started" }>, guarded: boolean,
  warn: (line: string) => void): void {
  if ("reasonCode" in reply && reply.reasonCode !== undefined && PERSON_GATES.has(reply.reasonCode)) {
    warn(`${reply.reasonCode}: answer it in pane ${reply.paneId}, then send the brief with this final line:`);
    warn("DONE report parent unverified");
  }
  const action = guarded && !("agentId" in reply) ? "; repeat the same command and brief" : "";
  warn(`cairn: ${reply.outcome}${"reasonCode" in reply && reply.reasonCode !== undefined ? `: ${reply.reasonCode}` : ""}${action}`);
}

/** The one place that says "do not retry", so no reason line carries the advice. */
function retryAdvice(warn: (line: string) => void) {
  let running = false;
  return { laneMayRun: () => { running = true; },
    conclude: (exitCode: number) => { if (running && exitCode !== 0) warn("cairn: do not retry"); } };
}

type ReplyOutput = Readonly<Pick<LaneStartOptions, "print" | "warn"> & { laneMayRun: () => void }>;
type StartOptions = LaneStartOptions & ReplyOutput;

type PrintedLane = Readonly<{ name: string; parentName: string | undefined; orchestrator?: true | undefined }>;

/** Says what became of the role for any reply that may have started an agent. */
function printRole(reply: SpawnRelayReply, { name, orchestrator }: PrintedLane, print: ReplyOutput["print"], warn: ReplyOutput["warn"]): void {
  if (reply.outcome === "refused" || reply.outcome === "placement") return;
  const role = "orchestratorRole" in reply ? reply.orchestratorRole : undefined;
  if (role === "set") print("Role set: Orchestrator");
  else if (role === "not-set") warn("cairn: started, role not set");
  else if (orchestrator === true) {
    const machine = "nodeId" in reply && reply.nodeId !== undefined ? ` --machine ${reply.nodeId}` : "";
    warn(`cairn: role not confirmed; run cairn director role set ${name}${machine}`);
  }
}

function printReply(reply: SpawnRelayReply, lane: PrintedLane, grouping: string, { print, warn, laneMayRun }: ReplyOutput,
  guarded: boolean): number {
  if (reply.outcome === "placement") return printPlacementReply(reply, warn);
  if (reply.outcome === "refused") return warnRefusedStart(reply, warn);
  // An unguarded start with no agent ID may still have opened a pane; a guarded one repeats under its start ID.
  if ("agentId" in reply || !guarded) laneMayRun();
  // The roster write also runs for a start with no parent; only a parent that was asked for can be missing.
  const ungrouped = lane.parentName !== undefined && "agentId" in reply && reply.groupingStatus === "ungrouped";
  if ("agentId" in reply) {
    printStartedLane(reply, lane.name, { grouping, ungrouped }, print, warn);
  } else {
    print(`agent may be starting${reply.nodeId === undefined ? "" : ` on ${reply.nodeId}`}${reply.paneId === undefined ? "" : ` in ${reply.paneId}`}`);
    if (reply.code !== undefined) warn(reasonLine(reply.code, reply.message));
  }
  printRole(reply, lane, print, warn);
  if (reply.outcome === "started") {
    print("brief submitted");
    if (grouping === " standalone") print("No parent orchestrator");
    return ungrouped ? 1 : 0;
  }
  warnUndelivered(reply, guarded, warn);
  return 1;
}

function printPlacementReply(reply: Extract<SpawnRelayReply, { outcome: "placement" }>, warn: (line: string) => void): number {
  warn(reasonLine("placement", reply.message ?? reply.reason ?? (reply.status === "confirm" ? "Launch route changed" : "Start unconfirmed")));
  if ((reply.status === "replay" && reply.message !== undefined) || reply.message === "Start ID already used") {
    warn("Confirm no lane started before choosing a new lane name.");
  } else if (reply.status !== "reusable") warn("Repeat the same command and brief.");
  return 1;
}

function describeBrief(reply: Extract<SpawnRelayReply, { agentId: string }>): string {
  if (reply.outcome === "started") return "";
  if (reply.outcome === "started-not-delivered") return "; brief not delivered";
  if (reply.reasonCode === "brief-in-composer") return `; brief typed, not submitted in pane ${reply.paneId}`;
  return reply.reasonCode === "start-not-observed" ? "; brief sent, start not seen" : "; brief delivery unconfirmed";
}

/**
 * Git Bash rewrites an argument such as /opt/work to C:/Program Files/Git/opt/work before Node
 * sees it, so a POSIX path meant for another machine arrives as a Windows path. Map it back.
 */
export function undoGitBashPathConversion(path: string, environment: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string {
  const exePath = environment.EXEPATH;
  if (platform !== "win32" || exePath === undefined || exePath === "" || environment.MSYS_NO_PATHCONV !== undefined) return path;
  const gitRoot = (win32.basename(exePath).toLowerCase() === "bin" ? win32.dirname(exePath) : exePath).replaceAll("\\", "/").replace(/\/+$/u, "");
  const candidate = path.replaceAll("\\", "/");
  const underRoot = candidate.slice(0, gitRoot.length).toLowerCase() === gitRoot.toLowerCase() && candidate[gitRoot.length] === "/";
  return underRoot ? candidate.slice(gitRoot.length) : path;
}

function failureDetail(error: unknown): string | undefined {
  if (error instanceof LaneBriefError) return error.kind;
  if (error instanceof LaneCheckReason) return error.message;
  if (error instanceof ConfigResolutionError) return error.failure ?? "config-resolution-failed";
  if (!(error instanceof Error)) return "unexpected-error";
  if (error instanceof SyntaxError) return "invalid-json";
  const code = "code" in error ? error.code : undefined;
  if (typeof code === "string" && Object.hasOwn(osConstants.errno, code)) return code;
  const known = ["parent-unconfirmed", "invalid-ticketed-lane-name", "lane-approval-unavailable", "lane-approval-unconfirmed",
    LANE_APPROVAL_CHECKER_MISSING, "lane-approval-check-failed", "managed-feed-refused", "managed-feed-requires-tls", "spawn-relay-invalid-fields", "spawn-relay-invalid-json", "spawn-relay-too-large",
    "spawn-relay-private-path-required", "spawn-relay-credential-changed", "spawn-relay-credential-invalid",
    "local-auth-server-proof", "local-auth-server-invalid", "local-auth-not-ready",
    "local-socket-failed", "local-socket-ended", "local-socket-timeout", "local-socket-too-large", "local-socket-extra-bytes",
    "lane-placement-invalid-offer", "lane-placement-unexpected-node", "lane-start-state-unavailable", "lane-start-ticket-mismatch"];
  return known.includes(error.message) ? error.message : "unexpected-error";
}

function storedRolesFailure(error: unknown): string | undefined {
  if (error instanceof LaneParentFeedUnavailable) return error.message;
  const cause = error instanceof PlaneConnectionError ? error.connectCause : undefined;
  return cause === undefined ? failureDetail(error) : describeConnectCause(cause);
}

type LaneStartOptions = ProgressContext & Readonly<{
  clock?: AdmissionClock;
  /** When this invocation began, in epoch milliseconds; a start settled since then is replayed, not repeated. */
  invokedAt?: number;
  environment: NodeJS.ProcessEnv; print(line: string): void; warn(line: string): void;
  checkPane?: PaneCheck;
}>;

/** Reads, for each send, the pane that names the brief's sender. Without a proven pane the start still goes out. */
function senderPaneReader(options: LaneStartOptions, endLine: () => void): () => Promise<{ senderPane?: string }> {
  let warned = false;
  return async () => {
    const caller = callerPane(options.environment);
    const refused = "refusal" in caller ? caller : await (options.checkPane ?? createPaneCheck(options.environment))(caller.paneId);
    if (refused === undefined) return "paneId" in caller ? { senderPane: caller.paneId } : {};
    if (!warned) {
      endLine();
      options.warn(`cairn: the brief will show no sender: ${CALLER_PANE_REFUSALS[refused.refusal]}${"cause" in refused ? ` (${refused.cause})` : ""}`);
      options.warn("cairn: if you are the director, the operator has to tick this crew");
    }
    warned = true;
    return {};
  };
}

/** With --orchestrator the send itself proves and names the pane. */
const startPaneReader = (command: LaneStartArguments, options: LaneStartOptions, endLine: () => void) =>
  command.orchestrator === true ? () => Promise.resolve({}) : senderPaneReader(options, endLine);

/** An --orchestrator start cannot send from a pane it cannot prove. */
class OrchestratorPaneError extends Error {}

async function provenPane(options: LaneStartOptions): Promise<string> {
  const caller = callerPane(options.environment);
  if ("refusal" in caller) throw new OrchestratorPaneError(CALLER_PANE_REFUSALS[caller.refusal]);
  if (!("paneId" in caller)) throw new OrchestratorPaneError("run it in a Herdr pane");
  const refused = await (options.checkPane ?? createPaneCheck(options.environment))(caller.paneId);
  if (refused !== undefined) throw new OrchestratorPaneError(CALLER_PANE_REFUSALS[refused.refusal]);
  return caller.paneId;
}

/** Prints the lane checker's note on its own line, below any open progress line. */
const checkNote = (options: LaneStartOptions, endLine: () => void) => (line: string): void => {
  endLine();
  options.warn(`cairn: lane check: ${line}`);
};

async function runGuardedLaneStart(
  command: LaneStartArguments, ticket: string, firstPrompt: string, invokedAt: number,
  connector: NonNullable<CairnConfig["connector"]>, credential: MachineCredential,
  sendOnce: (request: LaneSpawnRequest, signal?: AbortSignal) => Promise<SpawnRelayReply>,
  retryStaleFence: (attempt: () => Promise<SpawnRelayReply>) => Promise<SpawnRelayReply>, options: StartOptions,
  endLine: () => void, setStage: (stage: string) => void,
): Promise<number> {
  const planeRetry: PlaneRetryOptions = { clock: options.clock ?? admissionClock, report: line => {
    endLine();
    try { options.progress?.write(`${line}\n`); } catch { /* Progress is advisory. */ }
  } };
  // The connector and the sidecar's spawn path both answer machine-not-connected before creating a pane,
  // and the start ID makes a resend idempotent.
  const send = (request: LaneSpawnRequest) => retryConnect(() => sendOnce(request),
    reply => reply.outcome === "refused" && reply.code === "machine-not-connected" ? reply.code : undefined,
    { clock: planeRetry.clock, signal: options.signal, onRetry: (cause, elapsed) => {
      const line = planeWaitLine(cause, elapsed);
      if (line !== undefined) planeRetry.report?.(line);
    } });
  const { briefPath, ticket: passedTicket, nodeId, parentName, managed, standalone, ...launch } = command;
  void managed;
  void briefPath; void passedTicket;
  if (parentName === undefined && standalone !== true) throw new Error("parent-unconfirmed");
  setStage("lane check");
  const name = ticketedManagedLaneName(ticket, launch.name);
  const stateRoot = connector.paths.stateRoot;
  setStage("request-invalid");
  const parsed = parseSpawnRelayRequest(JSON.stringify({ ...launch, name, relay: 1, firstPrompt, parentName, ticket,
    ...ownLoginProfile(launch.kind), placement: lanePlacement(nodeId) }));
  if (!("placement" in parsed)) throw new Error("spawn-relay-invalid-fields");
  setStage("lane-start-state-unavailable");
  const journal = openLaneStartJournal(stateRoot, credential.nodeId, parsed, ticket, invokedAt);
  const profileRequired = parsed.kind !== "muse" && parsed.kind !== "gemini" && parsed.resumeSessionId === undefined;
  const readProfile = () => readVerifiedAgentProfile(stateRoot, credential.nodeId);
  const withProfile = (identity: AgentProfileIdentity | null) => identity === null || parsed.kind === "muse" || parsed.kind === "gemini"
    ? parsed : { ...parsed, profile: { identity } };
  const replay = async (saved: SavedLaneStart): Promise<number> => {
    const current = saved.kind === "legacy" && profileRequired ? readProfile() : undefined;
    const identity = saved.kind === "recorded" ? saved.identity
      : !profileRequired ? null : current?.status === "verified" ? current.profile.identity : undefined;
    if (identity !== undefined) {
      setStage("spawn-relay-unavailable");
      const result = await readLanePlacement({ ...withProfile(identity),
        placement: { ...parsed.placement, startId: saved.startId } }, send);
      const reply = replayedLane(result);
      if (reply !== result) {
        endLine();
        return printReply(reply, { name, parentName: parsed.parentName, orchestrator: parsed.orchestrator }, describeGrouping(undefined, parsed.parentName !== undefined), options, true);
      }
      if (result.outcome === "placement" && result.status === "replay") {
        if (result.ended === true) journal.clear(saved.startId);
        endLine();
        return printPlacementReply(result, options.warn);
      }
    }
    endLine();
    options.warn(saved.kind === "legacy" ? "cairn: previous start from an older CLI is unconfirmed" : "cairn: previous start is unconfirmed");
    options.warn("Confirm no lane started before choosing a new lane name.");
    return 1;
  };
  try {
    if (journal.saved !== undefined) return await replay(journal.saved);
    setStage("lane check");
    await checkLane(command, options.environment, options.signal, checkNote(options, endLine));
    const profile = profileRequired ? readProfile() : undefined;
    if (profile !== undefined && profile.status !== "verified") {
      options.warn(`cairn: ${profile.status === "absent" ? "profile-missing" : "profile-unverified"}`);
      return 1;
    }
    const identity = profile === undefined ? null : profile.profile.identity;
    const request = withProfile(identity);
    setStage("parent-unconfirmed");
    const grouping = parentName === undefined ? undefined
      : await observeManagedGrouping(connector.uplink, credential, { name: parentName, node: launch.parentNode }, nodeId, options.signal, planeRetry);
    try {
      let recovered: SavedLaneStart | undefined;
      let committedStart: PlacementRequest | undefined;
      setStage("spawn-relay-unavailable");
      let attempts = 0;
      const readSenderPane = startPaneReader(command, options, endLine);
      // The sidecar spends a start ID as soon as it creates a pane; a stale-fence retry takes a new ID and a fresh offer.
      const result = await retryStaleFence(() => {
        const attempt = attempts++ === 0 ? request : { ...request, placement: lanePlacement(nodeId) };
        return requestLanePlacement(attempt, send, async (offer, resumeOfferProof) => {
          setStage("lane-start-state-unavailable");
          const marked = journal.mark(attempt.placement.startId, identity);
          if (marked.kind === "replay") {
            recovered = marked.saved;
            return { relay: 1, outcome: "placement", status: "replay" };
          }
          const committed = { ...attempt, placement: { ...attempt.placement, startId: marked.startId } };
          endLine();
          options.print(`Launch route on ${offer.nodeId}: ${offer.route.label}`);
          setStage("spawn-relay-unavailable");
          const reply = await confirmLanePlacement({ ...committed, ...await readSenderPane() }, offer, send, resumeOfferProof)
            .catch((error: unknown) => {
              // Refused before it left, so the same start may be run again.
              if (error instanceof OrchestratorPaneError) journal.clear(marked.startId);
              throw error;
            });
          setStage("lane-start-state-unavailable");
          if ("agentId" in reply) committedStart = committed;
          else if (confirmedLaneReusable(committed, offer, reply)) journal.clear(marked.startId);
          return reply;
        });
      });
      if (recovered !== undefined) {
        grouping?.close();
        return await replay(recovered);
      }
      const committed = committedStart;
      const { exitCode, ungrouped } = await reportManagedStart(result,
        committed === undefined ? undefined : signal => readLanePlacement(committed, payload => sendOnce(payload, signal)),
        grouping, { name, parentName, orchestrator: command.orchestrator }, options, endLine);
      if (committed !== undefined && (ungrouped || result.outcome === "started" || result.outcome === "started-not-delivered")) {
        setStage("lane-start-state-unavailable");
        journal.settle(committed.placement.startId, Math.floor(performance.timeOrigin + performance.now()));
      }
      return exitCode;
    } finally { grouping?.close(); }
  } finally { journal.close(); }
}

// The connector refuses a start whose fence it has not settled yet (first start after a restart); the sidecar closed the empty pane.
async function sendAfterStaleFence(socket: string, key: Buffer, options: LaneStartOptions,
  sendOnce: () => Promise<SpawnRelayReply>): Promise<SpawnRelayReply> {
  let last: SpawnRelayReply | undefined;
  return await retryAfterFenceRefusal(socket, key, options.clock ?? admissionClock, options.signal ?? new AbortController().signal,
    FENCE_CEILING_MILLISECONDS, async () => (last = await sendOnce()), reply => reply.outcome === "refused" && reply.code === "stale-fence",
  ).catch((error: unknown) => {
    // Only a fence that never settled leaves the first refusal as the answer; any other error is its own failure.
    if (last === undefined || !(error instanceof Error) || error.message !== FENCE_NOT_READY) throw error;
    return last;
  });
}

async function runLocalResume(args: readonly string[], options: LaneStartOptions): Promise<number> {
  let target: ReturnType<typeof parseLocalResume>;
  try {
    const { positionals, values } = parseArgs({ args: [...args], allowPositionals: true, options: {
      kind: { type: "string" }, pane: { type: "string" }, terminal: { type: "string" },
      cwd: { type: "string" }, session: { type: "string" }, "permission-mode": { type: "string" },
    } });
    if (positionals.length === 1) target = parseLocalResume({
      type: "session.resume", kind: supportedAgentKindFor(values.kind) ?? values.kind, name: positionals[0], paneId: values.pane, terminalId: values.terminal,
      sessionId: values.session,
      ...(values.cwd === undefined ? {} : { cwd: undoGitBashPathConversion(values.cwd, options.environment) }),
      ...(values["permission-mode"] === undefined ? {} : { permissionMode: values["permission-mode"] }),
    });
  } catch { target = undefined; }
  if (target === undefined) { options.warn(`Invalid lane resume command\n${LANE_START_USAGE}`); return 2; }
  const resume = target;
  try {
    return await installWait(options, "Resuming session", options.clock ?? admissionClock, async () => {
      const config = await loadConfig({ environment: options.environment, onWarning: options.warn });
      const connector = config.connector;
      if (connector === undefined) throw new Error("Connector is unavailable.");
      const { stateRoot } = connector.paths;
      const key = await loadSpawnRelayKey(connector.uplink.credentialPath, stateRoot);
      const timeout = AbortSignal.timeout(LOCAL_RESUME_BUDGET_MS + 5_000);
      const signal = options.signal === undefined ? timeout : AbortSignal.any([options.signal, timeout]);
      let notice: Awaited<ReturnType<typeof requestLocalResume>>;
      try { notice = await requestLocalResume(resolveSpawnRelaySocketPath(stateRoot), key, resume, signal); }
      finally { key.fill(0); }
      options.print("Session resumed.");
      if (notice === "launch-settings-unavailable") options.print("No mode, model or effort was recorded for it.");
      return 0;
    });
  } catch (error: unknown) {
    options.warn(error instanceof Error ? error.message : "Session resume failed.");
    return 1;
  }
}

/** set-parent, set-ticket, stop and not-back, which act through this machine's lane connection to the plane. */
function runLanePlaneCommand(args: readonly string[], options: LaneStartOptions): Promise<number> | undefined {
  const connect = (signal: AbortSignal, report: (line: string) => void) => connectLanePlane(options.environment, signal, report);
  if (args[0] === "set-parent") return runLaneSetParentCommand(args.slice(1), { ...options, connect });
  if (args[0] === "set-ticket") return runLaneSetTicketCommand(args.slice(1), { ...options, connect });
  if (args[0] === "stop") return runLaneStopCommand(args.slice(1), { ...options, connect });
  if (args[0] === "not-back") return runLaneNotBackCommand(args.slice(1), { ...options, connect });
  if (args[0] === "pull-request") return runLanePullRequestCommand(args.slice(1), options);
  return undefined;
}

/** `agent command`, which sends through the same lane connection as the lane commands above. */
export function runAgentCommand(args: readonly string[], options: LaneStartOptions): Promise<number> {
  return runAgentCommandCommand(args, { ...options,
    connect: (signal, report) => connectLanePlane(options.environment, signal, report) });
}

export async function runLaneStartCommand(commandArgs: readonly string[], options: LaneStartOptions): Promise<number> {
  let loadedConfig: Promise<CairnConfig> | undefined;
  const readConfig = () => loadedConfig ??= loadConfig({ environment: options.environment, onWarning: options.warn });
  const loadRelayIdentity = async () => {
    const { connector } = await readConfig();
    if (connector === undefined) throw new Error("Connector is unavailable.");
    return loadSpawnRelayKey(connector.uplink.credentialPath, connector.paths.stateRoot, { includeCredential: true });
  };
  const historyOptions = { ...options, readConfig, loadRelayIdentity };
  const reopened = commandArgs[0] === "reopen" ? await resolveLaneReopen(commandArgs, historyOptions) : commandArgs;
  if (typeof reopened === "number") return reopened;
  const args = reopened;
  switch (args[0]) {
    case "canary": {
      const started = process.hrtime.bigint();
      const exitCode = await runLaneCanaryCommand(args.slice(1), historyOptions);
      await emitCommandRun("lane-canary", started, exitCode, options.environment);
      return exitCode;
    }
    case "recent": return await runLaneRecentCommand(args, historyOptions);
    case "templates": return runLaneTemplatesCommand(args, options);
  }
  const planeCommand = runLanePlaneCommand(args, options);
  if (planeCommand !== undefined) return planeCommand;
  const resume = args[0] === "resume";
  const invokedAt = options.invokedAt ?? Math.floor(performance.timeOrigin);
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let stage = "options";
  const advice = retryAdvice(options.warn);
  const start: StartOptions = { ...options, laneMayRun: advice.laneMayRun };
  try {
    if (resume) {
      exitCode = await runLocalResume(args.slice(1), options);
      return exitCode;
    }
    let command: LaneStartArguments;
    try { command = parseLaneStartArguments(args, options.environment); }
    catch (error: unknown) {
      if (error instanceof LaneTemplateError) { options.warn(`cairn: ${error.message}`); exitCode = 1; return exitCode; }
      options.warn(error instanceof LaneStartRefusal ? `cairn: ${error.message}` : `cairn: invalid lane start command\n${LANE_START_USAGE}`);
      exitCode = 2;
      return exitCode;
    }
    return await installWait(options, "starting lane", options.clock ?? admissionClock, async endLine => {
      command = { ...command, workingDirectory: undoGitBashPathConversion(command.workingDirectory, options.environment) };
      const { briefPath, ticket, nodeId, managed, standalone, ...launch } = command;
      stage = "brief-unreadable";
      const firstPrompt = await readLaneBrief(briefPath);
      stage = "config-unavailable";
      const config = await readConfig();
      const connector = config.connector;
      if (connector === undefined) { options.warn("cairn: connector not configured"); return exitCode; }
      stage = "spawn-relay-unavailable";
      const { credential, key } = await loadRelayIdentity();
      try {
        stage = "parent-unconfirmed";
        // Only the plane knows stored roles; without it the agent names still decide.
        const readAgents = async () => {
          try {
            return await readLocalFleetAgents(connector.uplink, credential, options.signal);
          } catch (error: unknown) {
            endLine();
            options.warn(reasonLine("stored roles unavailable", storedRolesFailure(error)));
            return [];
          }
        };
        const parentName = standalone === true ? command.parentName
          : command.parentName ?? await callerParent(config, options.environment, readAgents);
        if (ticket !== undefined && standalone !== true && parentName === undefined) {
          throw new Error("parent-unconfirmed");
        }
        stage = "spawn-relay-unavailable";
        const socket = resolveSpawnRelaySocketPath(connector.paths.stateRoot);
        // The host takes --orchestrator only from the director's proven pane, on every message of the start.
        const send = async (payload: LaneSpawnRequest, signal?: AbortSignal) => {
          const director = command.orchestrator === true ? { senderPane: await provenPane(options) } : {};
          return await requestSpawnRelay(socket, key, { ...payload, ...director }, signal === undefined ? undefined : () => signal);
        };
        if (command.oneShot && parentName === undefined) { options.warn(`cairn: ${ONE_SHOT_NEEDS_PARENT}`); return exitCode = 2; }
        if (managed && ticket !== undefined) {
          const managedCommand = parentName === undefined ? command : { ...command, parentName };
          exitCode = await runGuardedLaneStart(managedCommand, ticket, firstPrompt, invokedAt, connector, credential, send,
            attempt => sendAfterStaleFence(socket, key, options, attempt), start, endLine, value => { stage = value; });
          return exitCode;
        }
        stage = "lane check";
        await checkLane(command, options.environment, options.signal, checkNote(options, endLine));
        stage = "request-invalid";
        const targetNode = nodeId ?? credential.nodeId;
        const request = parsePromptSpawnRequest(JSON.stringify({ ...launch, relay: 1, firstPrompt, nodeId: targetNode,
          ...ownLoginProfile(launch.kind), ...(ticket === undefined ? {} : { ticket }),
          ...(parentName === undefined ? {} : { parentName }) }));
        stage = "parent-unconfirmed";
        const grouping = ticket === undefined || parentName === undefined ? undefined
          : await observeManagedGrouping(connector.uplink, credential, { name: parentName, node: launch.parentNode }, targetNode, options.signal);
        try {
          stage = "spawn-relay-unavailable";
          const readSenderPane = startPaneReader(command, options, endLine);
          const result = await sendAfterStaleFence(socket, key, options, async () => send({ ...request, ...await readSenderPane() }));
          const reply = replayedLane(result);
          const observedParent = grouping === undefined || !("agentId" in reply) ? parentName
            : await grouping.confirm(reply, result !== reply).catch(() => undefined);
          endLine();
          const groupingUnconfirmed = grouping !== undefined && "agentId" in reply && observedParent === undefined;
          exitCode = printReply(reply, { name: request.name, parentName, orchestrator: command.orchestrator }, describeGrouping(observedParent, groupingUnconfirmed), start, false);
          if (groupingUnconfirmed) {
            options.warn("cairn: grouping unconfirmed");
            exitCode = 1;
          }
          return exitCode;
        } finally { grouping?.close(); }
      } finally { key.fill(0); }
    }, code => code === 0);
  } catch (error: unknown) {
    if (error instanceof OrchestratorPaneError) options.warn(`cairn: --orchestrator needs the director's own pane: ${error.message}`);
    else if (error instanceof LaneParentNotFound) options.warn(reasonLine("parent-not-found", error.message));
    else if (error instanceof LaneParentFeedUnavailable) options.warn(`cairn: ${error.message}`);
    else {
      const detail = failureDetail(error);
      options.warn(`cairn: ${stage}${detail === undefined || detail === stage ? "" : `: ${detail}`}`);
    }
    return exitCode;
  } finally {
    advice.conclude(exitCode);
    await emitCommandRun(resume ? "lane-resume" : "lane-start.ts", started, exitCode, options.environment);
  }
}

function setupReplyTo(message: ServerMessage, requestId: string): ServerMessage | undefined {
  return "requestId" in message && message.requestId === requestId ? message : undefined;
}
