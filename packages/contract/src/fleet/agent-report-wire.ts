import { z } from "zod";
import { AGENT_EFFORT_LEVELS } from "../agent-effort.ts";
import { SUPPORTED_AGENT_KINDS } from "../agent-kinds.ts";
import { AGENT_REPORT_DIAGNOSTIC_BUCKETS, AGENT_REPORT_MODEL_PATTERN } from "../agent-report-values.ts";

// Staged one version past CONNECTOR_PROTOCOL_VERSION until agent reports ship (checked by test).
export const AGENT_REPORT_UPLINK_VERSION = 62;
export const MAX_AGENT_REPORT_BYTES = 4096;

const agentKind = z.enum(SUPPORTED_AGENT_KINDS);
const reportedVersion = z.string().regex(/^[0-9][a-zA-Z0-9.+-]{0,63}$/);
const referenceId = z.string().regex(/^[\p{L}\p{N}][\p{L}\p{N}._:-]{0,2047}$/u);
const model = z.string().regex(new RegExp(AGENT_REPORT_MODEL_PATTERN));
const reportType = z.literal("connector.agent.report");
const sourcePosition = z.strictObject({
  stream: referenceId,
  offset: z.int().nonnegative(),
});

const fact = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("model"), value: model }),
  z.strictObject({ kind: z.literal("effort"), value: z.enum(AGENT_EFFORT_LEVELS) }),
  z.strictObject({
    kind: z.literal("activity"),
    value: z.enum(["working", "idle"]),
  }),
  z.strictObject({
    kind: z.literal("blocker"),
    value: z.enum(["permission", "question", "none"]),
  }),
  z.strictObject({
    kind: z.literal("lifecycle"),
    value: z.enum(["session-start", "submission", "turn-stop", "turn-interrupted", "turn-failed", "session-end"]),
  }),
]);

export const agentReportFrameSchema = z.discriminatedUnion("report", [
  z.strictObject({
    type: reportType,
    report: z.literal("fact"),
    agentKind,
    reportedVersion,
    occurrence: z.strictObject({ occurrenceId: referenceId }),
    rootSession: z.strictObject({ sessionId: referenceId }),
    position: sourcePosition,
    integrity: z.enum(["verified", "unverified"]),
    fact,
  }),
  z.strictObject({
    type: reportType,
    report: z.literal("diagnostic"),
    agentKind,
    reportedVersion: reportedVersion.optional(),
    bucket: z.enum(AGENT_REPORT_DIAGNOSTIC_BUCKETS),
  }),
]);

export type AgentReportFrame = z.infer<typeof agentReportFrameSchema>;

export function agentReportVersionEligible(version: number | undefined): boolean {
  return version !== undefined && Number.isSafeInteger(version) && version >= AGENT_REPORT_UPLINK_VERSION;
}

export function agentReportFits(text: string): boolean {
  return new TextEncoder().encode(text).byteLength <= MAX_AGENT_REPORT_BYTES;
}
