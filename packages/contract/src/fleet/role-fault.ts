import { z } from "zod";

/** Where a stopped machine tells the host, with its machine credential alone, that it lost a role. */
export const ROLE_FAULT_PATH = "/connector/role-fault/v1";
export const MACHINE_ROLES = ["host", "gateways"] as const;

const reportSchema = z.strictObject({
  role: z.enum(MACHINE_ROLES),
  /** The node ID that answered in this role when the sender stopped, and that machine's number. */
  machine: z.string().min(1),
  number: z.string().regex(/^[1-9]\d{0,14}$/u).transform(Number),
  /** When the sender stopped; the same for every report of one case. */
  at: z.iso.datetime(),
});
const replySchema = z.discriminatedUnion("taken", [
  /** `machine` is the host that took it, which after a move is not the one the report names. */
  z.strictObject({ taken: z.literal(true), machine: z.string().min(1) }),
  z.strictObject({ taken: z.literal(false), reason: z.enum(["not-host", "older-record", "role-not-handled", "not-saved"]) }),
]);

export type RoleFaultReport = Readonly<z.infer<typeof reportSchema>>;
export type RoleFaultReply = Readonly<z.infer<typeof replySchema>>;

/** The sender is never in the report: the host takes it from the credential. */
export function roleFaultTarget(report: RoleFaultReport): string {
  const { number, ...rest } = report;
  return `${ROLE_FAULT_PATH}?${new URLSearchParams({ ...rest, number: String(number) }).toString()}`;
}

export function readRoleFaultTarget(target: string): RoleFaultReport | undefined {
  const [path, search] = target.split("?", 2);
  const query = new URLSearchParams(search);
  const fields = Object.fromEntries(query);
  return path === ROLE_FAULT_PATH && query.size === Object.keys(fields).length ? reportSchema.safeParse(fields).data : undefined;
}

export function parseRoleFaultReply(text: string): RoleFaultReply {
  return replySchema.parse(JSON.parse(text));
}
