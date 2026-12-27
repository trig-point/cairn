import { z } from "zod";
import { isGatewayKeyNodeId } from "./gateway-keys.ts";

export const machineRoleSchema = z.enum(["host", "gateways"]);
export const recordNumberSchema = z.int().positive();
const machineSchema = z.string().refine(isGatewayKeyNodeId);

/** The number of the operator's yes behind a role, as host-record.json counts them. */
const roleNumberSchema = z.strictObject({ role: machineRoleSchema, number: recordNumberSchema });
export type RoleNumber = Readonly<z.infer<typeof roleNumberSchema>>;

const roleNumbersSchema = z.array(roleNumberSchema).min(1)
  .refine((known) => new Set(known.map(({ role }) => role)).size === known.length);

/** One number per role; undefined for anything else. */
export function roleNumbersOf(value: unknown): readonly RoleNumber[] | undefined {
  return roleNumbersSchema.safeParse(value).data;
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
    reason: z.enum(["older", "same-number", "no-certificate", "not-saved"]),
  }).optional(),
})).min(1).refine((reports) => new Set(reports.map(({ role }) => role)).size === reports.length);

/** What a machine knows about who holds each role; its answer to the host's announcement. */
export type RoleReport = Readonly<z.infer<typeof roleReportsSchema>[number]>;

export function roleReportsOf(value: unknown): readonly RoleReport[] | undefined {
  return roleReportsSchema.safeParse(value).data;
}

export type RoleHolder = Readonly<{ number?: number | undefined; machine: string }>;

/** How an announcement stands to what a machine knows. Without a number on either side there is nothing to compare. */
export function compareRoleNumber(known: RoleHolder | undefined, announced: RoleHolder): "unnumbered" | "newer" | "same" | "older" | "same-number" {
  const before = known?.number ?? 0;
  const now = announced.number ?? 0;
  if (now !== before) return now > before ? "newer" : "older";
  if (now === 0) return "unnumbered";
  return known?.machine === announced.machine ? "same" : "same-number";
}
