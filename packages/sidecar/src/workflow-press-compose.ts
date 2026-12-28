/** Joins the press to the host's vault, GitHub keys and operator asks. */
import { githubOperatorSchema, githubWorkflowAppVaultSchema } from "@cairn/contract";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { githubWorkflowAppsVault, readCredentialVault } from "./credential-vault.ts";
import type { GitHubAccessRoutes } from "./github-access.ts";
import { createWorkflowChangeRoute, type WorkflowChangeRoute } from "./workflow-change-route.ts";
import { WorkflowPresses, type Account, type WorkflowPressOptions } from "./workflow-press.ts";
import type { workflowChangeDisposition } from "./workflow-changes.ts";

const ACCOUNT_LIMIT_MS = 7000;
const NO_ANSWER = "GitHub did not answer. Try again";

type Options = Pick<WorkflowPressOptions, "origin" | "lookUp" | "diagnostics" | "dependencies"> & Readonly<{
  changes: ReturnType<typeof workflowChangeDisposition>;
  asks: Readonly<{
    postPressAsk(post: Readonly<{ id: string; machine: string; title: string; body: string }>): string | undefined;
    withdrawCommandAsk(id: string): void;
  }>;
  machine: string;
  stateDirectory: string;
  githubAccess: Pick<GitHubAccessRoutes, "readToken"> | undefined;
}>;

/** By the token saved in Settings, read inside the host; nothing a page or a lane sends counts. */
export async function readOperator(owner: string, { githubAccess, diagnostics, dependencies }: Options): Promise<Account | string> {
  let read = false;
  try {
    const key = await githubAccess?.readToken(owner);
    read = true;
    if (key?.kind !== "available") return `Add a GitHub token for ${owner} in Settings first`;
    const response = await (dependencies?.fetch ?? fetch)(new URL("/user", GITHUB_API_ORIGIN), {
      headers: { accept: "application/vnd.github+json", "user-agent": "cairn", authorization: `Bearer ${key.token}` },
      redirect: "error", signal: AbortSignal.timeout(ACCOUNT_LIMIT_MS),
    });
    if (response.status === 401) return `The GitHub token for ${owner} no longer works. Replace it in Settings`;
    return response.ok ? githubOperatorSchema.parse(await response.json()) : NO_ANSWER;
  } catch (error) {
    // The name only: a fetch or parse message can quote what it was given.
    diagnostics(`Workflow change account lookup failed: ${error instanceof Error ? error.name : "unknown"}`);
    return read ? NO_ANSWER : "The saved GitHub tokens can't be read";
  }
}

export function composeWorkflowChanges(options: Options): WorkflowChangeRoute {
  const { origin, changes, lookUp, diagnostics, asks, machine, stateDirectory, dependencies } = options;
  const vault = githubWorkflowAppsVault(stateDirectory);
  const presses = new WorkflowPresses({
    origin, lookUp, diagnostics, changes, ...(dependencies === undefined ? {} : { dependencies }),
    database: () => changes.database(),
    asks: { post: (id, title, body) => asks.postPressAsk({ id, machine, title, body }), withdraw: id => asks.withdrawCommandAsk(id) },
    app: async (owner) => {
      if (vault === undefined) return undefined;
      const reading = await readCredentialVault(vault, githubWorkflowAppVaultSchema);
      if (reading.kind === "rows") return reading.rows.findLast(row => row.owner === owner);
      if (reading.kind !== "missing") diagnostics(`GitHub app vault unreadable: ${reading.reason}`);
      return undefined;
    },
    account: owner => readOperator(owner, options),
  });
  try {
    presses.recover();
  } catch (error) {
    diagnostics(new Error("Workflow change presses not recovered", { cause: error }));
  }
  return createWorkflowChangeRoute({ origin, changes, presses, lookUp, diagnostics });
}
