import type { TrackedState } from "@cairn/contract/tracked-work";
import type { MirrorFailure, MirrorProject, MirrorReadBack, MirrorSettings, MirrorStatus, MirrorUpdate, MirrorWrite, ProjectHealth, TrackerMirror } from "./tracked-work-drivers.ts";
import type { LinearQuotaKind } from "./tracked-work-linear-quota.ts";

type Fields = Record<string, unknown>;
type StatusRead = Readonly<{ kind: "read"; statuses: readonly MirrorStatus[] }> | MirrorFailure;

type GraphError = Readonly<{ message: string; code: string | null; path: readonly unknown[] }>;
/** What one send did: never sent, sent with no reply, or replied. `malformed` marks a reply whose body or errors are not GraphQL's shape. */
export type Exchange =
  | Readonly<{ kind: "unsent"; reason: string; deferred: boolean }>
  | Readonly<{ kind: "no-reply"; reason: "timeout" | "unreachable" | "aborted" }>
  | Readonly<{ kind: "replied"; status: number; malformed: boolean; data: Fields | null; errors: readonly GraphError[] }>;
export type MirrorTransport = (query: string, variables: Fields, signal: AbortSignal, kind: LinearQuotaKind) => Promise<Exchange>;

export type MirrorTarget =
  | Readonly<{ kind: "mapped"; statusId: string }>
  | Readonly<{ kind: "not-synchronized"; reason: "state-not-mapped" | "mapped-status-invalid" }>
  | Readonly<{ kind: "pending" }>
  | null;

const STATUS_PAGE_SIZE = 100;
const STATUS_PAGE_CAP = 5;
const HEALTHS: ReadonlySet<string> = new Set<ProjectHealth>(["onTrack", "atRisk", "offTrack"]);
const PERMISSION_CODES: ReadonlySet<string> = new Set(["AUTHENTICATION_ERROR", "FORBIDDEN"]);

const STATUSES_QUERY = `query MirrorStatuses($after: String) {
  projectStatuses(first: ${STATUS_PAGE_SIZE}, after: $after) { nodes { id name type archivedAt } pageInfo { hasNextPage endCursor } } }`;
const PROJECT_QUERY = "query MirrorProject($id: String!) { project(id: $id) { id status { id } health archivedAt trashed } }";
const UPDATE_QUERY = `query MirrorUpdate($id: ID!) {
  projectUpdates(includeArchived: true, filter: { id: { eq: $id } }) { nodes { id body project { id } } pageInfo { hasNextPage } } }`;
const SET_STATUS = "mutation MirrorSetStatus($id: String!, $statusId: String!) { projectUpdate(id: $id, input: { statusId: $statusId }) { success } }";
const CREATE_UPDATE = "mutation MirrorCreateUpdate($input: ProjectUpdateCreateInput!) { projectUpdateCreate(input: $input) { success } }";

class Malformed extends Error {}
const MALFORMED: MirrorFailure = { kind: "failed", reason: "malformed-response" };

function record(value: unknown): Fields {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Malformed();
  return value as Fields;
}

function text(value: unknown): string {
  if (typeof value !== "string" || value === "") throw new Malformed();
  return value;
}

/**
 * The mirror outcome for an item: null when its project is not listed; `not-synchronized` with zero mutations when its
 * state has no mapped status or the mapped one is not in the catalog; `pending` until a complete catalog read exists.
 */
export function mirrorTarget(config: MirrorSettings | undefined, projectRef: string, state: TrackedState, catalog: StatusRead | undefined): MirrorTarget {
  if (config === undefined || !config.projects.includes(projectRef)) return null;
  const statusId = config.statuses[state];
  if (statusId === undefined) return { kind: "not-synchronized", reason: "state-not-mapped" };
  if (catalog?.kind !== "read") return { kind: "pending" };
  return catalog.statuses.some((status) => status.id === statusId) ? { kind: "mapped", statusId } : { kind: "not-synchronized", reason: "mapped-status-invalid" };
}

/** Which parts of a version a readback confirms: the target status, and an update with this ID, project and body. */
export function confirmedParts(readBack: MirrorReadBack, expected: Readonly<{ projectId: string; statusId: string; updateId: string; body: string }>) {
  const { project, update } = readBack;
  return {
    status: project.id === expected.projectId && project.statusId === expected.statusId,
    update: update !== null && update.id === expected.updateId && update.projectId === expected.projectId && update.body === expected.body,
  };
}

