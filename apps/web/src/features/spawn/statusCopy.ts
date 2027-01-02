import type { AgentSpawnedMessage } from "@cairn/contract";
import type { AgentRow } from "../../shared/fleet/model.js";
import type { SpawnRecord, SpawnStartedState, SpawnStatus } from "./state.ts";

export function spawnPendingNotice(status: SpawnStatus): string | null {
  return status === "pending"
    ? "spawn requested; awaiting acknowledgement"
    : null;
}

/** The machine took the spawn and made its pane; the agent itself has not been seen yet. */
export function spawnDeliveredNotice(record: SpawnRecord): string | null {
  if (record.stage !== "delivered" || (record.status !== "pending" && record.status !== "unknown")) {
    return null;
  }
  const delivered = `Delivered: ${record.targetNodeId ?? record.machine} created pane ${record.deliveredPaneId ?? "(unnamed)"}`;
  return record.status === "pending" ? `${delivered}; waiting for ${record.givenName ?? record.name} to start` : `${delivered}.`;
}

/** Never success: the spawn reached the machine and the agent did not appear within the wait. */
export function spawnStartUnconfirmedNotice(record: SpawnRecord): string | null {
  if (record.status !== "start-unconfirmed") {
    return null;
  }
  if (record.resumeSessionId !== undefined) {
    return "Still opening; history may be loading.";
  }
  return record.givenName === undefined ? "Start unconfirmed" : `Start unconfirmed: ${record.givenName}`;
}

export function spawnAcknowledgedNotice(
  status: SpawnStatus,
  startedState?: SpawnStartedState,
): string | null {
  if (status !== "acknowledged") {
    return null;
  }
  return startedState === undefined
    ? "spawn acknowledged; opening the new agent session"
    : startedStateNotice(startedState);
}

export function spawnStartingNotice(
  record: SpawnRecord,
  startedStateOverride?: SpawnStartedState,
): string | null {
  const spawnedAgent = record.spawnedAgent;
  if (record.status !== "acknowledged" || spawnedAgent === undefined || spawnedAgent.sessionId !== null) {
    return null;
  }
  const startedState = startedStateOverride ?? record.startedState ?? spawnedAgent.startedState;
  return startedState === undefined
    ? `spawn acknowledged; ${spawnedAgent.name} is starting on ${spawnedAgent.nodeId} and has no session yet`
    : startedStateNotice(startedState);
}

export function spawnStartedState(
  record: SpawnRecord,
  liveAgent?: AgentRow,
): SpawnStartedState | undefined {
  const spawnedAgent = record.spawnedAgent;
  if (record.status !== "acknowledged" || spawnedAgent === undefined) {
    return undefined;
  }
  if (liveAgent !== undefined && liveAgent.sessionId !== null && liveAgent.assignment === "blocked") {
    return "blocked";
  }
  return record.startedState ?? spawnedAgent.startedState;
}

function startedStateNotice(startedState: SpawnStartedState): string {
  switch (startedState) {
    case "blocked":
      return "Started; waiting for your input in the pane";
    case "working":
      return "Started; the agent is working";
    case "interactive_ready":
      return "Started; the agent is ready";
  }
}

/** A machine that reports nothing is a sixth reading, never a folder we may claim either way. */
export type SpawnTrustOutcome =
  | NonNullable<AgentSpawnedMessage["trustSeeded"]>
  | "not-reported";

export function spawnTrustOutcome(record: SpawnRecord): SpawnTrustOutcome | null {
  const spawnedAgent = record.spawnedAgent;
  if (record.status !== "acknowledged" || spawnedAgent === undefined) {
    return null;
  }
  return spawnedAgent.trustSeeded ?? "not-reported";
}

// Uses a Map rather than a plain object: SpawnRecord.kind is an open string, and a "__proto__"
// key would resolve through the prototype of an object literal.
const harnessNames = new Map<string, string>([
  ["claude", "Claude"],
  ["codex", "Codex"],
]);

// Trust is seeded per harness, and since CAI-1874 Codex is one of them, so the notice names the
// harness the operator picked instead of the former default.
function harnessName(record: SpawnRecord): string {
  return harnessNames.get(record.kind) ?? record.kind;
}

