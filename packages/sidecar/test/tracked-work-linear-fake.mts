import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

type Fields = Record<string, unknown>;
export type Call = Readonly<{ url: string; init: RequestInit; name: string; query: string; variables: Fields }>;
type Detail = Readonly<{ description?: string | null; history?: readonly Fields[]; relations?: readonly Fields[]; attachments?: readonly string[] }> | "missing";

/** The project's UUID, which Linear returns where the tracked ref holds the URL slug. */
export const PROJECT_UUID = "5b0c2d9e-7a41-4f63-9c1e-2d8f4a6b3e70";

/** Real responses recorded by the CAI-5376 smoke against the Tracked work board project. */
export const captured = JSON.parse(readFileSync(new URL("./fixtures/tracked-work/linear-captured.json", import.meta.url), "utf8")) as Record<string, Fields>;
const capturedNotFound = (captured.missingIssueInBatch!.errors as Fields[])[0]!;
const issueTemplate = ((captured.ProjectIssues1!.body as { data: { project: { issues: { nodes: Fields[] } } } }).data.project.issues.nodes)[0]!;

export const notFound = (alias: string, entity = "Issue"): Fields =>
  ({ ...capturedNotFound, message: `Entity not found: ${entity}`, path: [alias] });

/** Without an explicit `updatedAt`, the fake derives one from the issue and its history, as any edit moves Linear's. */
export const issue = (id: string, type = "backlog", extra: Fields = {}): Fields =>
  ({ ...issueTemplate, updatedAt: undefined, id, identifier: `CAI-${id}`, state: { id: `state-${type}`, type, name: type }, labelIds: [], previousIdentifiers: [], ...extra });

/** The CAI-5462 probe's real class labels (CAI's three classes and clerical, PER's standard and judgment), CAI-5045's swap row and CAI-5500's comment. */
export const classCaptured = JSON.parse(readFileSync(new URL("./fixtures/tracked-work/linear-class-captured.json", import.meta.url), "utf8")) as Record<string, Fields> & { labels: Fields[] };
const CLASS_LABELS: readonly Fields[] = classCaptured.labels;
/** The CAI team's label for a class name. */
export const classLabel = (name: string): string => String(CLASS_LABELS.findLast((label) => label.name === name)!.id);

function version(node: Fields, detail: Detail | undefined): string {
  const digest = createHash("sha256").update(JSON.stringify([node, detail === "missing" ? null : detail?.history ?? []])).digest().readUInt32BE(0);
  return new Date(Date.parse("2026-12-01T00:00:00.000Z") + digest).toISOString();
}

export const move = (id: string, createdAt: string, from: string | null, to: string | null): Fields => ({
  id, createdAt, fromStateId: from && `state-${from}`, toStateId: to && `state-${to}`,
  fromState: from && { type: from }, toState: to && { type: to },
});

function linkPage(list: readonly Fields[], after: unknown, query: string): Fields {
  const asked = /externalLinks\(first: (\d+)\)/u.exec(query)?.[1];
  return page(list, after, asked === undefined ? list.length : Number(asked));
}

function page(list: readonly Fields[], after: unknown, size: number): Fields {
  const start = typeof after === "string" ? Number(after) : 0;
  const hasNextPage = start + size < list.length;
  return { nodes: list.slice(start, start + size), pageInfo: { hasNextPage, endCursor: hasNextPage ? String(start + size) : null } };
}

/** A mirrored project as Linear holds it; the mirror's mutations change it in place. */
export type MirrorSource = { project: Fields | "missing"; statuses: readonly Fields[]; updates: Fields[] };

function answerMirror(mirror: MirrorSource, { name, variables }: Call, size: number): Fields | undefined {
  const project = mirror.project;
  const input = variables.input as Fields | undefined;
  if (name === "MirrorStatuses") return { data: { projectStatuses: page(mirror.statuses, variables.after, size) } };
  if (name === "MirrorUpdate") return { data: { projectUpdates: { nodes: mirror.updates.filter((update) => update.id === variables.id), pageInfo: { hasNextPage: false } } } };
  if (project === "missing") return name.startsWith("Mirror") ? { errors: [notFound("project", "Project")], data: null } : undefined;
  if (name === "MirrorProject") return { data: { project } };
  if (name === "MirrorSetStatus") {
    if (!mirror.statuses.some((status) => status.id === variables.statusId)) return { errors: [{ message: "Argument Validation Error", extensions: { code: "INVALID_INPUT" }, path: ["projectUpdate"] }], data: null };
    project.status = { id: variables.statusId };
    return { data: { projectUpdate: { success: true } } };
  }
  if (name === "MirrorCreateUpdate" && input !== undefined) {
    // Linear gives a project with no health onTrack when an update leaves health out.
    project.health = input.health ?? project.health ?? "onTrack";
    mirror.updates.push({ id: input.id, body: input.body, project: { id: input.projectId } });
    return { data: { projectUpdateCreate: { success: true } } };
  }
  return undefined;
}

