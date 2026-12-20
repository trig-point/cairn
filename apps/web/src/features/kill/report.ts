import type { AgentKillReportMessage } from "@cairn/contract";

import type { KillRecord } from "./state.ts";

type ReportedProcess = AgentKillReportMessage["survivors"][number];

export interface KillProcessLine {
  readonly pid: number;
  readonly basename: string;
  readonly relation: string;
}

/**
 * What the process panel says, and nothing it cannot quote: every sentence rests on one field
 * of the report, and a verdict of partial coverage always carries its partial line.
 */
export type KillReportView =
  | Readonly<{ kind: "pending" }>
  | Readonly<{ kind: "unavailable"; sentence: string }>
  | Readonly<{
      kind: "arrived";
      revision: number;
      paneLine: string;
      verdictLine: string;
      agentLine: string;
      departureAgentLine?: string;
      fullyRemoved: boolean;
      survivors: readonly KillProcessLine[];
      zombies: readonly KillProcessLine[];
      partialLine: string | null;
      gaps: readonly string[];
      sampledAt: string | null;
    }>;

const relationWords: Record<ReportedProcess["label"], string> = {
  agent: "the agent",
  launcher: "the agent's launcher",
  "started-by-agent": "started by the agent",
  "other-process-in-pane": "another process in the pane",
  "relationship-unknown": "relationship to the agent unknown",
};

const CAPTURE_GAPS = [
  "a child that left the pane's process tree before the capture",
  "a process started after the capture",
  "a process running in another pane",
] as const;

function paneLine(report: AgentKillReportMessage): string {
  switch (report.departure) {
    case "pane-closed-seen":
      return "pane closed";
    case "pane-exited-seen":
      return "the pane's process exited; the close was not seen";
    case "snapshot-absent":
      return "agent left the pane list; pane end not seen";
    case "not-confirmed":
      return report.departureReason === "feed-unavailable"
        ? "departure not confirmed before the deadline; the feed was unavailable"
        : "departure not confirmed before the deadline";
  }
}

function verdictLine(report: AgentKillReportMessage): string {
  switch (report.verdict) {
    case "not-observed":
      return `processes not observed (${report.captureReason ?? "no reason given"})`;
    case "survivors":
      return "processes still running";
    case "not-fully-observed":
      return `not fully observed: ${String(report.unobservedCount)} captured ${report.unobservedCount === 1 ? "process" : "processes"} could not be re-read`;
    case "none-running":
      return "no captured process from this pane is still running";
  }
}

function agentLine(report: AgentKillReportMessage): string {
  if (!report.agentIdentified) {
    return report.agentProcess === "gone"
      ? "agent process not identified; every captured process is gone"
      : "agent process not identified";
  }
  const name = report.agentProvider === "antigravity" ? "Antigravity" : "agent";
  switch (report.agentProcess) {
    case "gone":
      return `${name} process gone`;
    case "running":
      return `${name} process still running`;
    case "unobserved":
      return `${name} process not observed after the close`;
  }
}

function partialLine(report: AgentKillReportMessage): string | null {
  if (report.coverage === "complete" || report.verdict === "not-observed") {
    return null;
  }
  const reason = report.rereadReason ?? "some captured processes could not be read";
  return `coverage is partial: ${String(report.unobservedCount)} not observed (${reason})`;
}

function processLines(processes: readonly ReportedProcess[]): KillProcessLine[] {
  return processes.map((process) => ({
    pid: process.pid,
    basename: process.basename,
    relation: relationWords[process.label],
  }));
}

/** Null for a kill that promised no report, so the page shows no panel at all. */
export function killReportView(record: Pick<KillRecord, "report"> | undefined): KillReportView | null {
  const report = record?.report;
  if (report === undefined) {
    return null;
  }
  if (report.kind === "pending") {
    return { kind: "pending" };
  }
  if (report.kind === "unavailable") {
    return {
      kind: "unavailable",
      sentence: report.reason === "connection-lost"
        ? "process report not received: the connection was lost"
        : "process report not received in time",
    };
  }
  const message = report.report;
  const identityLine = agentLine(message);
  const gaps: string[] = message.verdict === "none-running" ? [...CAPTURE_GAPS] : [];
  if (message.verdict !== "not-observed" && !message.agentIdentified) {
    gaps.push("an agent outside the foreground or outside the shell's process tree");
  }
  return {
    kind: "arrived",
    revision: message.revision,
    paneLine: paneLine(message),
    verdictLine: verdictLine(message),
    agentLine: identityLine,
    ...(message.agentIdentified && message.agentProvider === "antigravity"
      ? { departureAgentLine: identityLine }
      : {}),
    fullyRemoved: message.fullyRemoved,
    survivors: processLines(message.survivors),
    zombies: processLines(message.zombies),
    partialLine: partialLine(message),
    gaps,
    sampledAt: message.sampledAt ?? null,
  };
}
