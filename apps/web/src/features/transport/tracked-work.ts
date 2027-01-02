import {
  errorSchema,
  MAX_TRACKED_WORK_REPLY_BYTES,
  parseLinearTarget,
  projectRegistrationInput,
  TRACKED_WORK_REQUEST_DEADLINE_MS,
  trackedWorkOrchestratorSavedSchema,
  trackedWorkPageSnapshotSchema,
  trackedWorkRegisteredSchema,
  trackedWorkRemovedSchema,
  trackedWorkSliceSnapshotSchema,
  trackedWorkSummarySnapshotSchema,
  trackedWorkWorkflowSavedSchema,
  type ErrorMessage,
  type TrackedWorkOrchestratorSetMessage,
  type TrackedWorkPageGetMessage,
  type TrackedWorkRegisterMessage,
  type TrackedWorkRemoveMessage,
  type TrackedWorkSliceGetMessage,
  type TrackedWorkSummaryGetMessage,
  type TrackedWorkWorkflowSetMessage,
} from "@cairn/contract";
import type { WorkflowOverride } from "@cairn/contract/tracked-work";
import { LINEAR_CONFIG_KEY } from "@cairn/contract/config-values";
import {
  decodeBoardListTolerant,
  decodeTrackedWorkPageTolerant,
  decodeTrackedWorkSliceTolerant,
  decodeTrackedWorkSummaryTolerant,
  encodeTrackedWorkPageRequest,
  encodeTrackedWorkSliceRequest,
  TRACKED_WORK_SLICE_FRAME_MAX_BYTES,
  TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES,
  type BoardList,
  type SourceStatus,
  type TrackedWorkPage,
  type TrackedWorkPageRequest,
  type TrackedWorkSlice,
  type TrackedWorkSliceRequest,
  type TrackedWorkSummary,
} from "@cairn/contract/tracked-work-page";

import type { FleetTransportState } from "../../shared/fleet/model.ts";
import { createClientRequestId } from "./hello.ts";

/**
 * Why a read gave no page. `unsupported`: the sidecar has no tracked work route. `unconfigured`: the route has no
 * tracker set up. `no-linear`: the host config names no Linear connection. `oversized` and `invalid`: the reply broke the contract. `transient`: anything a retry may fix.
 */
export type TrackedWorkFailure = "unsupported" | "unconfigured" | "no-linear" | "denied" | "oversized" | "invalid" | "transient";

/** What a read shows: the full page, or a summary when the sidecar serves one. */
export type TrackedWorkShown = TrackedWorkPage | TrackedWorkSummary;

const EMPTY_SOURCE: SourceStatus = { state: "not-read-yet", oldestConfirmedAt: null, lastReadAt: null, failedOrUnread: 0 };

/** What a slice read gave; `failed` is any read that gave no slice. */
export type SliceReply = TrackedWorkSlice["result"] | { readonly kind: "failed" };
export type SliceReader = (request: TrackedWorkSliceRequest) => Promise<SliceReply>;
/** The board's list, of one project or of all; null is any read that gave none. */
export type BoardReader = (project?: string) => Promise<BoardList | null>;

export type TrackedWorkReading =
  | { readonly kind: "loading" }
  /**
   * `selecting` is true from a new selection until its read answers. `page` is then that project's last content of this visit, or,
   * for a project not read yet, the last page, whose `request` still names its own selection.
   */
  | { readonly kind: "ready"; readonly page: TrackedWorkShown; readonly selecting: boolean }
  /** `last` keeps that page, with its own read time, only through transient failures and disconnects. */
  | { readonly kind: "failed"; readonly failure: TrackedWorkFailure; readonly last: TrackedWorkShown | null }
  | { readonly kind: "disconnected"; readonly last: TrackedWorkShown | null };

/**
 * Whether the page may read. Access refusal comes from the fleet transport, as on the Usage and Fleet Health pages, and
 * sign-in expiry from the Access probe; the reader keeps no copy of either.
 */
export type TrackedWorkAccess = "open" | "denied" | "expired";

