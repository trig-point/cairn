import type { IncomingMessage, ServerResponse } from "node:http";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { movePlanDigest, MOVE_PLAN_VALID_MILLISECONDS, MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS, readHostMove, readMoveYes, saveMoveYes } from "@cairn/contract/host-move";
import { MOVE_VIEW_API_PATH, MOVE_YES_API_PATH, moveYesSchema, type MoveView, type MoveYesRefusal } from "@cairn/contract/host-move-view";
import { isLiveOperator, type AccessAssertionVerifier, type VerifiedOperatorAccess } from "./access/index.ts";
import { readSettingsJson, replySettings } from "./settings-http.ts";

export type HostMoveRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

type HostMoveOptions = Readonly<{
  /** The public address of the web app; a yes from any other page is refused. */
  origin: string | undefined;
  environment?: ConfigEnvironment;
  now?: () => number;
  onDiagnostic: (message: string) => void;
}>;

/** What is known about a move. The move program waits for the saved yes by itself; nothing here starts it. */
async function readMoveView(environment: ConfigEnvironment, now: number): Promise<MoveView> {
  const move = await readHostMove(environment);
  if (move === undefined) return { kind: "none" };
  const { plan, seenAt, lastRefusal } = move;
  const digest = movePlanDigest(plan);
  const programSilent = now - Date.parse(seenAt) >= MOVE_PROGRAM_SILENT_AFTER_MILLISECONDS;
  const yes = await readMoveYes(environment);
  if (yes?.digest === digest) return { kind: "given", plan, at: yes.at, programSilent };
  if (programSilent) return { kind: "waiting", plan, reason: "program-silent" };
  const validForMilliseconds = Date.parse(plan.madeAt) + MOVE_PLAN_VALID_MILLISECONDS - now;
  if (validForMilliseconds <= 0) return { kind: "waiting", plan, reason: "time-over" };
  return { kind: "ready", plan, digest, validForMilliseconds, ...(lastRefusal === undefined ? {} : { lastRefusal }) };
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

/** The one place in the web app that saves a yes. Only a verified Access sign-in counts, never the local token. */
export function createHostMoveRoute({ origin, environment = process.env, now = Date.now, onDiagnostic }: HostMoveOptions): HostMoveRoute {
  async function giveYes(request: IncomingMessage, response: ServerResponse, operatorAccess: VerifiedOperatorAccess): Promise<void> {
    const yes = moveYesSchema.safeParse(await readSettingsJson(request));
    if (!yes.success) return replySettings(response, 400, { error: "Send the plan's digest" });
    const { digest } = yes.data;
    const view = await readMoveView(environment, now());
    const refused = yesRefusal(view, digest);
    if (refused !== undefined) return replySettings(response, 409, { refused, view } satisfies MoveYesRefusal);
    if (!isLiveOperator({ operatorAccess })) return replySettings(response, 403, { error: "Operator sign-in required" });
    await saveMoveYes({ digest, by: operatorAccess.email, how: "button", at: new Date(now()).toISOString() }, environment);
    replySettings(response, 200, await readMoveView(environment, now()));
  }

  async function handle(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    if (operatorAccess === undefined || !isLiveOperator({ operatorAccess }) || request.headers.authorization !== undefined) {
      return replySettings(response, 403, { error: "Operator sign-in required" });
    }
    if (request.url === MOVE_VIEW_API_PATH && request.method === "GET") return replySettings(response, 200, await readMoveView(environment, now()));
    if (request.url === MOVE_YES_API_PATH && request.method === "POST" && origin !== undefined && request.headers.origin === origin) {
      return giveYes(request, response, operatorAccess);
    }
    replySettings(response, 403, { error: "Move request refused" });
  }

  return (request, response, verifier) => {
    if (request.url !== MOVE_VIEW_API_PATH && request.url !== MOVE_YES_API_PATH) return false;
    void handle(request, response, verifier).catch((error: unknown) => {
      const reason = error instanceof Error ? error.message : String(error);
      onDiagnostic(`move request failed: ${reason}`);
      // Only the operator gets this far, and the screen has to say why nothing happened.
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: reason });
    });
    return true;
  };
}
