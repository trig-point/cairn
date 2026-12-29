import type { IncomingMessage, ServerResponse } from "node:http";
import type { TrackedWorkLiftedStopsResultMessage } from "@cairn/contract";
import {
  LIFTED_STOPS_API_PATH, LIFT_STOP_API_PATH, LIFT_TICKET_API_PATH, START_STOPS_SWITCH_API_PATH, TAKE_BACK_LIFT_API_PATH,
  liftRequestSchema, reasonsLeft, startStopsSwitchRequestSchema, stopReasonOf, takeBackRequestSchema,
  type Lift, type LiftedStops, type StartReason, type StopSubject, type TicketStops,
} from "@cairn/contract/lifted-stops";
import { normalizeTicketKey } from "@cairn/contract/tracked-work";
import { listedAgents, roleOf } from "./agent-chain.ts";
import { checkNamedDirector } from "./named-director.ts";
import { isCurrentLane } from "./operator-asks.ts";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { digestOf, stopDigest, type LiftedStopStore } from "./lifted-stops.ts";
import type { RouterDispositionTable, RouterHandlerContext } from "./router/router.ts";
import type { LiftedStopsRoute } from "./sidecar.ts";
import { readSettingsJson, replySettings } from "./settings-http.ts";
import { START_JUDGE_LIMITS, stopText, type ReadStartReasons, type StartReasons, type StartUnreadKind } from "./tracked-work-judge-start.ts";
import type { ReadinessStartStore } from "./readiness-start-store.ts";

/** The stops list shows tickets whose newest judged start is this young. */
const WAITING_MS = 7 * 24 * 60 * 60 * 1_000;

type Options = Readonly<{
  /** The public address of the web app; a write from any other page is refused. */
  origin: string | undefined;
  store: LiftedStopStore;
  reasons: () => ReadStartReasons | undefined;
  starts: Pick<ReadinessStartStore, "waitingTickets" | "liftsStarted">;
  now?: () => number;
  deadline?: () => AbortSignal;
  onDiagnostic: (message: string) => void;
}>;

const UNREAD: Readonly<Record<StartUnreadKind, string>> = {
  connection: "Linear isn't connected for this team", ticket: "The ticket could not be read", "ticket-not-found": "Linear has no such ticket",
  blockers: "The blockers could not be read", plan: "The plan could not be read", "plan-link": "The plan's link could not be read",
  "earlier-tickets": "The earlier tickets could not be read", "no-time": "Reading took too long", description: "The description could not be read",
  "earlier-task": "An earlier task could not be read", "plan-not-ready": "The plan shows the task as not ready",
  lifts: "The lifted stops could not be read",
};

/** Null when the starts can't be read or can't tell. */
function agentStarted(started: ReturnType<Options["starts"]["liftsStarted"]>, liftId: string): boolean | null {
  if (started === undefined) return null;
  return started.has(liftId) ? started.get(liftId)! : false;
}

function listLiftedStops(store: LiftedStopStore, starts: Options["starts"], now: number, onError: (error: unknown) => void): LiftedStops {
  const waiting = starts.waitingTickets(now - WAITING_MS);
  let lifts: Lift[] = [];
  let liftsState: LiftedStops["liftsState"] = "read";
  try {
    lifts = store.list().reverse();
  } catch (error: unknown) {
    liftsState = "not-read";
    onError(error);
  }
  const started = liftsState === "read" ? starts.liftsStarted(lifts) : undefined;
  return {
    starts: waiting.state,
    liftsState,
    startStops: store.startStops(),
    waiting: waiting.rows.map(({ ticket, outcome, holding, unread, refused, workBegan }) => {
      const { left } = liftsState === "read" ? reasonsLeft(holding, lifts.filter((lift) => lift.ticket === ticket)) : { left: holding };
      return { ticket, outcome, refused, workBegan, reasons: (left.length === 0 ? holding : left).map(stopText),
        liftedSince: liftsState === "read" && !unread && holding.length > 0 && left.length === 0 };
    }),
    lifts: lifts.map((lift) => ({ ...lift, agentStarted: agentStarted(started, lift.id) })),
  };
}

