import type { IncomingMessage, ServerResponse } from "node:http";
import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGES_API_PATH, workflowChangeViewRequestSchema,
  type WorkflowChangeList, type WorkflowChangeViewResponse,
} from "@cairn/contract/workflow-change-view";
import { isLiveOperator, type AccessAssertionVerifier } from "./access/index.ts";
import { readSettingsJson, replySettings } from "./settings-http.ts";
import type { LookUpWorkflowChange } from "./workflow-change-view.ts";
import type { StoredWorkflowChange } from "@cairn/contract";

export type WorkflowChangeRoute = (request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined) => boolean;

type Options = Readonly<{
  /** The public address of the web app; a view asked from any other page is refused. */
  origin: string | undefined;
  changes: Readonly<{
    listOpen(): readonly StoredWorkflowChange[];
    read(id: string, version: number): StoredWorkflowChange | undefined;
    discard(id: string, version: number): boolean;
  }>;
  lookUp: LookUpWorkflowChange;
  diagnostics: (message: unknown) => void;
}>;

const listed = ({ id, version, repository, branch, title, ticket, ownerName, updatedAt, files }: StoredWorkflowChange): WorkflowChangeList["changes"][number] => ({
  id, version, repository, branch, title, ticket, handedInBy: ownerName, handedInAt: updatedAt,
  files: files.map(({ path, change }) => ({ path, change })),
});

const POSTS: ReadonlySet<string> = new Set([WORKFLOW_CHANGE_VIEW_API_PATH, WORKFLOW_CHANGE_DISCARD_API_PATH]);

/** For the operator only: a verified Access sign-in, never the local token. An agent has its own list. */
export function createWorkflowChangeRoute({ origin, changes, lookUp, diagnostics }: Options): WorkflowChangeRoute {
  async function handle(request: IncomingMessage, response: ServerResponse, verifier: AccessAssertionVerifier | undefined): Promise<void> {
    const identity = await verifier?.verify(request.headers);
    const operatorAccess = identity?.kind === "identity" ? identity.operatorAccess : undefined;
    const live = () => operatorAccess !== undefined && isLiveOperator({ operatorAccess }) && request.headers.authorization === undefined;
    const signIn = () => replySettings(response, 403, { error: "Operator sign-in required" });
    if (!live()) return signIn();
    if (request.url === WORKFLOW_CHANGES_API_PATH && request.method === "GET") {
      return replySettings(response, 200, { changes: changes.listOpen().map(listed) } satisfies WorkflowChangeList);
    }
    if (!POSTS.has(request.url ?? "") || request.method !== "POST" || origin === undefined || request.headers.origin !== origin) {
      return replySettings(response, 403, { error: "Workflow change request refused" });
    }
    const asked = workflowChangeViewRequestSchema.safeParse(await readSettingsJson(request));
    if (!asked.success) return replySettings(response, 400, { error: "Send the change's ID and version" });
    const gone = () => replySettings(response, 404, { error: "No open change at that version" });
    if (request.url === WORKFLOW_CHANGE_DISCARD_API_PATH) {
      if (!live()) return signIn();
      return changes.discard(asked.data.id, asked.data.version) ? replySettings(response, 200, { outcome: "discarded" }) : gone();
    }
    const change = changes.read(asked.data.id, asked.data.version);
    if (change === undefined) return gone();
    const settle = await lookUp(change);
    if (!live()) return signIn();
    // It may have been withdrawn or handed in again during the GitHub read.
    if (changes.read(change.id, change.version) === undefined) return gone();
    const answer = settle();
    // Nothing on this host can send yet.
    replySettings(response, 200, (answer.outcome === "view"
      ? { ...answer, sending: { state: "not-set-up" }, lastPress: null }
      : answer) satisfies WorkflowChangeViewResponse);
  }

  return (request, response, verifier) => {
    if (request.url !== WORKFLOW_CHANGES_API_PATH && !POSTS.has(request.url ?? "")) return false;
    void handle(request, response, verifier).catch((error: unknown) => {
      diagnostics(error);
      if (!response.headersSent && !response.destroyed) replySettings(response, 503, { error: "Workflow changes unavailable" });
    });
    return true;
  };
}
