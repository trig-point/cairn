import { z } from "zod";
import { workflowCategorySchema } from "./tracked-work.ts";

export const LINEAR_TICKET_PATH = "/api/linear/ticket";

const linearTicketSchema = z.strictObject({
  /** The key Linear gives, which differs from the one asked for when the ticket moved. */
  key: z.string().min(1),
  title: z.string().min(1),
  status: z.strictObject({ name: z.string().min(1), category: workflowCategorySchema }),
  project: z.string().min(1).nullable(),
  updatedAt: z.iso.datetime(),
});

export const linearTicketResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({
    outcome: z.literal("read"),
    ticket: linearTicketSchema,
    /** When Linear answered; an answer may be kept for a while. */
    readAt: z.iso.datetime(),
  }),
  z.strictObject({
    outcome: z.literal("refused"),
    reason: z.enum(["unavailable", "not-ready", "not-connected", "shared-team", "not-found", "quota", "failed"]),
  }),
]);

export type LinearTicket = z.infer<typeof linearTicketSchema>;
export type LinearTicketResponse = z.infer<typeof linearTicketResponseSchema>;
export type LinearTicketRefusal = Extract<LinearTicketResponse, { outcome: "refused" }>["reason"];

/** A POST, so that following a link or loading an image can never spend the Linear quota. */
export async function requestLinearTicket({ key, accessToken, signal }: Readonly<{
  key: string; accessToken: string | undefined; signal?: AbortSignal;
}>): Promise<LinearTicketResponse> {
  const headers = new Headers({ "content-type": "application/json" });
  if (accessToken !== undefined) headers.set("authorization", `Bearer ${accessToken}`);
  const response = await fetch(LINEAR_TICKET_PATH, {
    method: "POST", headers, body: JSON.stringify({ key }), cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null,
  });
  if (!response.ok) throw new Error(`Linear ticket request failed (${response.status})`);
  return linearTicketResponseSchema.parse(await response.json());
}