/** The named director or an orchestrator, asking from its own pane. */
export function mayReadLiftedStops(context: RouterHandlerContext, paneId: string, ports: Parameters<typeof checkNamedDirector>[2]): boolean {
  if (context.laneNodeId === undefined || !isCurrentLane(context)) return false;
  if (!("refused" in checkNamedDirector(context, paneId, ports))) return true;
  return ports.feed.getRoster({ completedOnly: true })
    .some((entry) => entry.nodeId === context.laneNodeId && entry.message.paneId === paneId && roleOf(listedAgents([entry])[0]!) === "orchestrator");
}

/** `tracked-work.lifted-stops.get`: the director and the orchestrators read the list. No message lifts or takes back. */
export function liftedStopsDisposition({ store, starts, mayRead, onError }: Readonly<{
  store: LiftedStopStore;
  starts: Options["starts"];
  mayRead: (context: RouterHandlerContext, paneId: string) => boolean;
  onError: (error: unknown) => void;
}>): RouterDispositionTable["tracked-work.lifted-stops.get"] {
  return { kind: "handler", handle({ requestId, paneId }, context) {
    const reply = (result: TrackedWorkLiftedStopsResultMessage["result"]) =>
      context.send({ type: "tracked-work.lifted-stops.result", requestId, result } satisfies TrackedWorkLiftedStopsResultMessage);
    if (!mayRead(context, paneId)) return reply({ kind: "error", code: "not-allowed" });
    try {
      reply({ kind: "list", json: JSON.stringify(listLiftedStops(store, starts, Date.now(), onError)) });
    } catch (error: unknown) {
      onError(error);
      reply({ kind: "error", code: "unavailable" });
    }
  } };
}