export function spawnTrustNotice(record: SpawnRecord): string | null {
  const outcome = spawnTrustOutcome(record);
  const harness = harnessName(record);
  switch (outcome) {
    case "seeded":
      return `Trusted this folder for ${harness}, so the agent starts without the trust prompt`;
    case "already-trusted":
      return `This folder was already trusted for ${harness}`;
    case "outside-spawn-root":
      return `This folder sits outside the spawn root, so ${harness} asks you to trust it in the pane`;
    case "failed":
      return `The folder could not be pre-trusted, so ${harness} asks you to trust it in the pane`;
    case "not-applicable":
    case "not-reported":
    case null:
      return null;
  }
}

const spawnClosingSentence = "Nothing was created.";

/** The sidecar already closes some messages, so appending unconditionally doubled the sentence. */
function withClosingSentence(message: string): string {
  if (message.endsWith(spawnClosingSentence)) {
    return message;
  }
  return message.endsWith(".")
    ? `${message} ${spawnClosingSentence}`
    : `${message}. ${spawnClosingSentence}`;
}

function startFailureReason(message: string | undefined): string | undefined {
  const reason = message?.replace(/\s*\((?:(?:agent\.start |pane\.close )?(?:request=[^()]*|not dispatched|dispatch unconfirmed))\)/gu, "")
    .replace(/\s+/gu, " ").trim();
  if (!reason) return undefined;
  const signedOut = /^(Claude Code|Codex) is not signed in on ([^;]+); run (?:claude auth login|codex login)(\..*)?$/u.exec(reason);
  if (signedOut !== null) {
    const [, cli, machine, cleanup] = signedOut;
    return `${cli === "Claude Code" ? "Claude" : cli} is signed out on ${machine}${cleanup ?? "."}`;
  }
  return reason;
}

function profileRefusalNotice(reason: string | undefined): string | undefined {
  switch (reason) {
    case "profile-missing": return "Agent profile is missing.";
    case "profile-malformed": return "Agent profile identity is invalid.";
    case "profile-unsupported": return "This machine cannot verify the agent profile.";
    case "profile-unverified": return "Agent profile could not be verified.";
    case "profile-busy": return "Cairn is busy. Try again.";
    default: return undefined;
  }
}

function reusableNotice(reason: string | undefined): string | undefined {
  if (startFailureReason(reason) === "profile-busy") return withClosingSentence(profileRefusalNotice("profile-busy")!);
  switch (reason) {
    case "Previous start released":
    case "Machine load too high":
    case "Machine at lane capacity":
    case "Lane capacity unavailable":
    case "Lane reservation storage unavailable":
      return reason;
    default: return undefined;
  }
}

function unknownStartNotice(record: SpawnRecord): string {
  const action = "Couldn't confirm the start. Check the fleet list before trying again.";
  const reason = startFailureReason(record.unknownReason);
  const notice = profileRefusalNotice(reason) ?? reason;
  const detail = notice && `${notice}${/[.!?]$/u.test(notice) ? "" : "."}`;
  const named = record.givenName === undefined ? undefined : `Start unconfirmed: ${record.givenName}.`;
  return [spawnDeliveredNotice(record), detail, named, action].filter(Boolean).join(" ");
}

/** The error code names a log line; the operator cannot act on it. */
export function spawnErrorNotice(record: SpawnRecord): string {
  if (record.status === "unknown") return unknownStartNotice(record);
  if (record.status === "reusable") {
    const notice = reusableNotice(record.errorMessage);
    if (notice !== undefined) return notice;
  }
  if (record.departedReason !== undefined) {
    return `spawn failed: ${record.departedReason}. The agent was created and is gone.`;
  }
  if (record.errorCode === "spawn-failed" && record.status === "failed" && record.errorFieldPath !== "profile") {
    return startFailureReason(record.errorMessage) ?? "Start failed.";
  }
  // Past delivery a pane exists, so the closing "Nothing was created" would be false.
  if (record.stage === "delivered") {
    const deliveredTo = `Delivered to pane ${record.deliveredPaneId ?? "(unnamed)"} on ${record.targetNodeId ?? record.machine}`;
    return `${deliveredTo}, then the start failed: ${record.errorMessage ?? "the sidecar rejected the request"}`;
  }
  if (record.errorCode === "not-implemented") {
    return withClosingSentence("the sidecar does not implement spawn yet");
  }
  if (record.errorFieldPath === "profile") {
    const notice = profileRefusalNotice(record.errorMessage);
    if (notice !== undefined) return record.errorMessage === "profile-busy" ? withClosingSentence(notice) : notice;
  }
  if (record.errorCode === "validation-failed") {
    return withClosingSentence(record.errorMessage ?? "the sidecar rejected a field");
  }
  return withClosingSentence(record.errorMessage ?? "the sidecar rejected the request");
}
