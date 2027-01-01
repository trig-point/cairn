import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { LOCAL_SIGN_IN_HEADER, SEND_WORKFLOW_CHANGE } from "@cairn/contract";
import { confirmPersonHeaders, PersonConfirmationCancelled } from "../person-check/index.ts";
import {
  WORKFLOW_CHANGE_DISCARD_API_PATH, WORKFLOW_CHANGE_HAND_BACK_API_PATH, WORKFLOW_CHANGE_PRESS_API_PATH, WORKFLOW_CHANGE_REMOVED_API_PATH, WORKFLOW_CHANGE_VIEW_API_PATH,
  WORKFLOW_CHANGE_RETURN_API_PATH, WORKFLOW_CHANGES_API_PATH, workflowChangeDiscardResponseSchema, workflowChangeRemovedResponseSchema, type WorkflowChangeRemovedResponse, workflowChangeListSchema, workflowChangePressResponseSchema,
  workflowChangeReturnResponseSchema,
  workflowChangeViewResponseSchema, type WorkflowChangeList, type WorkflowChangePressResponse, type WorkflowChangeViewResponse,
} from "@cairn/contract/workflow-change-view";

export const workflowChangeKeys = {
  list: () => ["workflow-changes", "list"] as const,
  view: (id: string, version: number) => ["workflow-changes", "view", id, version] as const,
};

/** A view waits for the host's read of GitHub. */
const REQUEST_TIMEOUT_MILLISECONDS = 30_000;

/** Its message is the line on the screen. */
export class WorkflowProblem extends Error {}

async function send(path: string, body?: object, signal?: AbortSignal, headers?: Record<string, string>): Promise<unknown> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS);
  // `manual` keeps a redirect to the sign-in page apart from a host that doesn't answer.
  const response = await fetch(path, {
    cache: "no-store", mode: "same-origin", redirect: "manual", signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
    ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }),
  });
  if (response.type === "opaqueredirect" || response.status === 401 || response.status === 403) throw new WorkflowProblem("Your sign-in ended");
  if (response.status === 404) throw new WorkflowProblem("This change was replaced or withdrawn");
  if (!response.ok) throw new WorkflowProblem("The host can't answer");
  return response.json();
}

export const readWorkflowChanges = async (signal?: AbortSignal): Promise<WorkflowChangeList> =>
  workflowChangeListSchema.parse(await send(WORKFLOW_CHANGES_API_PATH, undefined, signal));

export const readWorkflowChange = async (id: string, version: number, signal?: AbortSignal): Promise<WorkflowChangeViewResponse> =>
  workflowChangeViewResponseSchema.parse(await send(WORKFLOW_CHANGE_VIEW_API_PATH, { id, version }, signal));

export async function pressSend(id: string, version: number, digest: string): Promise<WorkflowChangePressResponse> {
  const fields = { id, version, digest };
  try {
    const proof = await confirmPersonHeaders("Confirm sending this workflow change.", SEND_WORKFLOW_CHANGE, fields);
    return workflowChangePressResponseSchema.parse(await send(WORKFLOW_CHANGE_PRESS_API_PATH, fields, undefined, proof));
  } catch (error) {
    if (error instanceof PersonConfirmationCancelled) throw new WorkflowProblem(error.message, { cause: error });
    throw error;
  }
}

export const pressHandBack = async (pressId: string): Promise<WorkflowChangePressResponse> =>
  workflowChangePressResponseSchema.parse(await send(WORKFLOW_CHANGE_HAND_BACK_API_PATH, { pressId }));

export async function returnWorkflowApproval(approval: { state: string; code: string | null }, signIn: string): Promise<{ changeId: string } | { error: string }> {
  try {
    const response = await fetch(WORKFLOW_CHANGE_RETURN_API_PATH, {
      method: "POST", cache: "no-store", mode: "same-origin", redirect: "error",
      headers: { "content-type": "application/json", [LOCAL_SIGN_IN_HEADER]: signIn },
      body: JSON.stringify(approval), signal: AbortSignal.timeout(REQUEST_TIMEOUT_MILLISECONDS),
    });
    const body: unknown = await response.json();
    if (response.ok) return workflowChangeReturnResponseSchema.parse(body);
    if (typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" && response.status < 500) {
      return { error: body.error };
    }
  } catch (error) {
    console.warn("Could not return the workflow approval", error instanceof Error ? error.name : "unknown");
  }
  return { error: `${PRODUCT_NAME} couldn't finish the approval. Go back to Workflow changes.` };
}

export async function discardWorkflowChange(id: string, version: number): Promise<void> {
  workflowChangeDiscardResponseSchema.parse(await send(WORKFLOW_CHANGE_DISCARD_API_PATH, { id, version }));
}

export const confirmAccessRemoved = async (pressId: string): Promise<WorkflowChangeRemovedResponse> =>
  workflowChangeRemovedResponseSchema.parse(await send(WORKFLOW_CHANGE_REMOVED_API_PATH, { pressId }));
