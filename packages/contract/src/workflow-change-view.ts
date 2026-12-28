import { z } from "zod";

/** What the page reads about handed-in workflow changes. Browser-safe. */
export const WORKFLOW_CHANGES_API_PATH = "/cairn/workflow-changes";
/** A POST, so following a link or loading an image never spends GitHub quota. */
export const WORKFLOW_CHANGE_VIEW_API_PATH = "/cairn/workflow-changes/view";

const kindSchema = z.enum(["added", "changed", "deleted"]);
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
});
export type WorkflowChangeList = z.infer<typeof workflowChangeListSchema>;

export const workflowChangeViewRequestSchema = z.strictObject({ id: z.string().min(1), version: z.int().positive() });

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
  z.strictObject({ outcome: z.literal("view"), view: viewSchema }),
  z.strictObject({ outcome: z.literal("refused"), reason: z.string() }),
]);
export type WorkflowChangeViewResponse = z.infer<typeof workflowChangeViewResponseSchema>;
