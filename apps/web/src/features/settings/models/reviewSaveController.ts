import {
  REVIEW_MODEL_SETTINGS_PATH, REVIEW_MODEL_SETTINGS_UNSET, defaultReviewModelSettings, reviewModelSettingsAnswerSchema,
  type ReviewModelSettings, type ReviewModelSettingsAnswer, type ReviewModelSettingsWrite,
} from "@cairn/contract";
import { NOT_SAVED, SAVE_UNCONFIRMED } from "../saveOutcome.ts";
import { parseReview, reviewIssues, reviewListLabel, REVIEW_LISTS, type ReviewNotOffered } from "./reviewModel.ts";

type ReviewTransport = (change?: ReviewModelSettingsWrite) => Promise<ReviewModelSettingsAnswer>;
const defaults = defaultReviewModelSettings();
const readError = "Could not load review models";
const changedElsewhere = "Review models changed elsewhere";
const undoStale = (change: ReviewModelSettingsWrite, revision: string | undefined): boolean =>
  "undo" in change && revision !== undefined && change.revision !== revision;

function unavailableModel(answer: ReviewModelSettingsAnswer): string | undefined {
  if (answer.status !== "refused" || answer.code !== "validation" || answer.field !== "model") return undefined;
  const model = /^\S+ (\S+) \([a-z]+\) is not offered$/u.exec(answer.error)?.[1];
  const list = reviewListLabel(answer.list);
  return model !== undefined && list !== undefined ? `${model} not offered for ${list}` : undefined;
}

