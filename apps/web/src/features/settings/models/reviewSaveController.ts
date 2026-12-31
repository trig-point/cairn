import {
  REVIEW_MODEL_SETTINGS_PATH, REVIEW_MODEL_SETTINGS_UNSET, defaultReviewModelSettings, reviewModelSettingsAnswerSchema,
  reviewModelSettingsSchema, type ReviewModelSettings, type ReviewModelSettingsAnswer, type ReviewModelSettingsWrite,
} from "@cairn/contract";
import { RELOAD_BEFORE_SAVING, SAVE_UNCONFIRMED } from "../saveOutcome.ts";
import { firstIssueMessage, hasFloorIssue, type ReviewNotOffered } from "./reviewModel.ts";

export type ReviewSaveResult =
  | Readonly<{ kind: "saved"; answer: ReviewModelSettingsAnswer }>
  | Readonly<{ kind: "refused"; error: string; code: string }>
  | Readonly<{ kind: "unconfirmed" }>;
export interface ReviewTransport { read(): Promise<ReviewModelSettingsAnswer>; write(change: ReviewModelSettingsWrite): Promise<ReviewSaveResult> }
export interface ReviewState {
  readonly phase: "loading" | "ready" | "unreadable";
  readonly saved: ReviewModelSettings | null; readonly displayed: ReviewModelSettings | null;
  readonly revision: string; readonly notOffered: readonly ReviewNotOffered[];
  readonly saving: boolean; readonly notice: string | undefined; readonly canUndo: boolean;
}
type ReadyPayload = Readonly<{ kind: "ready"; saved: ReviewModelSettings | null; revision: string; notOffered: readonly ReviewNotOffered[] }>;

const logRequestError = (error: unknown): void => { console.warn("Review model settings request failed", error); };
async function readJsonBody(response: Response): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await response.json() as unknown }; } catch (error) { return { ok: false, error }; }
}
const parseAnswer = (value: unknown): ReviewModelSettingsAnswer | undefined => {
  const parsed = reviewModelSettingsAnswerSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
};

