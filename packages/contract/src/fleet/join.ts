import { z } from "zod";

export const JOIN_UPLINK_PATH = "/join";
export const JOIN_PROGRESS_SUBPROTOCOL = "cairn-join-progress-v1";
export const JOIN_LABEL_SUBPROTOCOL = "cairn-join-label-v1";
const joinAdmissionPhaseSchema = z.enum(["approved", "queued", "checking", "reloading", "proving"]);
export type JoinAdmissionPhase = z.infer<typeof joinAdmissionPhaseSchema>;
export const JOIN_PROTOCOL_VERSIONS = [29] as const;
export function validInstallerNodeId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u.test(value);
}

export const machineNamePattern = "^(?=.{1,64}$)[A-Za-z0-9._-](?:[A-Za-z0-9 ._-]*[A-Za-z0-9._-])?$";
export const machineNameSchema = z.string().regex(new RegExp(machineNamePattern, "u"));

export function defaultMachineName(osHostname: string, nodeId: string): string {
  const shortName = machineNameSchema.safeParse(osHostname.split(".")[0]?.replace(/[^A-Za-z0-9 _-]/gu, "").trim());
  return shortName.success ? shortName.data : nodeId;
}

const machineOsSchema = z.enum(["darwin", "linux", "win32"]);
export type MachineOs = z.infer<typeof machineOsSchema>;
/** A system Cairn does not know counts as not reported, never as another one. */
export function reportedOs(value: unknown): Readonly<{ os?: MachineOs }> {
  const os = machineOsSchema.safeParse(value);
  return os.success ? { os: os.data } : {};
}

export const connectorJoinSchema = z.strictObject({
  type: z.literal("connector.join"),
  protocolVersion: z.literal(JOIN_PROTOCOL_VERSIONS[0]),
  nodeId: z.string().refine(validInstallerNodeId),
  machineName: machineNameSchema,
  machineLabel: machineNameSchema.optional(),
  os: machineOsSchema,
});
export const connectorJoinPendingSchema = z.strictObject({
  type: z.literal("connector.join.pending"),
  requestId: z.string().regex(/^[0-9a-f]{32}$/u),
  comparisonValue: z.string().regex(/^[0-9a-f]{4}(?:-[0-9a-f]{4}){3}$/u),
  phase: joinAdmissionPhaseSchema.optional(),
});
export type ConnectorJoinFrame = z.infer<typeof connectorJoinSchema>;
export type ConnectorJoinPendingFrame = z.infer<typeof connectorJoinPendingSchema>;
export type JoinOs = ConnectorJoinFrame["os"];

export const JOIN_CLOSE = {
  "join-refused": { code: 4410, reason: "join-refused", retryable: false },
  "join-too-soon": { code: 4411, reason: "join-too-soon", retryable: true },
  "join-queue-full": { code: 4412, reason: "join-queue-full", retryable: true },
  "already-admitted": { code: 4413, reason: "already-admitted", retryable: false },
} as const;
export type JoinCloseName = keyof typeof JOIN_CLOSE;

/** Pre-upgrade failures write no pending row; an admitted member uses the connector path. */
export const JOIN_UPGRADE_REFUSALS = {
  denied: { status: 403, retryable: false },
  revoked: { status: 403, retryable: false },
  unavailable: { status: 503, retryable: true },
} as const;

export function formatJoinComparisonValue(fullHash: string): string {
  if (!/^[0-9a-f]{64}$/u.test(fullHash)) throw new Error("Invalid machine secret hash");
  return [0, 4, 8, 12].map((offset) => fullHash.slice(offset, offset + 4)).join("-");
}