export function createHttpReviewTransport(accessToken?: string): ReviewTransport {
  return async (change) => {
    try {
      const response = await fetch(REVIEW_MODEL_SETTINGS_PATH, {
        method: change === undefined ? "GET" : "document" in change && change.document === null ? "DELETE" : "PUT",
        cache: "no-store", mode: "same-origin", redirect: "error", signal: AbortSignal.timeout(20_000),
        headers: { ...(accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` }),
          ...(change === undefined ? {} : { "content-type": "application/json" }) },
        ...(change === undefined ? {} : { body: JSON.stringify(change) }),
      });
      const parsed = reviewModelSettingsAnswerSchema.safeParse(await response.json());
      if (parsed.success && (response.ok || parsed.data.status === "refused")) return parsed.data;
    } catch (error) {
      console.warn("Review model settings request failed", error);
    }
    return { status: "unreadable", error: readError };
  };
}

interface ReviewState {
  readonly phase: "loading" | "ready" | "unreadable";
  readonly saved: ReviewModelSettings | null; readonly displayed: ReviewModelSettings | null;
  readonly revision: string; readonly notOffered: readonly ReviewNotOffered[];
  readonly saving: boolean; readonly notice: string | undefined; readonly canUndo: boolean;
  readonly issues: readonly string[]; readonly canRetry: boolean;
}

function readSnapshot(answer: ReviewModelSettingsAnswer) {
  const snapshot = answer.status === "saved-copy" ? answer.copy : answer;
  if (snapshot.status !== "fresh" && snapshot.status !== "not-set") return undefined;
  return { saved: snapshot.status === "fresh" ? snapshot.document : null, revision: snapshot.revision,
    previous: snapshot.previous?.document, notOffered: "notOffered" in snapshot ? snapshot.notOffered : [] };
}

const documentKeys = [...REVIEW_LISTS.map(({ key }) => key), "conventions", "provider", "model", "effort", "on"];
const sameDocument = (left: ReviewModelSettings | null, right: ReviewModelSettings | null): boolean =>
  JSON.stringify(left, documentKeys) === JSON.stringify(right, documentKeys);

export function createReviewController(request: ReviewTransport) {
  let state: ReviewState = { phase: "loading", saved: null, displayed: null, revision: REVIEW_MODEL_SETTINGS_UNSET,
    notOffered: [], saving: false, notice: undefined, canUndo: false, canRetry: false, issues: [] };
  let previous: ReviewModelSettings | null | undefined;
  let pending: { change: ReviewModelSettingsWrite; target: ReviewModelSettings | null } | undefined;
  let generation = 0;
  const listeners = new Set<() => void>();
  function update(patch: Partial<ReviewState>): void {
    state = { ...state, ...patch, canUndo: previous !== undefined };
    state = { ...state, canRetry: !state.saving && pending !== undefined };
    for (const listener of listeners) listener();
  }
  const dirty = (): boolean => state.displayed !== null && !sameDocument(state.displayed, state.saved ?? defaults);
  async function load(): Promise<void> {
    if (state.saving) return;
    const seen = ++generation;
    if (state.phase !== "ready") update({ phase: "loading", notice: undefined });
    const fresh = readSnapshot(await request());
    if (seen !== generation) return;
    if (fresh === undefined) {
      update(state.phase === "ready" ? { notice: readError } : { phase: "unreadable", notice: readError });
      return;
    }
    applyLoaded(fresh);
  }
  function applyLoaded(fresh: NonNullable<ReturnType<typeof readSnapshot>>): void {
    const recovered = pending !== undefined && fresh.revision !== pending.change.revision && sameDocument(fresh.saved, pending.target);
    const revisionChanged = fresh.revision !== state.revision;
    if (revisionChanged) previous = recovered && pending && "undo" in pending.change ? undefined : fresh.previous;
    const changed = pending !== undefined && undoStale(pending.change, fresh.revision);
    if (recovered || changed) pending = undefined;
    const preserveDraft = !recovered && !changed && (dirty() || pending !== undefined);
    update({ ...fresh, phase: "ready", ...(preserveDraft ? { notice: revisionChanged ? changedElsewhere : state.notice } : {
      displayed: fresh.saved ?? defaults, issues: [], notice: recovered ? "Saved" : changed ? changedElsewhere
        : fresh.saved === null ? "Not saved yet" : undefined }) });
  }
  async function write(change: ReviewModelSettingsWrite, target: ReviewModelSettings | null): Promise<void> {
    generation += 1;
    pending = undefined;
    update({ displayed: target ?? defaults, saving: true, notice: undefined, issues: [] });
    const answer = await request(change);
    const refused = answer.status === "refused" && answer.code !== "unconfirmed";
    const conflict = answer.status === "refused" && answer.code === "revision-conflict";
    const confirmed = answer.status === "fresh" || answer.status === "not-set";
    const fresh = readSnapshot(conflict || (!refused && !confirmed) ? await request() : answer);
    if (!refused && fresh !== undefined && fresh.revision !== change.revision && sameDocument(fresh.saved, target)) {
      previous = "undo" in change ? undefined : fresh.previous;
      update({ ...fresh, displayed: fresh.saved ?? defaults, saving: false, notice: "Saved" });
      return;
    }
    if (fresh !== undefined && fresh.revision !== state.revision) previous = fresh.previous;
    const unavailable = unavailableModel(answer);
    const changed = undoStale(change, fresh?.revision);
    const ordinaryEdit = "document" in change && target !== null;
    const rollback = changed || (refused && !(ordinaryEdit && (conflict || unavailable !== undefined)));
    if (!rollback && (conflict || !refused)) pending = { change, target };
    update({ ...fresh, saving: false, displayed: rollback ? (fresh ?? state).saved ?? defaults : state.displayed,
      notice: conflict || changed ? changedElsewhere : unavailable ?? (refused ? NOT_SAVED : SAVE_UNCONFIRMED) });
  }
  function edit(next: ReviewModelSettings, parsed = parseReview(next)): void {
    if (state.phase !== "ready" || state.saving) return;
    pending = undefined;
    if (parsed.success) void write({ revision: state.revision, document: parsed.data }, parsed.data);
    else update({ displayed: next, issues: reviewIssues(parsed.error.issues), notice: undefined });
  }
  return { getSnapshot: (): ReviewState => state, load, edit, warn: (notice: string) => update({ notice }),
    undo: () => state.phase === "ready" && !state.saving && previous !== undefined ? write({ revision: state.revision, undo: true }, previous) : undefined,
    reset: () => state.phase === "ready" && !state.saving && state.saved !== null ? write({ revision: state.revision, document: null }, null) : undefined,
    retry: () => pending !== undefined && !state.saving
      ? write("undo" in pending.change ? pending.change : { ...pending.change, revision: state.revision }, pending.target) : undefined,
    subscribe: (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}
