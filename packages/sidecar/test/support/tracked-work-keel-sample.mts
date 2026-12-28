import type { KeelSource, StoredSnapshot } from "@cairn/contract/tracked-work";

export const KEEL_SOURCE: KeelSource = { repository: "trig-point/cairn", changeId: "tracked-work-items" };
export const KEEL_EXPRESSION = `HEAD:openspec/changes/${KEEL_SOURCE.changeId}/tasks.md`;

type Row = Readonly<{ task: string; ticket: string | null; dependsOn?: readonly string[]; checked?: boolean; waitsFor?: string }>;

/** A tasks.md with one `json keel` block, as the keel reader accepts it. */
export function tasksFile(rows: readonly Row[], extra = ""): string {
  const lines = rows.map(({ task, checked }) => `- [${checked === true ? "x" : " "}] ${task} Task ${task}`);
  const block = { version: 1, tasks: rows.map(({ task, ticket, dependsOn, waitsFor }) => ({ task, ticket, noPr: null, dependsOn: dependsOn ?? [], complexity: "standard", gate: null, waitsFor })) };
  return ["# Tasks", "", "## 1. Build", "", ...lines, "", extra, "## Keel", "", "```json keel", JSON.stringify(block, null, 2), "```", ""].join("\n");
}

export const KEEL_ROWS: readonly Row[] = [
  { task: "1.1", ticket: "CAI-1", checked: true },
  { task: "1.2", ticket: "CAI-2", dependsOn: ["1.1"] },
  { task: "1.3", ticket: "CAI-3", dependsOn: ["1.2"] },
  { task: "1.4", ticket: "CAI-9" },
];

/** The facts the reader stores for `KEEL_ROWS`. */
export const KEEL_SNAPSHOT: StoredSnapshot<"keel"> = {
  sections: [{ section: 1, title: "Build" }],
  tasks: KEEL_ROWS.map(({ task, ticket, dependsOn, checked }) => ({
    task, section: 1, title: `Task ${task}`, text: `Task ${task}`, checked: checked === true, ticket, noPr: null, dependsOn: [...dependsOn ?? []], complexity: "standard" as const,
  })),
};

/** GitHub's GraphQL reply for the keel query: the blob, or what `object` answers when it is not one. */
export function keelReply(object: unknown, repository = KEEL_SOURCE.repository, revision: unknown = { oid: "a".repeat(40) }): unknown {
  return { data: { rateLimit: { cost: 1, limit: 5000, remaining: 4000, resetAt: "2026-12-08T01:00:00Z" }, repository: { nameWithOwner: repository, revision, object } } };
}

/** A blob as GitHub's `object` answers it. */
export const blob = (text: unknown = tasksFile(KEEL_ROWS), isTruncated: unknown = false) => ({ text, isTruncated });
