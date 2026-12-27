import { normalizeTicketKey } from "@cairn/contract/tracked-work";
import { trackedWorkPageRequestSchema, type ProjectDetail, type TrackedWorkPageRequest } from "@cairn/contract/tracked-work-page";

import { refKey, type TaskOpenRequest } from "./issues/issuesModel.ts";
import type { ListControl } from "./pagedLists.ts";

/** The page's URL search. Absent keys read as every director and the default project. */
export interface TrackedWorkSearch {
  readonly scope?: "director" | "unassigned";
  readonly director?: string;
  readonly node?: string;
  readonly project?: string;
  /** An initiative whose summary shows in place of a project; the page never sends it to the host. */
  readonly initiative?: string;
  /** A ticket to open once in `project`; the page never sends it to the host. */
  readonly ticket?: string;
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The request a search asks for; a search the contract would refuse falls back to its directors or the default. */
export function requestFromSearch(search: Record<string, unknown>): TrackedWorkPageRequest {
  const scope = text(search.scope);
  const directors = scope === "director"
    ? { scope, director: { name: text(search.director), node: text(search.node) } }
    : { scope: scope === "unassigned" ? scope : "all" };
  const project = text(search.project) ?? null;
  for (const candidate of [{ directors, project }, { directors, project: null }, { directors: { scope: "all" }, project }]) {
    const parsed = trackedWorkPageRequestSchema.safeParse(candidate);
    if (parsed.success) return parsed.data;
  }
  return { directors: { scope: "all" }, project: null };
}

/** Keeps only what the request uses, so the URL and the request the page sends always agree, plus a ticket of an explicit project. */
export function validateTrackedWorkSearch(search: Record<string, unknown>): TrackedWorkSearch {
  const { directors, project } = requestFromSearch(search);
  const ticket = project === null ? undefined : normalizeTicketKey(text(search.ticket) ?? "");
  const initiative = project === null ? text(search.initiative) || undefined : undefined;
  return {
    ...(directors.scope === "all" ? {} : { scope: directors.scope }),
    ...(directors.scope === "director" ? { director: directors.director.name, node: directors.director.node } : {}),
    ...(project === null ? {} : { project }),
    ...(ticket === undefined ? {} : { ticket }),
    ...(initiative === undefined ? {} : { initiative }),
  };
}

/** The search with the given keys removed. */
export const withoutKeys = (search: object, ...keys: string[]) => Object.fromEntries(Object.entries(search).filter(([key]) => !keys.includes(key)));

export type TicketLookup = Readonly<{ kind: "wait" | "show" | "more" | "absent" }> | Readonly<{ kind: "open"; request: TaskOpenRequest }>;

/** The next step for an arriving ticket. It stays while the project, its membership or a slice is still being read. A failed Completed slice ends the lookup, with the list open so its Retry shows. */
export function ticketLookup(detail: ProjectDetail, ticket: string, completed?: ListControl<unknown>): TicketLookup {
  if (detail.members === null) return { kind: "wait" };
  const issueRef = detail.members.find((member) => member.identifier.toUpperCase() === ticket)?.issueRef;
  if (issueRef !== undefined) {
    const task = detail.taskMapping.find((entry) => refKey(entry.issueRef) === refKey(issueRef))?.task;
    return { kind: "open", request: task === undefined ? { kind: "ticket", issueRef } : { kind: "task", task } };
  }
  if (completed === undefined) return { kind: "absent" };
  if (!completed.ready || completed.fetching) return { kind: "wait" };
  if (!completed.open) return { kind: "show" };
  if (completed.failed) return { kind: "absent" };
  if (completed.more) return { kind: "more" };
  return { kind: completed.loaded ? "absent" : "wait" };
}