export function createHttpReviewTransport(
  accessToken?: string, onError: (error: unknown) => void = logRequestError, fetchImpl: typeof fetch = fetch,
  timeoutMs = 20_000,
): ReviewTransport {
  const authHeaders = accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` };
  const baseInit = { cache: "no-store" as const, mode: "same-origin" as const, redirect: "error" as const };
  async function request(method: string, change?: ReviewModelSettingsWrite): Promise<Response> {
    return fetchImpl(REVIEW_MODEL_SETTINGS_PATH, {
      ...baseInit, method, signal: AbortSignal.timeout(timeoutMs),
      ...(authHeaders === undefined ? {} : { headers: authHeaders }),
      ...(change === undefined ? {} : { headers: { ...authHeaders, "content-type": "application/json" }, body: JSON.stringify(change) }),
    });
  }
  return {
    async read(): Promise<ReviewModelSettingsAnswer> {
      try {
        const response = await request("GET");
        const body = await readJsonBody(response);
        if (!body.ok) { onError(body.error); return { status: "unreadable", error: "Could not load review model settings" }; }
        const answer = parseAnswer(body.value);
        if (answer !== undefined && answer.status !== "refused") return answer;
        return { status: "unreadable", error: answer?.status === "refused" ? answer.error : "Could not load review model settings" };
      } catch (error) { onError(error); return { status: "unreadable", error: "Could not load review model settings" }; }
    },
    async write(change: ReviewModelSettingsWrite): Promise<ReviewSaveResult> {
      try {
        const response = await request("document" in change && change.document === null ? "DELETE" : "PUT", change);
        const body = await readJsonBody(response);
        if (!body.ok) { onError(body.error); return { kind: "unconfirmed" }; }
        const answer = parseAnswer(body.value);
        if (answer?.status === "refused") return answer.code === "unconfirmed"
          ? { kind: "unconfirmed" } : { kind: "refused", error: answer.error, code: answer.code };
        return answer !== undefined && response.ok ? { kind: "saved", answer } : { kind: "unconfirmed" };
      } catch (error) { onError(error); return { kind: "unconfirmed" }; }
    },
  };
}

function unwrapAnswer(answer: ReviewModelSettingsAnswer): ReadyPayload | Readonly<{ kind: "unreadable"; error: string }> {
  if (answer.status === "fresh") return { kind: "ready", saved: answer.document, revision: answer.revision, notOffered: answer.notOffered };
  if (answer.status === "not-set") return { kind: "ready", saved: null, revision: answer.revision, notOffered: [] };
  if (answer.status === "saved-copy") return answer.copy.status === "fresh"
    ? { kind: "ready", saved: answer.copy.document, revision: answer.copy.revision, notOffered: [] }
    : { kind: "ready", saved: null, revision: answer.copy.revision, notOffered: [] };
  return { kind: "unreadable", error: answer.error };
}
const sameDocument = (left: ReviewModelSettings | null, right: ReviewModelSettings | null): boolean =>
  JSON.stringify(left === null ? null : reviewModelSettingsSchema.parse(left)) === JSON.stringify(right === null ? null : reviewModelSettingsSchema.parse(right));

export function createReviewController(transport: ReviewTransport) {
  let state: ReviewState = { phase: "loading", saved: null, displayed: null, revision: REVIEW_MODEL_SETTINGS_UNSET,
    notOffered: [], saving: false, notice: undefined, canUndo: false };
  let undoTarget: ReviewModelSettings | null | undefined;
  let lastOwnRevision: string | undefined; let generation = 0;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<ReviewState>): void => {
    state = { ...state, ...patch, canUndo: (patch.phase ?? state.phase) === "ready" && undoTarget !== undefined };
    for (const listener of listeners) listener();
  };
  const applyReady = (ready: ReadyPayload, extra: Partial<ReviewState> = {}): void => update({
    phase: "ready", saved: ready.saved, displayed: ready.saved ?? defaultReviewModelSettings(),
    revision: ready.revision, notOffered: ready.notOffered, saving: false, ...extra });
  const enterUnreadable = (error: string): void =>
    update({ phase: "unreadable", saved: null, displayed: null, saving: false, notice: error });
  async function load(): Promise<void> {
    if (state.saving) return;
    const seen = ++generation;
    if (state.phase !== "ready") update({ phase: "loading", notice: undefined });
    const parsed = unwrapAnswer(await transport.read());
    if (seen !== generation || state.saving) return;
    if (parsed.kind === "unreadable") return enterUnreadable(parsed.error);
    if (lastOwnRevision !== undefined && parsed.revision !== lastOwnRevision) undoTarget = undefined;
    applyReady(parsed, { notice: parsed.saved === null ? "Not saved yet" : undefined });
  }
  const finishSaved = (ready: ReadyPayload, beforeSave: ReviewModelSettings | null, isUndo: boolean): void => {
    lastOwnRevision = ready.revision;
    undoTarget = isUndo ? undefined : beforeSave;
    applyReady(ready, { notice: ready.saved === null ? "Not saved yet" : "Saved" });
  };
  async function handleUnconfirmed(target: ReviewModelSettings | null, beforeSave: ReviewModelSettings | null, isUndo: boolean): Promise<void> {
    const reread = unwrapAnswer(await transport.read());
    if (reread.kind === "unreadable") { undoTarget = undefined; return enterUnreadable(`${SAVE_UNCONFIRMED}. ${RELOAD_BEFORE_SAVING}`); }
    if (sameDocument(reread.saved, target)) return finishSaved(reread, beforeSave, isUndo);
    undoTarget = undefined; applyReady(reread, { notice: SAVE_UNCONFIRMED });
  }
  async function runWrite(change: ReviewModelSettingsWrite, target: ReviewModelSettings | null, isUndo: boolean): Promise<void> {
    generation += 1;
    const beforeSave = state.saved;
    update({ saving: true, notice: undefined });
    const result = await transport.write(change);
    if (result.kind === "saved") {
      const parsed = unwrapAnswer(result.answer);
      if (parsed.kind === "unreadable") { undoTarget = undefined; return enterUnreadable(parsed.error); }
      return finishSaved(parsed, beforeSave, isUndo);
    }
    if (result.kind === "refused") return update({ saving: false, notice: result.error });
    return await handleUnconfirmed(target, beforeSave, isUndo);
  }
  function save(nextDocument: ReviewModelSettings): Promise<void> {
    if (state.phase !== "ready" || state.saving) return Promise.resolve();
    update({ displayed: nextDocument, notice: undefined });
    return runWrite({ revision: state.revision, document: nextDocument }, nextDocument, false);
  }
  /** Holds floor-blocked edits on screen without sending them; reverts edits the shared schema rejects for other reasons. */
  function edit(nextDocument: ReviewModelSettings): boolean {
    if (state.phase !== "ready" || state.saving) return false;
    const parsed = reviewModelSettingsSchema.safeParse(nextDocument);
    if (!parsed.success) {
      if (hasFloorIssue(nextDocument)) { update({ displayed: nextDocument, notice: undefined }); return true; }
      update({ notice: firstIssueMessage(nextDocument) });
      return false;
    }
    void save(parsed.data);
    return true;
  }
  function undo(): Promise<void> {
    if (state.phase !== "ready" || state.saving || undoTarget === undefined) return Promise.resolve();
    update({ displayed: undoTarget ?? defaultReviewModelSettings(), notice: undefined });
    return runWrite({ revision: state.revision, undo: true }, undoTarget, true);
  }
  function reset(): Promise<void> {
    if (state.phase !== "ready" || state.saving || state.saved === null) return Promise.resolve();
    update({ displayed: defaultReviewModelSettings(), notice: undefined });
    return runWrite({ revision: state.revision, document: null }, null, false);
  }
  return { getSnapshot: (): ReviewState => state, load, edit, undo, reset,
    subscribe: (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; } };
}