export type Webhook = { url: string; enabled: boolean; archivedAt: string | null };
/** A workspace's webhooks and the key's user as Linear holds them; the create and the delete change `hooks` in place. */
export type WebhookSource = Readonly<{ hooks: Map<string, Webhook>; organization: Readonly<{ id: string; urlKey: string }>; admin: boolean }>;

function answerWebhooks({ hooks, organization, admin }: WebhookSource, { name, variables }: Call, size: number): Fields | undefined {
  if (name === "SettingsCheck" || name === "SettingsWebhookAdmin") return { data: { viewer: { admin, organization } } };
  if (name === "SettingsWebhooks") return { data: { webhooks: page([...hooks].map(([id, { url }]) => ({ id, url })), variables.after, size) } };
  if (name === "SettingsWebhookCreate") {
    const input = variables.input as { id: string; url: string };
    hooks.set(input.id, { url: input.url, enabled: true, archivedAt: null });
    return { data: { webhookCreate: { success: true, webhook: { id: input.id, enabled: true } } } };
  }
  if (name !== "SettingsWebhook" && name !== "SettingsWebhookDelete") return undefined;
  const id = String(variables.id), alias = name === "SettingsWebhook" ? "webhook" : "webhookDelete";
  if (!hooks.has(id)) return { errors: [notFound(alias, "Webhook")], data: null };
  return { data: { [alias]: alias === "webhook" ? hooks.get(id) : { success: hooks.delete(id) } } };
}

export type Source = Readonly<{
  issues: readonly Fields[];
  /** The project's own `id` on every page; unset means PROJECT_UUID. */
  projectId?: string;
  archived?: ReadonlySet<string>;
  /** The project's resource links, as Linear returns them. */
  externalLinks?: readonly Fields[];
  /** Where a placement read finds an issue the list left out; unset means another project. */
  placements?: Readonly<Record<string, Fields>>;
  details?: Readonly<Record<string, Detail>>;
  /** What the label query returns; unset means the probed class labels. */
  labels?: readonly Fields[];
  /** Each issue's comments, oldest first. */
  comments?: Readonly<Record<string, readonly Fields[]>>;
  teamStates?: Readonly<Record<string, readonly string[]>>;
  /** The key's own workspace: its address name and team keys, `nestedPage` to a page. */
  workspace?: Readonly<{ urlKey: string; teams: readonly string[] }>;
  nestedPage?: number;
  /** The tracked initiative as Linear lists it: its projects by slug ID, or with their other fields; "missing" is Linear's not-found. */
  initiative?: Readonly<{ name: string; projects: readonly (string | Readonly<{ slugId: string } & Fields>)[] }> | "missing";
  respond?: (call: Call, count: number) => unknown;
  mirror?: MirrorSource;
  webhooks?: WebhookSource;
  projectUpdatedAt?: string;
  /** Applies the call, then loses its reply as a dropped connection would. */
  dropReply?: (call: Call) => boolean;
  complexity?: (call: Call) => number | string | undefined;
}>;