export function createLiftedStopsRoute(options: Options): LiftedStopsRoute {
  const { store, origin } = options;
  const now = options.now ?? Date.now;

  async function readTicket(ticket: string): Promise<{ facts: StartReasons; subject: StopSubject | undefined }> {
    const read = options.reasons();
    if (read === undefined) throw new Error("tracked work is not up");
    const facts = await read(ticket, (options.deadline ?? (() => AbortSignal.timeout(START_JUDGE_LIMITS.ms)))());
    return { facts, subject: facts.issue === undefined ? undefined : { kind: "start", ...facts.issue } };
  }

  /** What holds now, what was lifted, and what could not be read. */
  function judge(ticket: string, { facts, subject }: Awaited<ReturnType<typeof readTicket>>) {
    const held = facts.reasons.filter(({ holds }) => holds);
    const { left, lifted } = reasonsLeft(held, subject === undefined ? [] : store.list(subject));
    const liftable = (reason: StartReason) => subject !== undefined && stopReasonOf(reason) !== undefined;
    const view: TicketStops = {
      ticket, ...subject === undefined ? {} : { subject, digest: stopDigest(subject, left) },
      holds: left.map((reason) => ({ text: stopText(reason), liftable: liftable(reason) })),
      unread: facts.unread.map(({ kind }) => UNREAD[kind]),
      lifted: [...new Set(lifted.map(({ lift }) => lift))],
    };
    return { view, left, canLift: left.some(liftable) };
  }

  async function lift(request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess): Promise<void> {
    const sent = liftRequestSchema.safeParse(await readSettingsJson(request));
    const ticket = sent.success ? normalizeTicketKey(sent.data.ticket) : undefined;
    if (!sent.success || ticket === undefined) return replySettings(response, 400, { error: "Give a reason of 1 to 1000 characters" });
    const { subject: shown, digest, why } = sent.data;
    const read = await readTicket(ticket);
    const { view, left, canLift } = judge(ticket, read);
    const { subject } = read;
    const changed = () => replySettings(response, 409, { refused: "changed", view });
    if (subject === undefined || subject.issueId !== shown.issueId || subject.connectionId !== shown.connectionId) return changed();
    // A second click shows the digest of a lift in force; anything else that differs has changed.
    const again = store.list(subject).find((each) => each.takenBack === undefined && digestOf(subject, each.reasons.map(({ reason }) => reason)) === digest);
    if (again === undefined && (!canLift || view.digest !== digest)) return changed();
    // CAI-7552: requirePersonFor("lift-stop") goes here; until then the verified sign-in stands alone.
    if (!isLiveOperator({ operatorAccess: access })) return replySettings(response, 403, { error: "Operator sign-in required" });
    const stored = again ?? store.lift({ subject, ticket, why, by: access.email, reasons: left });
    if (stored === undefined) return changed();
    replySettings(response, 200, { lift: stored });
  }

  async function takeBack(request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess): Promise<void> {
    const sent = takeBackRequestSchema.safeParse(await readSettingsJson(request));
    if (!sent.success) return replySettings(response, 400, { error: "Name the lift" });
    if (!isLiveOperator({ operatorAccess: access })) return replySettings(response, 403, { error: "Operator sign-in required" });
    const lift = store.takeBack(sent.data.id, access.email);
    if (lift === undefined) return replySettings(response, 404, { error: "No such lift" });
    replySettings(response, 200, { lift });
  }

  async function switchStartStops(request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess): Promise<void> {
    const sent = startStopsSwitchRequestSchema.safeParse(await readSettingsJson(request));
    if (!sent.success) return replySettings(response, 400, { error: "Say whether start stops are on or off" });
    // CAI-7552: requirePersonFor("switch-start-stops") goes here; until then the verified sign-in stands alone.
    if (!isLiveOperator({ operatorAccess: access })) return replySettings(response, 403, { error: "Operator sign-in required" });
    const startStops = store.setStartStops(sent.data.enabled, access.email);
    replySettings(response, 200, { startStops });
  }

  function handlePost(path: string, request: IncomingMessage, response: ServerResponse, access: VerifiedOperatorAccess): Promise<void> | undefined {
    if (path === LIFT_STOP_API_PATH) return lift(request, response, access);
    if (path === TAKE_BACK_LIFT_API_PATH) return takeBack(request, response, access);
    if (path === START_STOPS_SWITCH_API_PATH) return switchStartStops(request, response, access);
    return undefined;
  }

  async function handle(request: IncomingMessage, response: ServerResponse, url: Readonly<{ path: string; query: URLSearchParams }>, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const access = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    // The host's own token and a lane's credential arrive as Authorization, which every program on a machine can hold.
    if (access === undefined || !isLiveOperator({ operatorAccess: access }) || request.headers.authorization !== undefined) {
      return replySettings(response, 403, { error: "Operator sign-in required" });
    }
    if (request.method === "GET" && url.path === LIFTED_STOPS_API_PATH) {
      const reportError = (error: unknown) => options.onDiagnostic(`lifted stops could not be read: ${error instanceof Error ? error.message : String(error)}`);
      return replySettings(response, 200, listLiftedStops(store, options.starts, now(), reportError));
    }
    if (request.method === "GET" && url.path === LIFT_TICKET_API_PATH) {
      const ticket = normalizeTicketKey(url.query.get("key") ?? "");
      if (ticket === undefined) return replySettings(response, 400, { error: "Give a ticket key" });
      return replySettings(response, 200, judge(ticket, await readTicket(ticket)).view);
    }
    // A computer without a web address can't lift or switch start stops.
    if (request.method === "POST" && verifier?.acceptsPassphrase !== true && origin !== undefined && request.headers.origin === origin) {
      const posted = handlePost(url.path, request, response, access);
      if (posted !== undefined) return posted;
    }
    replySettings(response, 403, { error: "Request refused" });
  }

  const paths = new Set([LIFTED_STOPS_API_PATH, LIFT_TICKET_API_PATH, LIFT_STOP_API_PATH, TAKE_BACK_LIFT_API_PATH, START_STOPS_SWITCH_API_PATH]);
  return (request, response, verifier) => {
    const [path = "", query] = (request.url ?? "").split("?", 2);
    if (!paths.has(path)) return false;
    void handle(request, response, { path, query: new URLSearchParams(query) }, verifier).catch((error: unknown) => {
      options.onDiagnostic(`lifted stops request failed: ${error instanceof Error ? error.message : String(error)}`);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Stops can't be read" });
    });
    return true;
  };
}
