/**
 * What a kill removed, decided from two process reads (CAI-2039): the
 * capture taken before the close, and the re-read taken when the kill finalized. A successful re-read
 * proves absence; comparing a present pid requires readable identities from both reads.
 * Pure, so the table can be checked against an independent model.
 */
import type {
  AgentKillReportMessage,
} from "@cairn/contract";
import type {
  CapturedPaneProcess,
  PaneProcessesActionResult,
  ProcessStatusActionResult,
  ReReadProcessRow,
} from "@cairn/contract/fleet";

type ObservedCapture = Extract<PaneProcessesActionResult, Readonly<{ status: "observed" }>>;

export type CaptureEvidence =
  | Readonly<{ kind: "ok"; capture: ObservedCapture }>
  | Readonly<{ kind: "unobserved"; reason: string }>;

export type ReReadEvidence =
  | Readonly<{ kind: "not-requested" }>
  | Readonly<{ kind: "failed"; reason: string }>
  | Readonly<{ kind: "ok"; rows: ReadonlyMap<number, ReReadProcessRow>; sampledAt: string }>;

type PidClass = "unobserved" | "gone" | "zombie" | "running";

type ReportedProcess = AgentKillReportMessage["survivors"][number];

export type KillVerdict = Readonly<{
  classes: ReadonlyMap<number, PidClass>;
  coverage: "complete" | "partial";
  unobservedCount: number;
  agentIdentified: boolean;
  agentProcess: "gone" | "running" | "unobserved";
  survivors: readonly ReportedProcess[];
  zombies: readonly ReportedProcess[];
  verdict: AgentKillReportMessage["verdict"];
  captureReason: string | undefined;
  rereadReason: string | undefined;
  sampledAt: string | undefined;
  rereadAt: string | undefined;
}>;

/**
 * A1: only a result that answers every requested pid exactly once, and names no other, is
 * classified; anything else ends the re-read with no pid classified.
 */
export function reReadEvidenceFrom(
  requestedPids: readonly number[],
  result: ProcessStatusActionResult,
): ReReadEvidence {
  if (result.status === "failed") {
    return { kind: "failed", reason: `table-${result.reason}` };
  }
  const rows = new Map<number, ReReadProcessRow>();
  for (const row of result.rows) {
    if (rows.has(row.pid)) {
      return { kind: "failed", reason: "incomplete" };
    }
    rows.set(row.pid, row);
  }
  const requested = new Set(requestedPids);
  if (rows.size !== requested.size || [...rows.keys()].some((pid) => !requested.has(pid))) {
    return { kind: "failed", reason: "incomplete" };
  }
  return { kind: "ok", rows, sampledAt: result.sampledAt };
}

/** Absence needs a successful reread; a present PID also needs both start identities. */
function classifyPid(
  capture: CaptureEvidence,
  reread: ReReadEvidence,
  member: CapturedPaneProcess,
): PidClass {
  if (capture.kind !== "ok") {
    return "unobserved";
  }
  if (reread.kind !== "ok") {
    return "unobserved";
  }
  const row = reread.rows.get(member.pid);
  if (row === undefined || row.kind === "unread") {
    return "unobserved";
  }
  if (row.kind === "absent") {
    return "gone";
  }
  // An absent pid needs no start-time comparison; a present pid still does.
  if (member.identity.kind !== "valid") {
    return "unobserved";
  }
  if (row.kind === "identity") {
    if (row.startedAtMs < member.identity.startedAtMs) return "unobserved";
    return row.startedAtMs === member.identity.startedAtMs ? "running" : "gone";
  }
  if (row.startedAtMs !== member.identity.startedAtMs) {
    return "gone";
  }
  if ((row.state ?? "").startsWith("Z")) {
    return "zombie";
  }
  return "running";
}

function agentProcessOf(
  agent: ObservedCapture["agent"] | undefined,
  classes: ReadonlyMap<number, PidClass>,
  coverage: KillVerdict["coverage"],
): KillVerdict["agentProcess"] {
  if (agent?.kind === "identified") {
    const agentClass = classes.get(agent.pid) ?? "unobserved";
    if (agentClass === "zombie" || agentClass === "gone") {
      return "gone";
    }
    return agentClass === "running" ? "running" : "unobserved";
  }
  // A capture always holds the shell, so this is never true of an empty set.
  const allEnded = coverage === "complete" && classes.size > 0
    && [...classes.values()].every((pidClass) => pidClass === "gone" || pidClass === "zombie");
  return allEnded ? "gone" : "unobserved";
}

function verdictOf(
  capture: CaptureEvidence,
  anySurvivor: boolean,
  coverage: KillVerdict["coverage"],
): KillVerdict["verdict"] {
  if (capture.kind !== "ok") {
    return "not-observed";
  }
  if (anySurvivor) {
    return "survivors";
  }
  return coverage === "partial" ? "not-fully-observed" : "none-running";
}

export function killReportVerdict(capture: CaptureEvidence, reread: ReReadEvidence): KillVerdict {
  const members = capture.kind === "ok" ? capture.capture.processes : [];
  const classes = new Map<number, PidClass>();
  for (const member of members) {
    classes.set(member.pid, classifyPid(capture, reread, member));
  }
  const unobservedCount = [...classes.values()].filter((pidClass) => pidClass === "unobserved").length;
  const coverage = capture.kind === "ok" && reread.kind === "ok" && unobservedCount === 0
    ? "complete"
    : "partial";
  const agent = capture.kind === "ok" ? capture.capture.agent : undefined;
  const agentIdentified = agent?.kind === "identified";
  const reported = (pidClass: PidClass): ReportedProcess[] => members
    .filter((member) => classes.get(member.pid) === pidClass)
    .map((member) => ({
      pid: member.pid,
      basename: member.identity.basename ?? "unknown",
      label: member.label,
    }));
  const survivors = reported("running");
  const zombies = reported("zombie");
  const agentProcess = agentProcessOf(agent, classes, coverage);
  const verdict = verdictOf(capture, survivors.length > 0, coverage);
  return {
    classes,
    coverage,
    unobservedCount,
    agentIdentified,
    agentProcess,
    survivors,
    zombies,
    verdict,
    captureReason: capture.kind === "ok" ? undefined : capture.reason,
    rereadReason: reread.kind === "failed" ? reread.reason : undefined,
    sampledAt: capture.kind === "ok" ? capture.capture.sampledAt : undefined,
    rereadAt: reread.kind === "ok" ? reread.sampledAt : undefined,
  };
}

export type KillDeparture = Readonly<{
  departure: AgentKillReportMessage["departure"];
  departureReason?: NonNullable<AgentKillReportMessage["departureReason"]>;
}>;

/** Full removal needs confirmed departure and no running, unread or zombie process. */
export function isFullyRemoved(verdict: KillVerdict, departure: KillDeparture): boolean {
  return verdict.verdict === "none-running"
    && (departure.departure === "pane-closed-seen" || departure.departure === "snapshot-absent")
    && verdict.zombies.length === 0;
}
