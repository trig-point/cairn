import { z } from "zod";
import { isGatewayKeyNodeId } from "./gateway-keys.ts";

export const machineRoleSchema = z.enum(["host", "gateways"]);
/** Which of a role's faults an operator ask is about, so that one ends without the others. */
export const roleFaultCaseSchema = z.enum(["gateway-offer", "gateway-containers"]);
/** A report over either limit is dropped whole, so its sender cuts to them. */
export const GATEWAY_CONTAINER_NAME_CHARACTERS = 128;
export const REPORTED_GATEWAY_CONTAINERS = 32;
export const recordNumberSchema = z.int().positive();
const machineSchema = z.string().refine(isGatewayKeyNodeId);

/** The number of the operator's yes behind a role, as host-record.json counts them. */
const roleNumberSchema = z.strictObject({ role: machineRoleSchema, number: recordNumberSchema });
export type RoleNumber = Readonly<z.infer<typeof roleNumberSchema>>;

/** A number with the machine it was given to: one without the other says nothing. */
const recordedRoleSchema = roleNumberSchema.extend({ machine: machineSchema });
export type RecordedRole = Readonly<z.infer<typeof recordedRoleSchema>>;

/** The host's word on how one move ended. After a restore a number can be given twice; `at` tells the two moves apart. */
const endedMoveSchema = recordedRoleSchema.extend({ at: z.iso.datetime(), outcome: z.enum(["done", "went-back"]) });
export type EndedMove = Readonly<z.infer<typeof endedMoveSchema>>;

export const openMoveOf = (value: unknown): RoleNumber | undefined => roleNumberSchema.safeParse(value).data;
export const endedMoveOf = (value: unknown): EndedMove | undefined => endedMoveSchema.safeParse(value).data;

export const recordedRolesSchema = z.array(recordedRoleSchema).min(1)
  .refine((known) => new Set(known.map(({ role }) => role)).size === known.length);

/** One entry per role; undefined for anything else. */
export function recordedRolesOf(value: unknown): readonly RecordedRole[] | undefined {
  return recordedRolesSchema.safeParse(value).data;
}

/** The number an announcement carries for the role it is about; undefined for anything else. */
export function roleNumberOf(value: unknown, role: RoleNumber["role"]): RoleNumber | undefined {
  const parsed = roleNumberSchema.safeParse(value).data;
  return parsed?.role === role ? parsed : undefined;
}

const roleReportsSchema = z.array(z.object({
  role: machineRoleSchema,
  /** Absent while this machine knows no number. */
  number: recordNumberSchema.optional(),
  machine: machineSchema,
  /** The announcement this machine did not take, and why. */
  refused: z.object({
    number: recordNumberSchema.optional(),
    machine: machineSchema,
    reason: z.enum(["older", "same-number", "no-certificate", "relay-address", "not-saved"]),
  }).optional(),
  /** What of the gateways this machine holds itself, whatever it was told. */
  runs: z.object({
    /** Its config makes it a gateway machine. */
    gateway: z.literal(true).optional(),
    /** The names of its recorded gateway containers that run. Absent while that was not looked at. */
    containers: z.array(z.string().min(1).max(GATEWAY_CONTAINER_NAME_CHARACTERS)).max(REPORTED_GATEWAY_CONTAINERS).optional(),
  }).optional(),
})).refine((reports) => new Set(reports.map(({ role }) => role)).size === reports.length);

/** What a machine knows about who holds each role; its answer to the host's announcement. None: it knows no number. */
export type RoleReport = Readonly<z.infer<typeof roleReportsSchema>[number]>;

export function roleReportsOf(value: unknown): readonly RoleReport[] | undefined {
  return roleReportsSchema.safeParse(value).data;
}

export type RoleHolder = Readonly<{ number?: number | undefined; machine: string }>;

/** How an announcement stands to what a machine knows. One without a number contradicts nothing while it names the known machine. */
export function compareRoleNumber(known: RoleHolder | undefined, announced: RoleHolder): "unnumbered" | "newer" | "same" | "older" | "same-number" {
  const before = known?.number ?? 0;
  const now = announced.number ?? 0;
  if (now === 0 && (before === 0 || known?.machine === announced.machine)) return "unnumbered";
  if (now !== before) return now > before ? "newer" : "older";
  return known?.machine === announced.machine ? "same" : "same-number";
}
