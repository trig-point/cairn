import type { IncomingMessage, ServerResponse } from "node:http";
import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH,
  WORKFLOW_APPROVAL_SIGN_IN, WORKFLOW_CHANGE_RETURN_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGES_API_PATH, WORKFLOW_CHANGES_PAGE_PATH,
  workflowChangeAccessRequestSchema, workflowChangePressRequestSchema, workflowChangeReturnRequestSchema, workflowChangeViewRequestSchema,
  type WorkflowChangeList, type WorkflowChangePressResponse, type WorkflowChangeViewResponse,
} from "@cairn/contract/workflow-change-view";
import { isLiveOperator, type AccessAssertionVerifier } from "./access/index.ts";
import { checkPersonRequest, personCheckCompleted } from "./person-check-http.ts";
import { readSettingsJson, replySettings, savesFromPage } from "./settings-http.ts";
import type { LookUpWorkflowChange } from "./workflow-change-view.ts";
import { GITHUB_WORKFLOW_PUSH_CALLBACK_PATH, SEND_WORKFLOW_CHANGE, type StoredWorkflowChange } from "@cairn/contract";
import type { WorkflowApprovalPage, WorkflowPresses } from "./workflow-press.ts";

export type WorkflowChangeRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

type Options = Readonly<{
  /** The public address of the web app; a view asked from any other page is refused. */
  origin: string | undefined;
  changes: Readonly<{
    listOpen(): readonly StoredWorkflowChange[];
    discard(id: string, version: number): boolean;
    shown(id: string, version: number): StoredWorkflowChange | undefined;
    listSent(): readonly StoredWorkflowChange[];
    isSending(id: string): boolean;
  }>;
  /** Absent where nothing can send. */
  presses?: WorkflowPresses;
  lookUp: LookUpWorkflowChange;
  diagnostics: (message: unknown) => void;
}>;

const listed = ({ id, version, repository, branch, title, ticket, ownerName, updatedAt, files }: StoredWorkflowChange): WorkflowChangeList["changes"][number] => ({
  id, version, repository, branch, title, ticket, handedInBy: ownerName, handedInAt: updatedAt,
  files: files.map(({ path, change }) => ({ path, change })),
});

const POSTS: ReadonlySet<string> = new Set([
  WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH,
  WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH, WORKFLOW_CHANGE_RETURN_API_PATH,
]);

type Operator = Readonly<{ email: string | undefined; live: () => boolean; local: WorkflowApprovalPage | undefined }>;

async function readOperator(request: IncomingMessage, verifier: AccessAssertionVerifier | undefined, publicOrigin: string | undefined): Promise<Operator> {
  const identity = await verifier?.verify(request.headers);
  const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
  const localOrigin = publicOrigin === undefined && verifier?.localSignIn === true ? verifier.ownOrigin?.() : undefined;
  const ownerId = operatorAccess?.localOwnerId;
  return {
    email: operatorAccess?.email,
    live: () => operatorAccess !== undefined && isLiveOperator({ operatorAccess }) && request.headers.authorization === undefined,
    local: localOrigin !== undefined && ownerId !== undefined ? { origin: localOrigin, ownerId } : undefined,
  };
}

const signIn = (response: ServerResponse) => replySettings(response, 403, { error: "Operator sign-in required" });
const gone = (response: ServerResponse) => replySettings(response, 404, { error: "No open change at that version" });

function replyPress(response: ServerResponse, answer: WorkflowChangePressResponse | undefined): void {
  if (answer === undefined) return signIn(response);
  replySettings(response, 200, answer);
}

