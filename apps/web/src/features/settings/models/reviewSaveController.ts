import {
  REVIEW_MODEL_SETTINGS_PATH, REVIEW_MODEL_SETTINGS_UNSET, defaultReviewModelSettings, reviewModelSettingsAnswerSchema,
  reviewModelSettingsSchema, type ReviewModelSettings, type ReviewModelSettingsAnswer, type ReviewModelSettingsWrite,
} from "@cairn/contract";
import { NOT_SAVED, SAVE_UNCONFIRMED } from "../saveOutcome.ts";
import { reviewIssueText, REVIEW_LISTS, type ReviewNotOffered } from "./reviewModel.ts";

type ReviewTransport = (change?: ReviewModelSettingsWrite) => Promise<ReviewModelSettingsAnswer>;
const defaults = defaultReviewModelSettings();
const readError = "Could not load review models";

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
  let generation = 0;
  const listeners = new Set<() => void>();
  function update(patch: Partial<ReviewState>): void {
    state = { ...state, ...patch, canUndo: previous !== undefined };
    state = { ...state, canRetry: !state.saving && state.issues.length === 0 && dirty() };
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
    if (fresh.revision !== state.revision) previous = fresh.previous;
    update({ ...fresh, phase: "ready", ...(dirty() ? {} : { displayed: fresh.saved ?? defaults, issues: [],
      notice: fresh.saved === null ? "Not saved yet" : undefined }) });
  }
  async function write(change: ReviewModelSettingsWrite, target: ReviewModelSettings | null): Promise<void> {
    generation += 1;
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
    update({ ...fresh, saving: false,
      ...(refused && (!conflict || "undo" in change || change.document === null) ? { displayed: (fresh === undefined ? state.saved : fresh.saved) ?? defaults } : {}),
      notice: conflict ? "Review models changed elsewhere" : !refused ? SAVE_UNCONFIRMED
        : answer.field === "model" ? "Model not offered" : NOT_SAVED });
  }
  function edit(next: ReviewModelSettings): void {
    if (state.phase !== "ready" || state.saving) return;
    const parsed = reviewModelSettingsSchema.safeParse(next);
    if (parsed.success) void write({ revision: state.revision, document: parsed.data }, parsed.data);
    else update({ displayed: next, issues: [...new Set(parsed.error.issues.map(reviewIssueText))], notice: undefined });
  }
  return { getSnapshot: (): ReviewState => state, load, edit,
    undo: () => state.phase === "ready" && !state.saving && previous !== undefined ? write({ revision: state.revision, undo: true }, previous) : undefined,
    reset: () => state.phase === "ready" && !state.saving && state.saved !== null ? write({ revision: state.revision, document: null }, null) : undefined,
    retry: () => state.displayed !== null && state.issues.length === 0 && dirty() && !state.saving
      ? write({ revision: state.revision, document: state.displayed }, state.displayed) : undefined,
    subscribe: (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}
