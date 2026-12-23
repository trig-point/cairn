import { LINEAR_WEB_ORIGIN } from "./linear-team-keys.ts";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export type LinearTarget = Readonly<{ kind: "project" | "initiative"; slug: string; workspace?: string }>;

/**
 * The slug ID of the project or initiative, plus its workspace when given a URL, from a Linear web address (any subpath,
 * query or fragment) or, for a project, a bare slug; or null. A UUID is refused: the store keys on the exact ref, so the
 * same one pasted both ways would make two items.
 */
export function parseLinearTarget(text: string): LinearTarget | null {
  const trimmed = text.trim();
  const url = URL.canParse(trimmed) ? new URL(trimmed) : null;
  const path = url === null
    ? [undefined, undefined, undefined, trimmed]
    : url.protocol === "https:" && url.hostname === new URL(LINEAR_WEB_ORIGIN).hostname ? /^\/([^/]+)\/(project|initiative)\/([^/]+)/u.exec(url.pathname) : null;
  const slug = path?.[3]?.toLowerCase();
  if (slug === undefined || UUID.test(slug)) return null;
  const id = /^(?:[a-z0-9]+-)*([0-9a-f]{12})$/u.exec(slug)?.[1];
  if (id === undefined) return null;
  const kind = path?.[2] === "initiative" ? "initiative" : "project";
  return path?.[1] === undefined ? { kind, slug: id } : { kind, slug: id, workspace: path[1].toLowerCase() };
}

/** What a project is registered with when only its address is given; the host picks the connection from the workspace. */
export function projectRegistrationInput({ slug, workspace }: LinearTarget) {
  return { projectRef: { externalId: slug }, words: slug, tier: "now", doneCheck: { kind: "merged-prs" }, workspace } as const;
}
