import {
  LIFTED_STOPS_API_PATH, LIFT_STOP_API_PATH, LIFT_TICKET_API_PATH, TAKE_BACK_LIFT_API_PATH, liftedStopsSchema, ticketStopsSchema,
  type LiftedStops, type TicketStops,
} from "@cairn/contract/lifted-stops";

export const liftKeys = { all: () => ["lifted-stops"] as const, ticket: (ticket: string) => ["lifted-stops", "ticket", ticket] as const };

const REQUEST_TIMEOUT_MILLISECONDS = 20_000;

/** `manual` keeps a redirect to the sign-in page apart from a host that doesn't answer. */
async function send(path: string, signal?: AbortSignal, body?: object): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS);
  const response = await fetch(path, {
    cache: "no-store", mode: "same-origin", redirect: "manual", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) throw new Error("Sign in again");
  return response;
}

async function read(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await send(path, signal);
  if (!response.ok) throw new Error("Stops can't be read");
  return response.json() as Promise<unknown>;
}

export const readLiftedStops = async (signal: AbortSignal): Promise<LiftedStops> => liftedStopsSchema.parse(await read(LIFTED_STOPS_API_PATH, signal));
export const readTicketStops = async (ticket: string, signal: AbortSignal): Promise<TicketStops> =>
  ticketStopsSchema.parse(await read(`${LIFT_TICKET_API_PATH}?key=${encodeURIComponent(ticket)}`, signal));

export async function liftStop({ ticket, subject, digest }: TicketStops, why: string): Promise<void> {
  const response = await send(LIFT_STOP_API_PATH, undefined, { ticket, subject, digest, why });
  if (response.status === 409) throw new Error("The stops changed, check them again");
  if (!response.ok) throw new Error("Lift not confirmed");
}

export async function takeBackLift(id: string): Promise<void> {
  const response = await send(TAKE_BACK_LIFT_API_PATH, undefined, { id });
  if (!response.ok) throw new Error("Take back not confirmed");
}