/** For the operator only: a verified sign-in, never the passphrase. An agent has its own list. */
export function createWorkflowChangeRoute({ origin, changes, presses, lookUp, diagnostics }: Options): WorkflowChangeRoute {
  /** GitHub's own navigation back, so no origin to check; its query holds the code and is never repeated. */
  function comeBack(response: ServerResponse, operator: Operator, query: URLSearchParams): void {
    const location = presses?.returned(query, operator.live() ? operator.email : undefined) ?? WORKFLOW_CHANGES_PAGE_PATH;
    response.writeHead(303, { location, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
  }

  async function comeBackLocally(request: IncomingMessage, response: ServerResponse, { local, email, live }: Operator): Promise<void> {
    if (local === undefined || email === undefined || !live()) return replySettings(response, 403, { error: WORKFLOW_APPROVAL_SIGN_IN });
    if (request.method !== "POST" || request.headers.origin !== local.origin) {
      return replySettings(response, 403, { error: "Open Workflow changes on this computer and start again." });
    }
    const asked = workflowChangeReturnRequestSchema.safeParse(await readSettingsJson(request));
    if (!live()) return replySettings(response, 403, { error: WORKFLOW_APPROVAL_SIGN_IN });
    if (!asked.success) return replySettings(response, 400, { error: "GitHub did not return an approval. Start again." });
    if (presses === undefined) return replySettings(response, 409, { error: "Set up sending in Settings, then start again." });
    const answer = presses.returnedLocally(asked.data.state, asked.data.code, email, local);
    replySettings(response, "error" in answer ? 409 : 200, answer);
  }

  /** The two requests that are about earlier access, not about one change. */
  async function clear(path: string, request: IncomingMessage, response: ServerResponse, { email, live, local }: Operator): Promise<void> {
    const asked = workflowChangeAccessRequestSchema.safeParse(await readSettingsJson(request));
    if (!asked.success) return replySettings(response, 400, { error: "Send the press's ID" });
    if (presses === undefined || email === undefined) return replySettings(response, 409, { error: "Sending isn't set up" });
    if (path === WORKFLOW_CHANGE_HAND_BACK_API_PATH) return replyPress(response, await presses.handBack(asked.data.pressId, email, live, local));
    if (!live()) return signIn(response);
    replySettings(response, 200, presses.remove(asked.data.pressId, email));
  }

  async function view(response: ServerResponse, change: StoredWorkflowChange, { live, local }: Operator): Promise<void> {
    const settle = await lookUp(change);
    const sending = await presses?.sending(change.repository, local) ?? { state: "not-set-up" as const };
    if (!live()) return signIn(response);
    // It may have been withdrawn or handed in again during the GitHub read.
    if (changes.shown(change.id, change.version) === undefined) return gone(response);
    const answer = settle();
    replySettings(response, 200, (answer.outcome === "view"
      ? { ...answer, sending, lastPress: presses?.lastPress(change.id) ?? null }
      : answer) satisfies WorkflowChangeViewResponse);
  }

  async function press(request: IncomingMessage, response: ServerResponse, { email, live, local }: Operator, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const asked = workflowChangePressRequestSchema.safeParse(await readSettingsJson(request));
    if (!asked.success) return replySettings(response, 400, { error: "Send the change's ID, version and digest" });
    if (presses === undefined || email === undefined) return replyPress(response, { outcome: "refused", reason: "Sending isn't set up." });
    let answer: WorkflowChangePressResponse | undefined;
    const checked = await checkPersonRequest(request, verifier, SEND_WORKFLOW_CHANGE, asked.data, async confirmed => {
      answer = await presses.begin(asked.data, email, () => live() && confirmed(), local);
    }, origin === undefined ? [] : [origin]);
    if (answer === undefined && !live()) return signIn(response);
    if (!personCheckCompleted(checked) || answer === undefined) {
      return replyPress(response, { outcome: "refused", reason: "message" in checked ? checked.message : "Confirm again to send." });
    }
    replyPress(response, answer);
  }

  async function post(path: string, request: IncomingMessage, response: ServerResponse, operator: Operator, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    if (path === WORKFLOW_CHANGE_PRESS_API_PATH) return press(request, response, operator, verifier);
    if (path === WORKFLOW_CHANGE_HAND_BACK_API_PATH || path === WORKFLOW_CHANGE_REMOVED_API_PATH) return clear(path, request, response, operator);
    const asked = workflowChangeViewRequestSchema.safeParse(await readSettingsJson(request));
    if (!asked.success) return replySettings(response, 400, { error: "Send the change's ID and version" });
    const { id, version } = asked.data;
    if (path === WORKFLOW_CHANGE_DISCARD_API_PATH) {
      if (!operator.live()) return signIn(response);
      if (changes.isSending(id)) return replySettings(response, 409, { error: "This change is being sent" });
      return changes.discard(id, version) ? replySettings(response, 200, { outcome: "discarded" }) : gone(response);
    }
    const change = changes.shown(id, version);
    return change === undefined ? gone(response) : view(response, change, operator);
  }

  async function handle(path: string, request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const operator = await readOperator(request, verifier, origin);
    if (path === WORKFLOW_CHANGE_RETURN_API_PATH) return comeBackLocally(request, response, operator);
    if (path === GITHUB_WORKFLOW_PUSH_CALLBACK_PATH) {
      return comeBack(response, operator, new URLSearchParams(request.url!.slice(GITHUB_WORKFLOW_PUSH_CALLBACK_PATH.length)));
    }
    if (!operator.live()) return signIn(response);
    if (path === WORKFLOW_CHANGES_API_PATH && request.method === "GET") {
      const unproven = presses?.unproven();
      return replySettings(response, 200, {
        changes: changes.listOpen().map(listed), sent: changes.listSent().map(({ id, version }) => ({ id, version })),
        ...(unproven === undefined ? {} : { unproven }),
      } satisfies WorkflowChangeList);
    }
    const needsGitHub = path === WORKFLOW_CHANGE_PRESS_API_PATH || path === WORKFLOW_CHANGE_HAND_BACK_API_PATH;
    const pageVerifier = needsGitHub && operator.local === undefined ? undefined : verifier;
    if (!POSTS.has(path) || request.method !== "POST" || !await savesFromPage(request, origin === undefined ? [] : [origin], pageVerifier)) {
      return replySettings(response, 403, { error: "Workflow change request refused" });
    }
    await post(path, request, response, operator, verifier);
  }

  return (request, response, verifier) => {
    const whole = request.url ?? "";
    const path = whole.startsWith(`${GITHUB_WORKFLOW_PUSH_CALLBACK_PATH}?`) && request.method === "GET" ? GITHUB_WORKFLOW_PUSH_CALLBACK_PATH : whole;
    // The local callback only loads the static page. The signed POST is the first use of its query.
    if (origin === undefined && path === GITHUB_WORKFLOW_PUSH_CALLBACK_PATH) return false;
    if (origin !== undefined && path === WORKFLOW_CHANGE_RETURN_API_PATH) return false;
    if (path !== WORKFLOW_CHANGES_API_PATH && path !== GITHUB_WORKFLOW_PUSH_CALLBACK_PATH && !POSTS.has(path)) return false;
    void handle(path, request, response, verifier).catch((error: unknown) => {
      if (path === WORKFLOW_CHANGE_RETURN_API_PATH) diagnostics(`Workflow approval failed: ${error instanceof Error ? error.name : "unknown"}`);
      else diagnostics(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Workflow changes unavailable" });
    });
    return true;
  };
}