/** A refusal shared by reads and mutations, or null when the reply needs the operation's own reading. */
function refusal(exchange: Exchange): MirrorFailure | null {
  if (exchange.kind === "unsent") return { kind: exchange.deferred ? "deferred" : "failed", reason: exchange.reason };
  if (exchange.kind === "no-reply") return { kind: exchange.reason === "aborted" ? "deferred" : "transient", reason: exchange.reason };
  const codes = exchange.errors.map((error) => error.code);
  if (exchange.status === 401 || exchange.status === 403 || codes.some((code) => code !== null && PERMISSION_CODES.has(code))) return { kind: "failed", reason: "permission-refused" };
  if (exchange.status === 429 || codes.includes("RATELIMITED")) return { kind: "transient", reason: "rate-limited" };
  if (exchange.status >= 500) return { kind: "transient", reason: `http-${exchange.status}` };
  const [only] = exchange.errors;
  if (exchange.errors.length === 1 && only?.message === "Entity not found: Project") return { kind: "failed", reason: "project-missing" };
  return null;
}

/** Reads and writes one Linear connection's mirrored projects through the driver's transport; it holds the status catalog for one interval. */
export class LinearMirror implements TrackerMirror {
  readonly settings: MirrorSettings;
  readonly #send: MirrorTransport;
  readonly #now: () => Date;
  readonly #intervalMs: number;
  #catalog: Readonly<{ at: number; result: StatusRead }> | null = null;
  #invalidatedAt: number | null = null;

  constructor(settings: MirrorSettings, send: MirrorTransport, now: () => Date, intervalMs: number) {
    this.settings = settings;
    this.#send = send;
    this.#now = now;
    this.#intervalMs = intervalMs;
  }

  async readStatuses(signal: AbortSignal): Promise<StatusRead> {
    const now = this.#now().getTime();
    if (this.#catalog !== null && now - this.#catalog.at < this.#intervalMs) return this.#catalog.result;
    const statuses: MirrorStatus[] = [];
    let after: string | null = null;
    let result: StatusRead | null = null;
    for (let page = 0; result === null; page += 1) {
      if (page === STATUS_PAGE_CAP) {
        result = { kind: "failed", reason: "catalog-incomplete" };
        break;
      }
      const reply: string | null | MirrorFailure = await readLinearWriteSource(this.#send, STATUSES_QUERY, { after }, signal, (data) => {
        const connection = record(data.projectStatuses);
        const pageInfo = record(connection.pageInfo);
        if (!Array.isArray(connection.nodes) || typeof pageInfo.hasNextPage !== "boolean") throw new Malformed();
        for (const node of connection.nodes.map(record)) {
          if (node.archivedAt == null) statuses.push({ id: text(node.id), name: text(node.name), type: text(node.type) });
        }
        return pageInfo.hasNextPage ? text(pageInfo.endCursor) : null;
      }, undefined, "poll");
      if (typeof reply === "object" && reply !== null) result = reply;
      else if (reply === null) result = { kind: "read", statuses };
      else after = reply;
    }
    // A deferral sent nothing, so the next drain may ask again; anything else holds for the interval.
    if (result.kind !== "deferred") this.#catalog = { at: now, result };
    return result;
  }

  /** Drops the cached catalog after Linear rejects a status ID, at most once per interval, so a status archived since the read is seen. */
  #invalidateStatuses(): void {
    const now = this.#now().getTime();
    if (this.#invalidatedAt !== null && now - this.#invalidatedAt < this.#intervalMs) return;
    this.#invalidatedAt = now;
    this.#catalog = null;
  }

