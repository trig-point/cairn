import { z } from "zod";
import { LOCAL_SIGN_IN_COMMAND } from "./local-sign-in.ts";

/** What the page reads about handed-in workflow changes. Browser-safe. */
export const WORKFLOW_CHANGES_PAGE_PATH = "/workflow-changes";
export const WORKFLOW_CHANGES_API_PATH = "/cairn/workflow-changes";
/** A POST, so following a link or loading an image never spends GitHub quota. */
export const WORKFLOW_CHANGE_VIEW_API_PATH = "/cairn/workflow-changes/view";
export const WORKFLOW_CHANGE_DISCARD_API_PATH = "/cairn/workflow-changes/discard";
export const WORKFLOW_CHANGE_PRESS_API_PATH = "/cairn/workflow-changes/press";
/** The operator confirms that access is gone when handing it back could not be proven. */
export const WORKFLOW_CHANGE_REMOVED_API_PATH = "/cairn/workflow-changes/removed";
/** Asks GitHub for one more approval that is only used to delete it. */
export const WORKFLOW_CHANGE_HAND_BACK_API_PATH = "/cairn/workflow-changes/hand-back";
export const WORKFLOW_CHANGE_RETURN_API_PATH = "/cairn/workflow-changes/return";
export const WORKFLOW_APPROVAL_SIGN_IN = `Run ${LOCAL_SIGN_IN_COMMAND} to sign in, then start again.`;

export const workflowChangeReturnRequestSchema = z.strictObject({
  state: z.string().min(1).max(128), code: z.string().min(1).max(512).nullable(),
});
export const workflowChangeReturnResponseSchema = z.strictObject({ changeId: z.string().min(1) });

const kindSchema = z.enum(["added", "changed", "deleted"]);

/** Access that may still be open at GitHub, named so a page clears only what it showed. */
const unprovenSchema = z.strictObject({
  pressId: z.string().min(1), settingsUrl: z.url({ protocol: /^https$/u, hostname: /^github\.com$/u }),
  /** Why the last hand-back failed. */
  problem: z.string().optional(),
});
export type WorkflowUnproven = z.infer<typeof unprovenSchema>;
const changeFields = {
  id: z.string().min(1),
  version: z.int().positive(),
  repository: z.string(),
  branch: z.string(),
  title: z.string(),
  ticket: z.string().optional(),
  handedInBy: z.string().optional(),
  handedInAt: z.iso.datetime(),
};

export const workflowChangeListSchema = z.strictObject({
  changes: z.array(z.strictObject({ ...changeFields, files: z.array(z.strictObject({ path: z.string(), change: kindSchema })) })),
  /** No longer open, but still readable at its address. */
  sent: z.array(z.strictObject({ id: changeFields.id, version: changeFields.version })).optional(),
  unproven: unprovenSchema.optional(),
});
export type WorkflowChangeList = z.infer<typeof workflowChangeListSchema>;

export const workflowChangeViewRequestSchema = z.strictObject({ id: z.string().min(1), version: z.int().positive() });

export const workflowChangeAccessRequestSchema = z.strictObject({ pressId: z.string().min(1) });
export const workflowChangeRemovedResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("removed") }),
  z.strictObject({ outcome: z.literal("refused"), reason: z.string() }),
]);
export type WorkflowChangeRemovedResponse = z.infer<typeof workflowChangeRemovedResponseSchema>;

export const workflowChangeDiscardResponseSchema = z.strictObject({ outcome: z.literal("discarded") });

/** The digest of the view the operator read, so nothing else can be sent. */
export const workflowChangePressRequestSchema = z.strictObject({ id: z.string().min(1), version: z.int().positive(), digest: z.string().min(1) });
export type WorkflowChangePressRequest = z.infer<typeof workflowChangePressRequestSchema>;
export const workflowChangePressResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("github"), url: z.url({ protocol: /^https$/u, hostname: /^github\.com$/u }) }),
  z.strictObject({ outcome: z.literal("refused"), reason: z.string() }),
]);
export type WorkflowChangePressResponse = z.infer<typeof workflowChangePressResponseSchema>;

const sendingSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("not-set-up") }),
  z.strictObject({ state: z.literal("ready") }),
  z.strictObject({ state: z.literal("running") }),
  unprovenSchema.extend({ state: z.literal("unproven") }),
]);
export type WorkflowSending = z.infer<typeof sendingSchema>;

/** Sending and handing the access back can each fail independently. */
const pressSchema = z.strictObject({
  outcome: z.enum(["sent", "not-sent", "unknown"]),
  /** Why it was not sent, or why that is not known. */
  reason: z.string().nullable(),
  commit: z.string().nullable(),
  handedBack: z.boolean(),
  /** Not proven then, and cleared since. */
  cleared: z.boolean().optional(),
});
export type WorkflowPress = z.infer<typeof pressSchema>;

/** A file GitHub does not have and a file that could not be read are different answers. */
const textSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("text"), text: z.string() }),
  z.strictObject({ kind: z.literal("absent") }),
  z.strictObject({ kind: z.literal("unreadable") }),
]);
export type WorkflowText = z.infer<typeof textSchema>;

/** Git's mode as a number: 33188 is 100644. */
const modeSchema = z.int().nullable();

const viewSchema = z.strictObject({
  ...changeFields,
  /** The head the agent named. */
  head: z.string(),
  reason: z.string().optional(),
  repositoryNumber: z.int().nullable(),
  defaultBranch: z.strictObject({ name: z.string(), commit: z.string() }).nullable(),
  commitMessage: z.string(),
  files: z.array(z.strictObject({
    path: z.string(),
    change: kindSchema,
    head: textSchema,
    headMode: modeSchema,
    default: textSchema,
    /** Null for a deleted file. */
    newText: z.string().nullable(),
  })),
  /** What else differs from the default branch under the workflow and action folders. */
  otherFiles: z.array(z.strictObject({
    path: z.string(),
    change: kindSchema,
    /** A folder too deep to be listed file by file. */
    folder: z.boolean(),
    headMode: modeSchema,
    defaultMode: modeSchema,
    /** Only for files under .github/workflows/. */
    texts: z.strictObject({ head: textSchema, default: textSchema }).optional(),
  })),
  complete: z.boolean(),
  missing: z.array(z.string()),
  /** Only a complete view has one. */
  digest: z.string().nullable(),
});
export type WorkflowChangeView = z.infer<typeof viewSchema>;

export const workflowChangeViewResponseSchema = z.discriminatedUnion("outcome", [
  z.strictObject({ outcome: z.literal("view"), view: viewSchema, sending: sendingSchema, lastPress: pressSchema.nullable() }),
  z.strictObject({ outcome: z.literal("refused"), reason: z.string() }),
]);
export type WorkflowChangeViewResponse = z.infer<typeof workflowChangeViewResponseSchema>;
