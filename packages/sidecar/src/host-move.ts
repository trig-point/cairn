import type { IncomingMessage, ServerResponse } from "node:http";
import { basename } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { movePlanDigest, MOVE_PLAN_VALID_MILLISECONDS, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS, readHostMove, readMoveYes, saveMoveYes } from "@cairn/contract/host-move";
import { MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveYesSchema, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { readSettingsJson, replySettings, savesFromPage } from "./settings-http.ts";

export type HostMoveRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

type HostMoveOptions = Readonly<{
  /** The public address of the web app; beside it only the host's own page gives a yes. */
  origin: string | undefined;
  environment: ConfigEnvironment;
  now?: () => number;
  onDiagnostic: (message: string) => void;
}>;

/** Between 0 and `limit` old. A time in the future is a wrong one, and must not stretch the limit. */
const isWithin = (age: number, limit: number) => age >= 0 && age < limit;

/** What is known about a move. The move program waits for the saved yes by itself; nothing here starts it. */
async function readMoveView(environment: ConfigEnvironment, clock: () => number): Promise<MoveView> {
  const move = await readHostMove(environment);
  if (move === undefined) return { kind: "none" };
  const { plan, seenAt, lastRefusal, checkFailed } = move;
  const digest = movePlanDigest(plan);
  const yes = await readMoveYes(environment);
  // Taken after both reads, so a sign of life written during them is not in the future.
  const now = clock();
  const programSilent = !isWithin(now - Date.parse(seenAt), MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS);
  if (yes?.digest === digest) return { kind: "given", plan, at: yes.at, programSilent };
  if (checkFailed !== undefined && isWithin(now - Date.parse(checkFailed.at), MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS)) return { kind: "waiting", plan, reason: "check-failed", because: checkFailed.reason };
  if (programSilent) return { kind: "waiting", plan, reason: "program-silent" };
  const age = now - Date.parse(plan.madeAt);
  if (!isWithin(age, MOVE_PLAN_VALID_MILLISECONDS)) return { kind: "waiting", plan, reason: "time-over" };
  return { kind: "ready", plan, digest, validForMilliseconds: MOVE_PLAN_VALID_MILLISECONDS - age, ...(lastRefusal === undefined ? {} : { lastRefusal }) };
}

/** Why this yes doesn't count, or undefined. `view` is what is true now, `digest` the plan that was on the screen. */
function yesRefusal(view: MoveView, digest: string): MoveYesRefusal["refused"] | undefined {
  switch (view.kind) {
    case "none": return "changed";
    case "given": return "already-given";
    case "waiting": return view.reason;
    case "ready": return view.digest === digest ? undefined : "changed";
  }
}

/** For the log. A JSON error quotes the file, so only the kind of failure is named. */
function describeFailure(error: unknown): string {
  const { path, cause = error } = error as { path?: unknown; cause?: unknown };
  const { code } = cause as NodeJS.ErrnoException;
  const kind = cause instanceof SyntaxError ? "not valid JSON" : code ?? "not private or not in the expected form";
  return `${typeof path === "string" ? basename(path) : "move files"}: ${kind}`;
}

/** The one place in the web app that saves a yes. Only a signed-in person counts, never the passphrase. */
export function createHostMoveRoute({ origin, environment, now = Date.now, onDiagnostic }: HostMoveOptions): HostMoveRoute {
  async function giveYes(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const yes = moveYesSchema.safeParse(await readSettingsJson(request));
    if (!yes.success) return replySettings(response, 400, { error: "Send the plan's digest" });
    const { digest } = yes.data;
    const view = await readMoveView(environment, now);
    const refused = yesRefusal(view, digest);
    if (view.kind !== "ready" || refused !== undefined) return replySettings(response, 409, { refused: refused ?? "changed", view } satisfies MoveYesRefusal);
    if (!isLiveOperator({ operatorAccess })) return replySettings(response, 403, { error: "Operator sign-in required" });
    const at = new Date(now()).toISOString();
    await saveMoveYes({ digest, by: operatorAccess.email, how: "button", at }, environment);
    // Not read again: the yes counts from here on, whatever happens to the plan's file.
    replySettings(response, 200, { kind: "given", plan: view.plan, at, programSilent: false } satisfies MoveView);
  }

  async function handle(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    if (operatorAccess === undefined || !isLiveOperator({ operatorAccess }) || request.headers.authorization !== undefined) {
      return replySettings(response, 403, { error: "Operator sign-in required" });
    }
    if (request.url === MOVE_VIEW_API_PATH && request.method === "GET") return replySettings(response, 200, await readMoveView(environment, now));
    if (request.url === MOVE_YES_API_PATH && request.method === "POST" && await savesFromPage(request, origin === undefined ? [] : [origin], verifier)) {
      return giveYes(request, response, operatorAccess);
    }
    replySettings(response, 403, { error: "Move request refused" });
  }

  return (request, response, verifier) => {
    if (request.url !== MOVE_VIEW_API_PATH && request.url !== MOVE_YES_API_PATH) return false;
    void handle(request, response, verifier).catch((error: unknown) => {
      onDiagnostic(`move request failed: ${describeFailure(error)}`);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "The move plan can't be read" });
    });
    return true;
  };
}