  async readProject(projectRef: string, signal: AbortSignal, kind: LinearQuotaKind = "single"): Promise<Readonly<{ kind: "read"; project: MirrorProject }> | MirrorFailure> {
    return readLinearWriteSource(this.#send, PROJECT_QUERY, { id: projectRef }, signal, (data) => {
      const project = record(data.project);
      if (project.archivedAt != null || project.trashed === true) return { kind: "failed", reason: "project-archived" } as const;
      const health = project.health ?? null;
      if (health !== null && (typeof health !== "string" || !HEALTHS.has(health))) throw new Malformed();
      return { kind: "read", project: { id: text(project.id), statusId: project.status == null ? null : text(record(project.status).id), health: health as ProjectHealth | null } } as const;
    }, undefined, kind);
  }

  async findUpdate(updateId: string, signal: AbortSignal): Promise<Readonly<{ kind: "found"; update: MirrorUpdate }> | Readonly<{ kind: "absent" }> | MirrorFailure> {
    return readLinearWriteSource(this.#send, UPDATE_QUERY, { id: updateId }, signal, (data) => {
      const connection = record(data.projectUpdates);
      if (!Array.isArray(connection.nodes) || record(connection.pageInfo).hasNextPage !== false) throw new Malformed();
      const [node, ...rest] = connection.nodes.map(record);
      if (node === undefined) return { kind: "absent" } as const;
      if (rest.length > 0 || node.id !== updateId) throw new Malformed();
      return { kind: "found", update: { id: updateId, body: typeof node.body === "string" ? node.body : text(node.body), projectId: text(record(node.project).id) } } as const;
    });
  }

  async readBack(projectRef: string, updateId: string, signal: AbortSignal): Promise<MirrorReadBack | MirrorFailure> {
    const project = await this.readProject(projectRef, signal);
    if (project.kind !== "read") return project;
    const update = await this.findUpdate(updateId, signal);
    if (update.kind !== "found" && update.kind !== "absent") return update;
    return { kind: "read", project: project.project, update: update.kind === "found" ? update.update : null };
  }

  async setStatus(projectId: string, statusId: string, signal: AbortSignal): Promise<MirrorWrite> {
    const written = await writeLinearWriteSource(this.#send, SET_STATUS, { id: projectId, statusId }, signal, "projectUpdate", "status-rejected");
    if (written.kind === "failed" && written.reason === "status-rejected") this.#invalidateStatuses();
    return written;
  }

  async createUpdate(update: Readonly<{ id: string; projectId: string; body: string; health: ProjectHealth | null }>, signal: AbortSignal): Promise<MirrorWrite> {
    const { health, ...input } = update;
    return writeLinearWriteSource(this.#send, CREATE_UPDATE, { input: health === null ? input : { ...input, health } }, signal, "projectUpdateCreate", "update-rejected");
  }
}

export async function readLinearWriteSource<Result>(send: MirrorTransport, query: string, variables: Fields, signal: AbortSignal, parse: (data: Fields) => Result,
  readErrors?: (errors: readonly GraphError[]) => Result, kind: LinearQuotaKind = "single"): Promise<Result | MirrorFailure> {
  const exchange = await send(query, variables, signal, kind);
  const refused = refusal(exchange);
  if (refused !== null) return refused;
  if (exchange.kind !== "replied" || exchange.malformed) return MALFORMED;
  // A GraphQL error reply carries null data, so the errors decide before the data's shape does.
  if (exchange.status !== 200) return { kind: "failed", reason: "source-error" };
  if (exchange.errors.length > 0) return readErrors?.(exchange.errors) ?? { kind: "failed", reason: "source-error" };
  if (exchange.data === null) return MALFORMED;
  try {
    return parse(exchange.data);
  } catch (error) {
    if (error instanceof Malformed) return MALFORMED;
    throw error;
  }
}

/** A mutation with no reply, or a server error, may still have landed, so only a readback can settle it. */
export async function writeLinearWriteSource(send: MirrorTransport, query: string, variables: Fields, signal: AbortSignal, field: string, rejected: string): Promise<MirrorWrite> {
  const exchange = await send(query, variables, signal, "single");
  if (exchange.kind === "no-reply" || (exchange.kind === "replied" && exchange.status >= 500)) {
    return { kind: "unresolved", reason: exchange.kind === "no-reply" ? exchange.reason : `http-${exchange.status}` };
  }
  const refused = refusal(exchange);
  if (refused !== null) return refused;
  if (exchange.kind !== "replied" || exchange.malformed) return { kind: "unresolved", reason: "malformed-response" };
  if (exchange.errors.length > 0 || exchange.status !== 200) return { kind: "failed", reason: rejected };
  const payload = exchange.data?.[field];
  const success = typeof payload === "object" && payload !== null ? (payload as Fields).success : undefined;
  return success === true ? { kind: "accepted" } : success === false ? { kind: "failed", reason: "not-accepted" } : { kind: "unresolved", reason: "malformed-response" };
}
