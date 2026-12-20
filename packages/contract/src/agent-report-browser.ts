import { RECORD_UNKNOWN_REASONS } from "./agent-report-values.ts";
import { AGENT_REPORT_BROWSER_VERSION_MIN } from "./protocol.ts";

export function projectAgentReportBrowserMessage(message: unknown, version?: number): unknown {
  if (version !== undefined && Number.isSafeInteger(version) && version >= AGENT_REPORT_BROWSER_VERSION_MIN) return message;
  if (typeof message !== "object" || message === null || !("type" in message)) return message;
  if (message.type === "agent.state") {
    const recordReason = "unknownReason" in message
      && RECORD_UNKNOWN_REASONS.some((reason) => reason === message.unknownReason);
    if (!recordReason && !("modelObservation" in message) && !("effortObservation" in message)) return message;
    const older = { ...message };
    if ("modelObservation" in older) delete older.modelObservation;
    if ("effortObservation" in older) delete older.effortObservation;
    return recordReason ? { ...older, unknownReason: "not-observed" } : older;
  }
  if (message.type === "fleet.health.snapshot" && "agentReportDiagnostics" in message) {
    const older: { type: unknown; agentReportDiagnostics?: unknown } = { ...message };
    delete older.agentReportDiagnostics;
    return older;
  }
  return message;
}
