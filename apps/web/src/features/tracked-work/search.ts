import { trackedWorkPageRequestSchema, type TrackedWorkPageRequest } from "@cairn/contract/tracked-work-page";

/** The page's URL search. Absent keys read as every director and the default project. */
export interface TrackedWorkSearch {
  readonly scope?: "director" | "unassigned";
  readonly director?: string;
  readonly node?: string;
  readonly project?: string;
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

/** Keeps only what the request uses, so the URL and the request the page sends always agree. */
export function validateTrackedWorkSearch(search: Record<string, unknown>): TrackedWorkSearch {
  const { directors, project } = requestFromSearch(search);
  return {
    ...(directors.scope === "all" ? {} : { scope: directors.scope }),
    ...(directors.scope === "director" ? { director: directors.director.name, node: directors.director.node } : {}),
    ...(project === null ? {} : { project }),
  };
}