export function trackedWorkAccess(transport: FleetTransportState | undefined, signInExpired: boolean): TrackedWorkAccess {
  if (transport === "unauthenticated") return "denied";
  return signInExpired ? "expired" : "open";
}

/**
 * `refused` carries the route's error code and named field. `invalid-input` is not a Linear project or initiative URL or a project slug, and
 * nothing was sent. `failed` was never sent. `unknown` was sent but got no answer before the deadline or a disconnect.
 */
export type TrackedWorkRegisterOutcome =
  /** `initiative`: `itemId` is the initiative's own ID, which no page can select. */
  | Readonly<{ kind: "registered"; itemId: string; created: boolean; initiative?: true }>
  | Readonly<{ kind: "refused"; code: ErrorMessage["code"]; fieldPath: string | null }>
  | Readonly<{ kind: "invalid-input" | "failed" | "unknown" }>;

/** `refused` also covers a save that was never sent. `unknown` was sent and got no answer, so it may have been stored. */
export type OrchestratorSave = "saved" | "saved-role-missing" | "refused" | "unknown";
export type WorkflowSave =
  | Readonly<{ kind: "saved" | "unknown" }>
  | Readonly<{ kind: "refused"; reason: string | null; fieldPath: string | null }>;

export interface TrackedWorkReader {
  read: () => TrackedWorkReading;
  subscribe: (listener: () => void) => () => void;
  activate: () => () => void;
  /** Re-reads the current selection; a no-op after the sidecar answered unsupported or denied. */
  refresh: () => void;
  /** Shows and reads a new selection; the same selection again only repeats a failed read. */
  select: (request: TrackedWorkPageRequest) => void;
  /**
   * Registers a Linear project URL or slug, or an initiative URL, on the host's Linear connection for the URL's workspace. Once it is
   * registered, new or not, the page reads again; a project is selected. A call while one is pending returns that one.
   */
  register: (project: string) => Promise<TrackedWorkRegisterOutcome>;
  /** Removes a tracked project and reads the page again. Resolves false when it was refused, never sent or unanswered. */
  /** The item IDs the host deleted, or null when nothing was removed. */
  remove: (itemId: string) => Promise<readonly string[] | null>;
  /** Names the project's orchestrator, or none with null, and reads the page again unless the save was refused. */
  setOrchestrator: (itemId: string, name: string | null) => Promise<OrchestratorSave>;
  /** Sets or clears the project's post-merge setting and reads the page again unless the save was refused. */
  setWorkflow: (itemId: string, value: WorkflowOverride | null) => Promise<WorkflowSave>;
  /** One slice of a summary's Completed or PR list. Never rejects: no slice, however it was lost, is `failed`. */
  readSlice: SliceReader;
  /** Never rejects. Unlike a slice it names no page revision, so another selection does not end it. */
  readBoard: BoardReader;
}

/** A project's own part of a page; the rest covers every project. */
type OpenedProject = Pick<TrackedWorkShown, "readAt" | "selection">;

const loading: TrackedWorkReading = { kind: "loading" };
const requestPrefix = "tracked-work";
/** Disjoint from the page reads' prefix, so neither kind of reply can settle the other. */
const registerPrefix = "tracked-register";
const slicePrefix = "tracked-slice";
const boardPrefix = "tracked-board";
const removePrefix = "tracked-remove";
const orchestratorPrefix = "tracked-orchestrator";
const workflowPrefix = "tracked-workflow";
const failedSlice: SliceReply = { kind: "failed" };
const encoder = new TextEncoder();
const DEFAULT_REQUEST = encodeRequest({ directors: { scope: "all" }, project: null });

function encodeRequest(request: TrackedWorkPageRequest): string {
  const encoded = encodeTrackedWorkPageRequest(request);
  if (!encoded.ok) throw new TypeError(`Invalid tracked work request: ${encoded.detail}`);
  return encoded.value;
}

function frameFits(text: string, limit = MAX_TRACKED_WORK_REPLY_BYTES): boolean {
  return text.length <= limit && encoder.encode(text).byteLength <= limit;
}

