import type { RefreshResult, StoredSnapshot, TrackedState, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { LinearQuotaKind } from "./tracked-work-linear-quota.ts";

/** What a read spent at its source: requests sent and summed points, null when any request got no reply or a reply did not report them. */
export type ReadCost = Readonly<{ requests: number; points: number | null }>;

/**
 * Project and membership are separate evidence: a project can be read while its membership read fails.
 * `canonicalProjectId` is the tracker's lower-case project UUID, present once the read's first page resolved with a valid one.
 */
export type MembershipRead = Readonly<{ project: RefreshResult<"project">; membership: RefreshResult<"membership">; cost: ReadCost; canonicalProjectId?: string }>;

/**
 * Members from the last accepted membership read. A driver confirms any missing from a new list before dropping them,
 * and reuses them for unchanged issues only when `reusable` says the latest attempt was that read. `blockersDue` names
 * the closed members whose blockers are read again this time: those with a lane assignment and those on the hourly sweep.
 */
export type MembershipBaseline = Readonly<{ members: StoredSnapshot<"membership">["members"]; reusable: boolean; blockersDue?: ReadonlySet<string> }>;

/** One links result per asked issue ID, keyed by that ID; a member's failure never takes its siblings' results with it. */
export type LinkReads = ReadonlyMap<string, RefreshResult<"links">> & Readonly<{ cost: ReadCost }>;

/** A project as its initiative's list gives it; a finished one is never newly tracked. */
export type ListedProject = Readonly<{ slugId: string; id: string; finished: boolean }>;

/** An initiative's name and every project under it, child initiatives' and archived ones included. `absent` is Linear's own not-found for the initiative. */
export type InitiativeRead = Readonly<{ cost: ReadCost }> & (
  | Readonly<{ outcome: "read"; name: string; projects: readonly ListedProject[] }>
  | Readonly<{ outcome: "absent" }>
  | Readonly<{ outcome: "failed"; failure: string }>
);

/**
 * Why a mirror send gave no usable answer. `deferred`: nothing left the host (quota or abort), so the row stays as it
 * was and no retry is charged. `transient`: one in-attempt retry is allowed. `failed`: recorded until the next interval.
 */
export type MirrorFailure = Readonly<{ kind: "deferred" | "transient" | "failed"; reason: string }>;
/** A mutation that was sent but whose effect is unknown until a readback settles it. */
export type MirrorWrite = Readonly<{ kind: "accepted" }> | Readonly<{ kind: "unresolved"; reason: string }> | MirrorFailure;
export type ProjectHealth = "onTrack" | "atRisk" | "offTrack";
export type MirrorProject = Readonly<{ id: string; statusId: string | null; health: ProjectHealth | null }>;
export type MirrorUpdate = Readonly<{ id: string; body: string; projectId: string }>;
export type MirrorStatus = Readonly<{ id: string; name: string; type: string }>;
type MoveHistory = Readonly<{ toStateId: string | null; at: number; sourceActor: Readonly<{ type: string; subType: string | null }> | null }>;
export type MoveTicketRead = Readonly<{
  kind: "read"; state: Readonly<{ id: string; category: WorkflowCategory }>;
  history: readonly MoveHistory[]; statuses: readonly MirrorStatus[];
}> | Readonly<{ kind: "left" }> | MirrorFailure;
export type MirrorReadBack = Readonly<{ kind: "read"; project: MirrorProject; update: MirrorUpdate | null }>;

/** The projects a connection mirrors, by the ref an item stores, and the status each state maps to. */
export type MirrorSettings = Readonly<{ projects: readonly string[]; statuses: Readonly<Partial<Record<TrackedState, string>>> }>;

/** Writes a tracked item's state back to its source project: reads that confirm, and the two mutations. Nothing here retries. */
export type TrackerMirror = Readonly<{
  settings: MirrorSettings;
  /** The unarchived project statuses, read at most once per refresh interval and again after a rejected status ID. */
  readStatuses(signal: AbortSignal): Promise<Readonly<{ kind: "read"; statuses: readonly MirrorStatus[] }> | MirrorFailure>;
  readProject(projectRef: string, signal: AbortSignal, kind?: LinearQuotaKind): Promise<Readonly<{ kind: "read"; project: MirrorProject }> | MirrorFailure>;
  /** `absent` only on a complete, error-free empty answer, archived updates included. */
  findUpdate(updateId: string, signal: AbortSignal): Promise<Readonly<{ kind: "found"; update: MirrorUpdate }> | Readonly<{ kind: "absent" }> | MirrorFailure>;
  readBack(projectRef: string, updateId: string, signal: AbortSignal): Promise<MirrorReadBack | MirrorFailure>;
  /** A rejected status ID also drops the cached catalog, at most once per refresh interval. */
  setStatus(projectId: string, statusId: string, signal: AbortSignal): Promise<MirrorWrite>;
  /** A null health is left out, so the source keeps or applies its own default. */
  createUpdate(update: Readonly<{ id: string; projectId: string; body: string; health: ProjectHealth | null }>, signal: AbortSignal): Promise<MirrorWrite>;
}>;

/** One tracker account's reads, and its mirror when the connection opts in. Every read failure comes back as a `failed` result, never a throw. */
export type TrackerDriver = Readonly<{
  refreshIntervalMs: number;
  readMembership(projectId: string, signal: AbortSignal, baseline?: MembershipBaseline): Promise<MembershipRead>;
  readLinks(issueIds: readonly string[], signal: AbortSignal, keepReserve?: boolean): Promise<LinkReads>;
  readWorkflowTeams?(projectId: string, signal: AbortSignal): Promise<Readonly<{ result: RefreshResult<"workflow-teams">; cost: ReadCost }>>;
  readInitiative(initiativeId: string, signal: AbortSignal): Promise<InitiativeRead>;
  readMoveTicket?(issueId: string, projectId: string, pullRequests: readonly string[], signal: AbortSignal, spend?: (cost: ReadCost) => void): Promise<MoveTicketRead>;
  writeMoveTicket?(issueId: string, stateId: string, signal: AbortSignal, spend?: (cost: ReadCost) => void): Promise<MirrorWrite>;
  mirror?: TrackerMirror;
}>;

export class TrackerReadRefusal extends Error {
  readonly reason: "connection-unknown";

  constructor(connectionId: string) {
    super(`No tracker driver is registered for connection ${connectionId}`);
    this.name = "TrackerReadRefusal";
    this.reason = "connection-unknown";
  }
}

/** Built once at startup from the configured connections, so no vendor list exists outside the code that reads config. */
export class TrackerDriverRegistry {
  readonly #drivers: ReadonlyMap<string, TrackerDriver>;

  constructor(drivers: ReadonlyMap<string, TrackerDriver>) {
    this.#drivers = new Map(drivers);
  }

  driverFor(connectionId: string): TrackerDriver {
    const driver = this.#drivers.get(connectionId);
    if (driver === undefined) throw new TrackerReadRefusal(connectionId);
    return driver;
  }

  connections(): readonly (readonly [string, TrackerDriver])[] {
    return [...this.#drivers];
  }
}