/** Stands in for Linear's GraphQL endpoint only, answering each named query the way the captured responses do. */
export function fakeLinear(source: Source) {
  const calls: Call[] = [];
  const nested = source.nestedPage ?? 50;
  const detailOf = (id: unknown): Detail => source.details?.[String(id)] ?? {};
  const answer = (call: Call): Fields => {
    const { name, query, variables } = call;
    const mirrored = source.mirror === undefined ? undefined : answerMirror(source.mirror, call, nested);
    if (mirrored !== undefined) return mirrored;
    const webhook = source.webhooks === undefined ? undefined : answerWebhooks(source.webhooks, call, nested);
    if (webhook !== undefined) return webhook;
    if (name === "WorkspaceTeams" && source.workspace !== undefined) {
      return { data: { organization: { urlKey: source.workspace.urlKey }, teams: page(source.workspace.teams.map((key) => ({ key })), variables.after, nested) } };
    }
    if (name === "ProjectIssues") {
      const visible = source.issues.filter((node) => query.includes("includeArchived: true") || !source.archived?.has(String(node.id)))
        .map((node) => node.updatedAt === undefined ? { ...node, updatedAt: version(node, source.details?.[String(node.id)]) } : node);
      return { data: { project: { id: source.projectId ?? PROJECT_UUID, name: "Tracked work board", url: "https://linear.app/cairn/project/tracked-work", updatedAt: source.projectUpdatedAt ?? "2026-12-04T01:33:01.325Z", externalLinks: linkPage(source.externalLinks ?? [], null, query), issues: page(visible, variables.after, Number(variables.first)) } } };
    }
    if (name === "InitiativeProjects") {
      const { initiative } = source;
      return initiative === undefined || initiative === "missing" ? { errors: [notFound("initiative", "Initiative")], data: null }
        : { data: { initiative: { id: "initiative-uuid", name: initiative.name, projects: page(initiative.projects.map((project) => ({ id: `uuid-${typeof project === "string" ? project : project.slugId}`, archivedAt: null, trashed: null, status: { type: "started" }, ...(typeof project === "string" ? { slugId: project } : project) })), variables.after, nested) } } };
    }
    if (name === "WorkspaceStates") {
      const states = Object.entries(source.teamStates ?? {}).flatMap(([team, ids]) => ids.map((id) => ({ id, name: id, team: { id: team } })));
      return { data: { workflowStates: page(states, variables.after, 3) } };
    }
    if (name === "ClassLabels") {
      const names = variables.names as readonly string[];
      return { data: { issueLabels: page((source.labels ?? CLASS_LABELS).filter((label) => names.includes(String(label.name))), variables.after, nested) } };
    }
    const commentsOf = (id: unknown) => source.comments?.[String(id)] ?? [];
    if (name === "IssueComments") return { data: { issue: { comments: page(commentsOf(variables.id), variables.after, nested) } } };
    if (name === "ProjectLinkPages") return { data: { project: { externalLinks: linkPage(source.externalLinks ?? [], variables.after, query) } } };
    const lists = (detail: Detail) => detail === "missing" ? { description: null, history: [], relations: [], attachments: [] }
      : { description: detail.description ?? null, history: detail.history ?? [], relations: detail.relations ?? [], attachments: (detail.attachments ?? []).map((url) => ({ url })) };
    if (name === "IssueAttachments") return { data: { issue: { attachments: page(lists(detailOf(variables.id)).attachments, variables.after, Number(variables.first)) } } };
    if (name === "IssueHistory") return { data: { issue: { history: page(lists(detailOf(variables.id)).history, variables.after, nested) } } };
    if (name === "IssueBlockers") return { data: { issue: { inverseRelations: page(lists(detailOf(variables.id)).relations, variables.after, nested) } } };
    const aliases = Object.entries(variables).filter(([key]) => /^id\d+$/u.test(key)).map(([key, id]) => [`issue${key.slice(2)}`, id] as const);
    const missing = aliases.find(([, id]) => detailOf(id) === "missing");
    if (missing !== undefined) return { errors: [notFound(missing[0])], data: null };
    return { data: Object.fromEntries(aliases.map(([alias, id]) => {
      const { description, history, relations, attachments } = lists(detailOf(id));
      if (name === "IssueLinks") return [alias, { attachments: page(attachments, null, Number(variables.first)) }];
      if (name === "ProjectLinks") return [alias, { externalLinks: linkPage(source.externalLinks ?? [], null, query) }];
      if (name === "IssueCommentPages") return [alias, { comments: page(commentsOf(id), null, nested) }];
      if (name === "IssuePlacements") return [alias, source.placements?.[String(id)] ?? { trashed: false, project: { id: "8e1f0a3c-2b5d-4c7e-9f60-1a2b3c4d5e6f" } }];
      return [alias, {
        ...(query.includes("description") ? { description } : {}),
        ...(query.includes("history(") ? { history: page(history, null, nested) } : {}),
        ...(query.includes("inverseRelations(") ? { inverseRelations: page(relations, null, nested) } : {}),
      }];
    })) };
  };
  const fetchRequest = (url: string, init: RequestInit): Promise<Response> => {
    const { query, variables } = JSON.parse(init.body as string) as { query: string; variables: Fields };
    const call: Call = { url, init, query, variables, name: /(?:query|mutation) (\w+)/u.exec(query)?.[1] ?? "" };
    calls.push(call);
    const override = source.respond?.(call, calls.filter((earlier) => earlier.name === call.name).length);
    if (override instanceof Response) return Promise.resolve(override);
    if (source.dropReply?.(call) === true) {
      answer(call);
      return Promise.reject(new TypeError("fetch failed"));
    }
    const cost = (source.complexity ?? ((named) => named.name === "IssueDetails" ? 5_760 : named.name === "ProjectIssues" ? 442 : 100))(call);
    return Promise.resolve(Response.json(override ?? answer(call), cost === undefined ? {} : { headers: { "x-complexity": String(cost) } }));
  };
  return { calls, fetchRequest };
}