const directorsOf = (requestJson: string) => JSON.stringify((JSON.parse(requestJson) as TrackedWorkPageRequest).directors);

function errorFailure(error: ErrorMessage | undefined): TrackedWorkFailure {
  switch (error?.code) {
    case "unknown-message-type":
    case "not-implemented": return "unsupported";
    case "not-configured": return error.configKey === LINEAR_CONFIG_KEY ? "no-linear" : "unconfigured";
    case "unauthorized": return "denied";
    case "reply-over-cap": return "oversized";
    case "validation-failed": return "invalid";
    default: return "transient";
  }
}

function decodePageReply(frame: unknown) {
  const envelope = trackedWorkPageSnapshotSchema.safeParse(frame);
  return envelope.success ? decodeTrackedWorkPageTolerant(envelope.data.page) : null;
}

function decodeSummaryReply(frame: unknown) {
  const envelope = trackedWorkSummarySnapshotSchema.safeParse(frame);
  return envelope.success ? decodeTrackedWorkSummaryTolerant(envelope.data.summary) : null;
}

/** The items the host says it deleted, or null when the reply is not a removal. */
function deletedItems(frame: unknown): readonly string[] | null {
  const reply = trackedWorkRemovedSchema.safeParse(frame);
  return reply.success ? reply.data.itemIds : null;
}

function orchestratorSaveOutcome(frame: unknown): OrchestratorSave {
  const parsed = trackedWorkOrchestratorSavedSchema.safeParse(frame);
  if (!parsed.success) return "refused";
  return parsed.data.roleMissing === true ? "saved-role-missing" : "saved";
}

function workflowSaveOutcome(frame: unknown): WorkflowSave {
  if (trackedWorkWorkflowSavedSchema.safeParse(frame).success) return { kind: "saved" };
  const error = errorSchema.safeParse(frame);
  return error.success ? { kind: "refused", reason: error.data.message, fieldPath: error.data.fieldPath ?? null } : { kind: "refused", reason: null, fieldPath: null };
}

