import { LIFT_STOP, TAKE_BACK_LIFT, SWITCH_START_STOPS, PERSON_CHECK_UNCHANGED } from "@cairn/contract";
import { confirmPersonHeaders } from "../person-check/index.ts";
import {
  LIFTED_STOPS_API_PATH, LIFT_PULL_REQUEST_API_PATH, LIFT_STOP_API_PATH, LIFT_TICKET_API_PATH, START_STOPS_SWITCH_API_PATH, TAKE_BACK_LIFT_API_PATH,
  liftedStopsSchema, pullRequestStopsSchema, startStopsSwitchSchema, ticketStopsSchema,
  type LiftedStops, type PullRequestStops, type StartStopsSwitch, type TicketStops,
} from "@cairn/contract/lifted-stops";

export const liftKeys = {
  all: () => ["lifted-stops"] as const,
  ticket: (ticket: string) => ["lifted-stops", "ticket", ticket] as const,
  pullRequest: (repository: string, number: number) => ["lifted-stops", "pull-request", repository, number] as const,
};
export const startStopsMutationKey = ["lifted-stops", "start-switch"] as const;

/** Shown in both Settings and Stops when the host could not read the start switch. */
export const START_STOPS_UNREADABLE_TEXT = "The switch can't be read, so starts aren't refused";

const REQUEST_TIMEOUT_MILLISECONDS = 20_000;
const POLL_MILLISECONDS = 30_000;

/** `manual` keeps a redirect to the sign-in page apart from a host that doesn't answer. */
async function sendRaw(path: string, signal?: AbortSignal, body?: object, headers?: Record<string, string>): Promise<Response> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS);
  const response = await fetch(path, {
    cache: "no-store", mode: "same-origin", redirect: "manual", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
  });
  return response;
}

async function send(path: string, signal?: AbortSignal, body?: object, headers?: Record<string, string>): Promise<Response> {
  const response = await sendRaw(path, signal, body, headers);
  if (response.status === 403 && body !== undefined && hostErrorSentence(await readJsonBody(response)) === PERSON_CHECK_UNCHANGED) {
    throw new Error(PERSON_CHECK_UNCHANGED);
  }
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) throw new Error("Sign in again");
  return response;
}

async function read(path: string, signal: AbortSignal): Promise<unknown> {
  const response = await send(path, signal);
  if (!response.ok) throw new Error("Stops can't be read");
  return response.json() as Promise<unknown>;
}

const readLiftedStops = async (signal: AbortSignal): Promise<LiftedStops> => liftedStopsSchema.parse(await read(LIFTED_STOPS_API_PATH, signal));

/** Shared query options so Settings and Stops poll the same lifted-stops query. */
export const liftedStopsQueryOptions = () => ({
  queryKey: liftKeys.all(),
  queryFn: ({ signal }: { signal: AbortSignal }) => readLiftedStops(signal),
  refetchInterval: POLL_MILLISECONDS,
  retry: false as const,
});
export const readTicketStops = async (ticket: string, signal: AbortSignal): Promise<TicketStops> =>
  ticketStopsSchema.parse(await read(`${LIFT_TICKET_API_PATH}?key=${encodeURIComponent(ticket)}`, signal));

export const readPullRequestStops = async (repository: string, number: number, signal: AbortSignal): Promise<PullRequestStops> =>
  pullRequestStopsSchema.parse(await read(
    `${LIFT_PULL_REQUEST_API_PATH}?repository=${encodeURIComponent(repository)}&number=${encodeURIComponent(String(number))}`,
    signal,
  ));

export async function liftStop({ ticket, subject, digest }: TicketStops, why: string, signal?: AbortSignal): Promise<void> {
  const fields = { ticket, subject, digest, why: why.trim() };
  const proof = await confirmPersonHeaders(`Confirm lifting the stop for ${ticket}.`, LIFT_STOP, fields, signal);
  signal?.throwIfAborted();
  const response = await send(LIFT_STOP_API_PATH, undefined, fields, proof);
  if (response.status === 409) throw new Error("The stops changed, check them again");
  if (!response.ok) throw new Error("Lift not confirmed");
}

export async function liftPullRequestStop({ subject, digest }: PullRequestStops, why: string, confirm = confirmPersonHeaders, signal?: AbortSignal): Promise<void> {
  const fields = { subject, digest, why: why.trim() };
  const proof = await confirm("Confirm lifting this merge stop.", LIFT_STOP, fields, signal);
  signal?.throwIfAborted();
  const response = await send(LIFT_STOP_API_PATH, undefined, fields, proof);
  if (response.status === 409) throw new Error("The stops changed, check them again");
  if (!response.ok) throw new Error("Lift not confirmed");
}

export async function takeBackLift(id: string): Promise<void> {
  const fields = { id };
  const proof = await confirmPersonHeaders("Confirm taking back this lift.", TAKE_BACK_LIFT, fields);
  const response = await send(TAKE_BACK_LIFT_API_PATH, undefined, fields, proof);
  if (!response.ok) throw new Error("Take back not confirmed");
}

type JsonBody = { ok: true; value: unknown } | { ok: false; error: unknown };

async function readJsonBody(response: Response): Promise<JsonBody> {
  try {
    const value: unknown = await response.json();
    return { ok: true, value };
  } catch (error: unknown) {
    return { ok: false, error };
  }
}

function hostErrorSentence(body: JsonBody): string | undefined {
  if (!body.ok || typeof body.value !== "object" || body.value === null || !("error" in body.value)) return undefined;
  return typeof body.value.error === "string" && body.value.error.trim() !== "" ? body.value.error : undefined;
}

function parseStartStopsReply(value: unknown): StartStopsSwitch {
  const startStops = typeof value === "object" && value !== null && "startStops" in value ? value.startStops : undefined;
  return startStopsSwitchSchema.parse(startStops);
}

/** Saves the start switch; shows the host's error sentence when refused, or "Change not confirmed" without one. */
export async function setStartStops(enabled: boolean, confirm = confirmPersonHeaders): Promise<StartStopsSwitch> {
  const fields = { enabled };
  const proof = await confirm(`Confirm turning start stops ${enabled ? "on" : "off"}.`, SWITCH_START_STOPS, fields);
  let response: Response;
  try {
    response = await sendRaw(START_STOPS_SWITCH_API_PATH, undefined, fields, proof);
  } catch (error: unknown) {
    throw new Error("Change not confirmed", { cause: error });
  }
  if (response.type === "opaqueredirect") throw new Error("Sign in again");
  const body = await readJsonBody(response);
  if (!response.ok) {
    const sentence = hostErrorSentence(body);
    if (sentence !== undefined) throw new Error(sentence);
    const fallback = response.status === 401 || response.status === 403 ? "Sign in again" : "Change not confirmed";
    throw new Error(fallback, body.ok ? undefined : { cause: body.error });
  }
  if (!body.ok) throw new Error("Change not confirmed", { cause: body.error });
  try {
    return parseStartStopsReply(body.value);
  } catch (error: unknown) {
    throw new Error("Change not confirmed", { cause: error });
  }
}