export function createTrackedWorkReader(send: (text: string) => boolean, now = () => performance.now()) {
  let active = false;
  let connection: "connecting" | "connected" | "offline" = "connecting";
  let hostNodeId: string | undefined;
  let reading: TrackedWorkReading = loading;
  /** The canonical JSON of the selection the page should show. */
  let current = DEFAULT_REQUEST;
  /** The newest page that answered, for any selection. A page that is dropped takes the opened projects with it. */
  let latest: TrackedWorkShown | null = null;
  /** The projects read in this visit by item ID, no more than the rail lists. */
  const opened = new Map<string, OpenedProject>();
  /** Whether the connected sidecar acknowledged the slices capability; each connection decides it again. */
  let slices = false;
  let pending: { requestId: string; request: string; summary: boolean; startedAt: number; timer: ReturnType<typeof setTimeout> } | undefined;
  const sliceReads = new Map<string, { request: string; startedAt: number; timer: ReturnType<typeof setTimeout>; resolve: (reply: SliceReply) => void }>();
  const boardReads = new Map<string, { startedAt: number; timer: ReturnType<typeof setTimeout>; resolve: (list: BoardList | null) => void }>();
  let registering: {
    requestId: string;
    /** An initiative has no page of its own to select; its projects appear in the rail as they are read. */
    initiative: boolean;
    timer: ReturnType<typeof setTimeout>;
    outcome: Promise<TrackedWorkRegisterOutcome>;
    resolve: (outcome: TrackedWorkRegisterOutcome) => void;
  } | undefined;
  const removals = new Map<string, { itemId: string; timer: ReturnType<typeof setTimeout>; resolve: (deleted: readonly string[] | null) => void }>();
  const orchestratorSaves = new Map<string, { timer: ReturnType<typeof setTimeout>; resolve: (outcome: OrchestratorSave) => void }>();
  const workflowSaves = new Map<string, { timer: ReturnType<typeof setTimeout>; resolve: (outcome: WorkflowSave) => void }>();
  const listeners = new Set<() => void>();

  function publish(next: TrackedWorkReading): void {
    if (reading === next) return;
    reading = next;
    for (const listener of listeners) listener();
  }

  const lastPage = (): TrackedWorkShown | null =>
    reading.kind === "ready" ? reading.page : reading.kind === "loading" ? null : reading.last;

  function forgetPages(): void {
    latest = null;
    opened.clear();
  }

  /** After a failed or lost read the free lanes are no longer current, so no later selection shows them. */
  function ageLatest(): void {
    if (latest !== null) latest = { ...latest, freeLanes: { kind: "unknown" } };
  }

  function keepListed(rail: TrackedWorkShown["rail"]): void {
    const listed = new Set(rail.map((entry) => entry.itemId));
    for (const itemId of opened.keys()) if (!listed.has(itemId)) opened.delete(itemId);
  }

  function keepPage(page: TrackedWorkShown): void {
    const { readAt, selection, rail } = page;
    const itemId = selection.kind === "project" ? selection.detail.itemId : selection.kind === "too-large" ? selection.itemId : null;
    latest = page;
    if (itemId !== null) opened.set(itemId, { readAt, selection });
    keepListed(rail);
  }

  /** Puts the selection on screen before its read answers: its last content under the newest rail, or the last page for its rail alone. */
  function showSelection(): void {
    if (latest === null) {
      // The failure on screen belongs to the selection before this one.
      if (reading.kind === "failed") publish(unread());
      return;
    }
    const request = JSON.parse(current) as TrackedWorkPageRequest;
    // The host answers a request without a project with the rail's first row.
    const known = opened.get(request.project ?? latest.rail[0]?.itemId ?? "");
    const page = known === undefined ? latest : { ...latest, ...known, request } as TrackedWorkShown;
    publish(connection === "connected" ? { kind: "ready", page, selecting: true } : { kind: "disconnected", last: page });
  }

  function moveTo(next: string): void {
    const changed = next !== current;
    current = next;
    if (changed) endAllSlices();
    if (changed || reading.kind === "failed") showSelection();
    sendCurrent();
  }

  function clearPending(): void {
    if (pending === undefined) return;
    clearTimeout(pending.timer);
    pending = undefined;
  }

  /** No page: loading until the first connection, Disconnected once a connection has dropped. */
  const unread = (): TrackedWorkReading => connection === "offline" ? { kind: "disconnected", last: null } : loading;

  function fail(failure: TrackedWorkFailure): void {
    const keep = failure === "transient" ? lastPage() : null;
    if (failure === "transient") ageLatest();
    else forgetPages();
    publish({ kind: "failed", failure, last: keep });
  }

  function timeOut(requestId: string): void {
    if (pending?.requestId !== requestId) return;
    const remaining = TRACKED_WORK_REQUEST_DEADLINE_MS - (now() - pending.startedAt);
    if (remaining > 0) {
      pending.timer = setTimeout(() => timeOut(requestId), Math.ceil(remaining));
      return;
    }
    clearPending();
    fail("transient");
  }

  function sendCurrent(): void {
    if (!active || connection !== "connected") return;
    clearPending();
    const requestId = createClientRequestId(requestPrefix);
    const message: TrackedWorkPageGetMessage | TrackedWorkSummaryGetMessage = slices
      ? { type: "tracked-work.summary.get", requestId, version: "1", request: current }
      : { type: "tracked-work.page.get", requestId, version: "1", request: current };
    const timer = setTimeout(() => timeOut(requestId), TRACKED_WORK_REQUEST_DEADLINE_MS);
    pending = { requestId, request: current, summary: slices, startedAt: now(), timer };
    try {
      if (send(JSON.stringify(message))) return;
    } catch {
      // A send racing a socket close settles as a failed read.
    }
    clearPending();
    fail("transient");
  }

  function settle(frame: { type: unknown }, text: string, isError: boolean): void {
    if (pending === undefined) return;
    const { request, startedAt, summary } = pending;
    clearPending();
    if (!active) return;
    // A late reply, error or not, is a missed deadline: it never refuses, halts or clears the page.
    if (now() - startedAt >= TRACKED_WORK_REQUEST_DEADLINE_MS) return fail("transient");
    if (!frameFits(text, summary ? TRACKED_WORK_SUMMARY_FRAME_MAX_BYTES : undefined)) return fail("oversized");
    if (isError) {
      const error = errorSchema.safeParse(frame);
      return fail(errorFailure(error.success ? error.data : undefined));
    }
    const decoded = summary ? decodeSummaryReply(frame) : decodePageReply(frame);
    if (decoded === null) return fail("invalid");
    if (!decoded.ok) return fail(decoded.failure === "too-large" ? "oversized" : "invalid");
    // A page for another selection is never shown, whatever its request ID.
    if (JSON.stringify(decoded.value.request) !== request) return fail("invalid");
    keepPage(decoded.value);
    publish({ kind: "ready", page: decoded.value, selecting: false });
  }

  function settleRegister(outcome: TrackedWorkRegisterOutcome): void {
    if (registering === undefined) return;
    clearTimeout(registering.timer);
    const { resolve } = registering;
    registering = undefined;
    resolve(outcome);
  }

  function endSlice(requestId: string, reply: SliceReply): void {
    const read = sliceReads.get(requestId);
    if (read === undefined) return;
    clearTimeout(read.timer);
    sliceReads.delete(requestId);
    read.resolve(reply);
  }

  function endAllSlices(): void {
    for (const requestId of [...sliceReads.keys()]) endSlice(requestId, failedSlice);
  }

  /** A slice counts only when it echoes the request it answers and arrives before the deadline. */
  function sliceReply(requestId: string, frame: unknown, text: string, isError: boolean): void {
    const read = sliceReads.get(requestId);
    if (read === undefined) return;
    const late = now() - read.startedAt >= TRACKED_WORK_REQUEST_DEADLINE_MS;
    const envelope = isError || late || !frameFits(text, TRACKED_WORK_SLICE_FRAME_MAX_BYTES) ? null : trackedWorkSliceSnapshotSchema.safeParse(frame);
    const decoded = envelope?.success ? decodeTrackedWorkSliceTolerant(envelope.data.slice) : null;
    endSlice(requestId, decoded?.ok && JSON.stringify(decoded.value.request) === read.request ? decoded.value.result : failedSlice);
  }

  function endBoard(requestId: string, list: BoardList | null): void {
    const read = boardReads.get(requestId);
    if (read === undefined) return;
    clearTimeout(read.timer);
    boardReads.delete(requestId);
    read.resolve(list);
  }

  function endAllBoards(): void {
    for (const requestId of [...boardReads.keys()]) endBoard(requestId, null);
  }

  /** The list comes in the slice's frame and under its cap, and counts only before the deadline. */
  function boardReply(requestId: string, frame: unknown, text: string): void {
    const read = boardReads.get(requestId);
    if (read === undefined) return;
    const late = now() - read.startedAt >= TRACKED_WORK_REQUEST_DEADLINE_MS;
    const envelope = late || !frameFits(text, TRACKED_WORK_SLICE_FRAME_MAX_BYTES) ? null : trackedWorkSliceSnapshotSchema.safeParse(frame);
    const decoded = envelope?.success ? decodeBoardListTolerant(envelope.data.slice) : null;
    endBoard(requestId, decoded?.ok ? decoded.value : null);
  }

  function registerReply(frame: unknown): void {
    const registered = trackedWorkRegisteredSchema.safeParse(frame);
    if (!registered.success) {
      const error = errorSchema.safeParse(frame);
      return settleRegister(error.success ? { kind: "refused", code: error.data.code, fieldPath: error.data.fieldPath ?? null } : { kind: "unknown" });
    }
    const { itemId, created } = registered.data;
    const initiative = registering?.initiative === true;
    settleRegister({ kind: "registered", itemId, created, ...(initiative ? { initiative: true as const } : {}) });
    if (initiative) return sendCurrent();
    const next = encodeTrackedWorkPageRequest({ directors: (JSON.parse(current) as TrackedWorkPageRequest).directors, project: itemId });
    if (next.ok) moveTo(next.value);
  }

  /** False when the message was not sent, including a send racing a socket close. */
  function trySend(message: TrackedWorkRemoveMessage | TrackedWorkOrchestratorSetMessage | TrackedWorkWorkflowSetMessage | TrackedWorkSliceGetMessage): boolean {
    try {
      return connection === "connected" && send(JSON.stringify(message));
    } catch {
      return false;
    }
  }

  /** `deleted` is null when nothing was removed, and otherwise the items the host deleted. */
  function settleRemove(requestId: string, deleted: readonly string[] | null): void {
    const removal = removals.get(requestId);
    if (removal === undefined) return;
    clearTimeout(removal.timer);
    removals.delete(requestId);
    removal.resolve(deleted);
    if (deleted === null) return;
    dropFromCache(removal.itemId, deleted);
    if (lastPage()?.selection.kind === "none") showSelection();
    sendCurrent();
  }

  function settleOrchestrator(requestId: string, outcome: OrchestratorSave): void {
    const save = orchestratorSaves.get(requestId);
    if (save === undefined) return;
    clearTimeout(save.timer);
    orchestratorSaves.delete(requestId);
    save.resolve(outcome);
    if (outcome !== "refused") sendCurrent();
  }

  function settleWorkflow(requestId: string, outcome: WorkflowSave): void {
    const save = workflowSaves.get(requestId);
    if (save === undefined) return;
    clearTimeout(save.timer);
    workflowSaves.delete(requestId);
    save.resolve(outcome);
    if (outcome.kind !== "refused") sendCurrent();
  }

  /** What the host deleted is dropped from the kept pages immediately, so neither a disconnect before the fresh page nor a click can show it. A project that outlived its removed initiative loses its group. */
  function dropFromCache(removedId: string, deleted: readonly string[]): void {
    // The asked ID too: one that was already gone is in no list of deleted items.
    const gone = new Set([removedId, ...deleted]);
    const without = (page: TrackedWorkShown): TrackedWorkShown => {
      const shown = page.selection.kind === "project" ? page.selection.detail.itemId : page.selection.kind === "too-large" ? page.selection.itemId : null;
      const rail = page.rail.filter((entry) => !gone.has(entry.itemId))
        .map((entry) => (entry.initiative?.id === removedId ? { ...entry, initiative: undefined } : entry));
      const sources = rail.length === 0 ? { linear: EMPTY_SOURCE, github: EMPTY_SOURCE } : page.sources;
      return { ...page, rail, sources, initiatives: page.initiatives?.filter(({ id }) => id !== removedId), selection: shown !== null && gone.has(shown) ? { kind: "none" } : page.selection } as TrackedWorkShown;
    };
    if (latest !== null) {
      latest = without(latest);
      keepListed(latest.rail);
    }
    if (reading.kind === "ready") publish({ ...reading, page: without(reading.page) });
    else if ((reading.kind === "failed" || reading.kind === "disconnected") && reading.last !== null) publish({ ...reading, last: without(reading.last) });
  }

  /** Takes only tracked work replies and errors whose request ID has this reader's prefix; any other frame passes on. */
  function receive(frame: unknown, text: string): boolean {
    if (typeof frame !== "object" || frame === null || !("type" in frame)) return false;
    const requestId = "requestId" in frame ? frame.requestId : undefined;
    if ((frame.type === "tracked-work.registered" || frame.type === "error") && typeof requestId === "string" && requestId.startsWith(`web-${registerPrefix}-`)) {
      if (requestId === registering?.requestId) registerReply(frame);
      return true;
    }
    if ((frame.type === "tracked-work.removed" || frame.type === "error") && typeof requestId === "string" && requestId.startsWith(`web-${removePrefix}-`)) {
      settleRemove(requestId, deletedItems(frame));
      return true;
    }
    if ((frame.type === "tracked-work.orchestrator.saved" || frame.type === "error") && typeof requestId === "string" && requestId.startsWith(`web-${orchestratorPrefix}-`)) {
      settleOrchestrator(requestId, orchestratorSaveOutcome(frame));
      return true;
    }
    if ((frame.type === "tracked-work.workflow.saved" || frame.type === "error") && typeof requestId === "string" && requestId.startsWith(`web-${workflowPrefix}-`)) {
      settleWorkflow(requestId, workflowSaveOutcome(frame));
      return true;
    }
    if ((frame.type === "tracked-work.slice.snapshot" || frame.type === "error") && typeof requestId === "string" && requestId.startsWith(`web-${slicePrefix}-`)) {
      sliceReply(requestId, frame, text, frame.type === "error");
      return true;
    }
    if ((frame.type === "tracked-work.slice.snapshot" || frame.type === "error") && typeof requestId === "string" && requestId.startsWith(`web-${boardPrefix}-`)) {
      boardReply(requestId, frame, text);
      return true;
    }
    const isError = frame.type === "error" && typeof requestId === "string" && requestId.startsWith(`web-${requestPrefix}-`);
    if (frame.type !== "tracked-work.page.snapshot" && frame.type !== "tracked-work.summary.snapshot" && !isError) return false;
    if (requestId === pending?.requestId) settle(frame, text, isError);
    return true;
  }

  const reader: TrackedWorkReader = {
    read: () => reading,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate: () => {
      active = true;
      publish(unread());
      sendCurrent();
      return () => {
        active = false;
        clearPending();
        endAllSlices();
        endAllBoards();
        // A reply after the page is left must not select or navigate, so the submit ends here, its result unknown.
        settleRegister({ kind: "unknown" });
        forgetPages();
        publish(loading);
      };
    },
    refresh: () => {
      if (reading.kind === "failed" && (reading.failure === "unsupported" || reading.failure === "denied")) return;
      if (pending !== undefined && now() - pending.startedAt < TRACKED_WORK_REQUEST_DEADLINE_MS) return;
      sendCurrent();
    },
    select: (request) => {
      const next = encodeRequest(request);
      if (next === current && !(reading.kind === "failed" && latest !== null)) return;
      // A different director scope is a different page; its last page must not stay on screen.
      if (directorsOf(next) !== directorsOf(current) && active) {
        forgetPages();
        publish(unread());
      }
      moveTo(next);
    },
    readSlice: (request) => {
      const encoded = encodeTrackedWorkSliceRequest(request);
      // The kept page names old revisions until the selection's read answers.
      const outdated = reading.kind === "ready" ? reading.selecting : reading.kind !== "loading";
      if (!active || connection !== "connected" || !slices || outdated || !encoded.ok) return Promise.resolve(failedSlice);
      const requestId = createClientRequestId(slicePrefix);
      const message: TrackedWorkSliceGetMessage = { type: "tracked-work.slice.get", requestId, version: "1", request: encoded.value };
      return new Promise<SliceReply>((resolve) => {
        const timer = setTimeout(() => endSlice(requestId, failedSlice), TRACKED_WORK_REQUEST_DEADLINE_MS);
        sliceReads.set(requestId, { request: encoded.value, startedAt: now(), timer, resolve });
        try {
          if (send(JSON.stringify(message))) return;
        } catch {
          // A send racing a socket close settles as a failed slice.
        }
        endSlice(requestId, failedSlice);
      });
    },
    readBoard: (project) => {
      const encoded = encodeTrackedWorkSliceRequest({ list: "board", ...(project === undefined ? {} : { project }) });
      if (!active || !encoded.ok) return Promise.resolve(null);
      const requestId = createClientRequestId(boardPrefix);
      const message: TrackedWorkSliceGetMessage = { type: "tracked-work.slice.get", requestId, version: "1", request: encoded.value };
      return new Promise<BoardList | null>((resolve) => {
        const timer = setTimeout(() => endBoard(requestId, null), TRACKED_WORK_REQUEST_DEADLINE_MS);
        boardReads.set(requestId, { startedAt: now(), timer, resolve });
        if (!trySend(message)) endBoard(requestId, null);
      });
    },
    register: (project) => {
      if (registering !== undefined) return registering.outcome;
      const pasted = parseLinearTarget(project);
      if (pasted === null) return Promise.resolve({ kind: "invalid-input" });
      if (connection !== "connected") return Promise.resolve({ kind: "failed" });
      const requestId = createClientRequestId(registerPrefix);
      const message: TrackedWorkRegisterMessage = {
        type: "tracked-work.register",
        requestId,
        version: "1",
        registration: JSON.stringify(pasted.kind === "initiative"
          ? { initiativeRef: { externalId: pasted.slug }, tier: "now", workspace: pasted.workspace }
          : projectRegistrationInput(pasted)),
      };
      let resolve: (outcome: TrackedWorkRegisterOutcome) => void = () => undefined;
      const outcome = new Promise<TrackedWorkRegisterOutcome>((settle) => { resolve = settle; });
      const timer = setTimeout(() => settleRegister({ kind: "unknown" }), TRACKED_WORK_REQUEST_DEADLINE_MS);
      registering = { requestId, initiative: pasted.kind === "initiative", timer, outcome, resolve };
      let sent = false;
      try {
        sent = send(JSON.stringify(message));
      } catch {
        // A send racing a socket close fails the save.
      }
      if (!sent) settleRegister({ kind: "failed" });
      return outcome;
    },
    remove: (itemId) => {
      const requestId = createClientRequestId(removePrefix);
      const message: TrackedWorkRemoveMessage = { type: "tracked-work.remove", requestId, version: "1", itemId };
      return new Promise<readonly string[] | null>((resolve) => {
        removals.set(requestId, { itemId, timer: setTimeout(() => settleRemove(requestId, null), TRACKED_WORK_REQUEST_DEADLINE_MS), resolve });
        if (!trySend(message)) settleRemove(requestId, null);
      });
    },
    setOrchestrator: (itemId, name) => {
      const requestId = createClientRequestId(orchestratorPrefix);
      const message: TrackedWorkOrchestratorSetMessage = { type: "tracked-work.orchestrator.set", requestId, version: "1", itemId, name };
      return new Promise<OrchestratorSave>((resolve) => {
        orchestratorSaves.set(requestId, { timer: setTimeout(() => settleOrchestrator(requestId, "unknown"), TRACKED_WORK_REQUEST_DEADLINE_MS), resolve });
        if (!trySend(message)) settleOrchestrator(requestId, "refused");
      });
    },
    setWorkflow: (itemId, value) => {
      const requestId = createClientRequestId(workflowPrefix);
      const message: TrackedWorkWorkflowSetMessage = { type: "tracked-work.workflow.set", requestId, version: "1", itemId, value: value === null ? null : JSON.stringify(value) };
      return new Promise<WorkflowSave>((resolve) => {
        workflowSaves.set(requestId, { timer: setTimeout(() => settleWorkflow(requestId, { kind: "unknown" }), TRACKED_WORK_REQUEST_DEADLINE_MS), resolve });
        if (!trySend(message)) settleWorkflow(requestId, { kind: "refused", reason: null, fieldPath: null });
      });
    },
  };

  return {
    reader,
    receive,
    /** Another host's page is never shown, so a changed node ID clears it before the first read. */
    connect: (nodeId?: string, slicesAcknowledged = false) => {
      connection = "connected";
      slices = slicesAcknowledged;
      if (nodeId !== hostNodeId) {
        forgetPages();
        publish(loading);
      }
      hostNodeId = nodeId;
      if (!active) return;
      if (lastPage() === null) publish(loading);
      sendCurrent();
    },
    disconnect: () => {
      connection = "offline";
      slices = false;
      ageLatest();
      clearPending();
      endAllSlices();
      endAllBoards();
      settleRegister({ kind: "unknown" });
      for (const requestId of [...removals.keys()]) settleRemove(requestId, null);
      for (const requestId of [...orchestratorSaves.keys()]) settleOrchestrator(requestId, "unknown");
      for (const requestId of [...workflowSaves.keys()]) settleWorkflow(requestId, { kind: "unknown" });
      if (active) publish({ kind: "disconnected", last: lastPage() });
    },
  };
}
