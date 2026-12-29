import {
  DEFAULT_LANE_MODEL_SETTINGS, LANE_MODEL_SETTINGS_PATH, LANE_MODEL_SETTINGS_UNSET, laneModelSettingsAnswerSchema,
  laneModelSettingsSchema, type LaneModelSettings, type LaneModelSettingsAnswer, type LaneModelSettingsWrite,
} from "@cairn/contract";
import { RELOAD_BEFORE_SAVING, SAVE_UNCONFIRMED, saveOutcome } from "../saveOutcome.ts";
import type { NotOfferedEntry } from "./model.ts";

const REQUEST_TIMEOUT_MILLISECONDS = 20_000;
const MODEL_SAVE_ERRORS = { refused: "Could not save model settings", unconfirmed: "Model settings change unconfirmed" };
const KNOWN_ERRORS = new Set(["Operator sign-in required", "Model settings change refused", "Model settings unavailable", "Method not allowed"]);

export type LaneModelSettingsSaveResult =
  | Readonly<{ kind: "saved"; answer: LaneModelSettingsAnswer }> | Readonly<{ kind: "conflict" }>
  | Readonly<{ kind: "unconfirmed" }> | Readonly<{ kind: "failed"; error: string }>;
export interface LaneModelSettingsTransport {
  read(): Promise<LaneModelSettingsAnswer>;
  write(change: LaneModelSettingsWrite): Promise<LaneModelSettingsSaveResult>;
}
export interface LaneModelSettingsConflict {
  readonly mine: LaneModelSettings | null; readonly theirs: LaneModelSettings | null;
  readonly theirsSavedBy: string | undefined; readonly revision: string;
}
export interface LaneModelSettingsState {
  readonly phase: "loading" | "ready" | "unreadable";
  readonly saved: LaneModelSettings | null; readonly displayed: LaneModelSettings | null;
  readonly revision: string; readonly notOffered: readonly NotOfferedEntry[];
  readonly saving: boolean; readonly notice: string | undefined; readonly error: string | undefined;
  readonly canUndo: boolean; readonly conflict: LaneModelSettingsConflict | undefined;
}

async function readJsonBody(response: Response): Promise<{ ok: true; value: unknown } | { ok: false; error: unknown }> {
  try { return { ok: true, value: await response.json() as unknown }; } catch (error) { return { ok: false, error }; }
}
const errorField = (body: unknown): string | undefined =>
  typeof body === "object" && body !== null && "error" in body && typeof body.error === "string" ? body.error : undefined;
const knownRefusal = (text: string | undefined): string | undefined =>
  text !== undefined && (KNOWN_ERRORS.has(text) || text.startsWith("Invalid field: ")) ? text : undefined;
const logRequestError = (error: unknown): void => { console.warn("Model settings request failed", error); };

export function createHttpLaneModelSettingsTransport(
  accessToken?: string, onError: (error: unknown) => void = logRequestError, fetchImpl: typeof fetch = fetch,
  timeoutMs = REQUEST_TIMEOUT_MILLISECONDS,
): LaneModelSettingsTransport {
  const authHeaders = accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` };
  const baseInit = { cache: "no-store" as const, mode: "same-origin" as const, redirect: "error" as const };
  return {
    async read(): Promise<LaneModelSettingsAnswer> {
      try {
        const response = await fetchImpl(LANE_MODEL_SETTINGS_PATH, {
          ...baseInit, signal: AbortSignal.timeout(timeoutMs), ...(authHeaders === undefined ? {} : { headers: authHeaders }),
        });
        const body = await readJsonBody(response);
        if (!body.ok) onError(body.error);
        else {
          const parsed = laneModelSettingsAnswerSchema.safeParse(body.value);
          if (parsed.success) return parsed.data;
          const refusal = knownRefusal(errorField(body.value));
          if (refusal !== undefined) return { status: "unreadable", error: refusal };
        }
        return { status: "unreadable", error: "Could not load model settings" };
      } catch (error) { onError(error); return { status: "unreadable", error: "Could not load model settings" }; }
    },
    async write(change: LaneModelSettingsWrite): Promise<LaneModelSettingsSaveResult> {
      try {
        const response = await fetchImpl(LANE_MODEL_SETTINGS_PATH, {
          ...baseInit, method: change.document === null ? "DELETE" : "PUT", signal: AbortSignal.timeout(timeoutMs),
          headers: { ...authHeaders, "content-type": "application/json" }, body: JSON.stringify(change),
        });
        if (response.status === 409) return { kind: "conflict" };
        const body = await readJsonBody(response);
        if (!body.ok) onError(body.error);
        if (response.ok) {
          if (body.ok) {
            const parsed = laneModelSettingsAnswerSchema.safeParse(body.value);
            if (parsed.success) return { kind: "saved", answer: parsed.data };
          }
          // An ok status with an unreadable reply may have already replaced the file.
          return { kind: "unconfirmed" };
        }
        const message = body.ok ? errorField(body.value) : undefined;
        const outcome = message === undefined ? undefined : saveOutcome(message, MODEL_SAVE_ERRORS);
        if (outcome === SAVE_UNCONFIRMED) return { kind: "unconfirmed" };
        const refusal = outcome ?? knownRefusal(message);
        // Only a readable refusal proves the host kept the old file; proxy pages count as unconfirmed.
        return refusal === undefined ? { kind: "unconfirmed" } : { kind: "failed", error: refusal };
      } catch (error) { onError(error); return { kind: "unconfirmed" }; }
    },
  };
}

type ReadyPayload = Readonly<{ kind: "ready"; saved: LaneModelSettings | null; revision: string; notOffered: readonly NotOfferedEntry[]; savedBy: string | undefined }>;

function unwrapAnswer(answer: LaneModelSettingsAnswer): ReadyPayload | Readonly<{ kind: "unreadable"; error: string }> {
  if (answer.status === "fresh") return { kind: "ready", saved: answer.document, revision: answer.revision, notOffered: answer.notOffered, savedBy: answer.savedBy };
  if (answer.status === "not-set") return { kind: "ready", saved: null, revision: answer.revision, notOffered: [], savedBy: undefined };
  if (answer.status === "saved-copy") {
    return answer.copy.status === "fresh"
      ? { kind: "ready", saved: answer.copy.document, revision: answer.copy.revision, notOffered: [], savedBy: answer.copy.savedBy }
      : { kind: "ready", saved: null, revision: answer.copy.revision, notOffered: [], savedBy: undefined };
  }
  return { kind: "unreadable", error: answer.error };
}

function sameSavedDocument(actual: LaneModelSettings | null, expected: LaneModelSettings | null): boolean {
  if (actual === null || expected === null) return actual === expected;
  return JSON.stringify(laneModelSettingsSchema.parse(actual)) === JSON.stringify(laneModelSettingsSchema.parse(expected));
}

export function createLaneModelSettingsController(transport: LaneModelSettingsTransport) {
  let state: LaneModelSettingsState = {
    phase: "loading", saved: null, displayed: null, revision: LANE_MODEL_SETTINGS_UNSET,
    notOffered: [], saving: false, notice: undefined, error: undefined, canUndo: false, conflict: undefined,
  };
  let undoTarget: LaneModelSettings | null | undefined;
  let lastOwnRevision: string | undefined;
  let writeEpoch = 0;
  let loadEpoch = 0;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<LaneModelSettingsState>): void => {
    const nextPhase = patch.phase ?? state.phase;
    state = { ...state, ...patch, canUndo: nextPhase === "ready" && undoTarget !== undefined };
    for (const listener of listeners) listener();
  };
  const applyReady = (ready: ReadyPayload, extra: Partial<LaneModelSettingsState> = {}): void => update({
    phase: "ready", saved: ready.saved, displayed: ready.saved ?? DEFAULT_LANE_MODEL_SETTINGS,
    revision: ready.revision, notOffered: ready.notOffered, saving: false, error: undefined, conflict: undefined, ...extra,
  });
  const enterUnreadable = (error: string): void => {
    // Keep undoTarget across transient read failures; the next load checks the revision.
    update({ phase: "unreadable", saved: null, displayed: null, saving: false, error, notice: undefined, conflict: undefined });
  };
  async function load(): Promise<void> {
    if (state.saving || state.conflict !== undefined) return;
    const seenWrite = writeEpoch;
    const seenLoad = ++loadEpoch;
    if (state.phase !== "ready") update({ phase: "loading", error: undefined });
    const parsed = unwrapAnswer(await transport.read());
    // Drop a stale read once a newer read, a write, or a conflict has begun.
    if (seenWrite !== writeEpoch || seenLoad !== loadEpoch || state.saving || state.conflict !== undefined) return;
    if (parsed.kind === "unreadable") return enterUnreadable(parsed.error);
    // Undo goes away once another save changes the host revision.
    if (lastOwnRevision !== undefined && parsed.revision !== lastOwnRevision) undoTarget = undefined;
    applyReady(parsed, { notice: parsed.saved === null ? "Not saved yet" : undefined });
  }
  const finishSaved = (ready: ReadyPayload, beforeSave: LaneModelSettings | null, isUndo: boolean): void => {
    lastOwnRevision = ready.revision;
    undoTarget = isUndo ? undefined : beforeSave;
    applyReady(ready, { notice: ready.saved === null ? "Not saved yet" : "Saved" });
  };
  async function handleUnconfirmed(target: LaneModelSettings | null, beforeSave: LaneModelSettings | null, isUndo: boolean): Promise<void> {
    const reread = unwrapAnswer(await transport.read());
    if (reread.kind === "unreadable") {
      undoTarget = undefined;
      return enterUnreadable(`${SAVE_UNCONFIRMED}. ${RELOAD_BEFORE_SAVING}`);
    }
    if (sameSavedDocument(reread.saved, target)) return finishSaved(reread, beforeSave, isUndo);
    undoTarget = undefined;
    applyReady(reread, { notice: SAVE_UNCONFIRMED });
  }
  async function runWrite(target: LaneModelSettings | null, isUndo: boolean): Promise<void> {
    writeEpoch += 1;
    const beforeSave = state.saved;
    update({ saving: true, notice: undefined, error: undefined });
    const result = await transport.write({ revision: state.revision, document: target });
    if (result.kind === "saved") {
      const parsed = unwrapAnswer(result.answer);
      if (parsed.kind === "unreadable") { undoTarget = undefined; return enterUnreadable(parsed.error); }
      return finishSaved(parsed, beforeSave, isUndo);
    }
    if (result.kind === "conflict") {
      undoTarget = undefined;
      const reread = unwrapAnswer(await transport.read());
      if (reread.kind === "unreadable") return enterUnreadable(reread.error);
      return applyReady(reread, {
        notice: "Model settings changed",
        conflict: { mine: target, theirs: reread.saved, theirsSavedBy: reread.savedBy, revision: reread.revision },
      });
    }
    if (result.kind === "unconfirmed") return await handleUnconfirmed(target, beforeSave, isUndo);
    update({ displayed: state.saved ?? DEFAULT_LANE_MODEL_SETTINGS, saving: false, notice: result.error });
  }
  function save(nextDocument: LaneModelSettings): Promise<void> {
    if (state.phase !== "ready" || state.saving || state.conflict !== undefined) return Promise.resolve();
    update({ displayed: nextDocument, notice: undefined, error: undefined });
    return runWrite(nextDocument, false);
  }
  function undo(): Promise<void> {
    if (state.phase !== "ready" || state.saving || state.conflict !== undefined || undoTarget === undefined) return Promise.resolve();
    const target = undoTarget;
    update({ displayed: target ?? DEFAULT_LANE_MODEL_SETTINGS, notice: undefined });
    return runWrite(target, true);
  }
  function resolveConflict(choice: "mine" | "theirs"): Promise<void> {
    if (state.conflict === undefined || state.saving) return Promise.resolve();
    const active = state.conflict;
    update({ conflict: undefined });
    if (choice === "theirs") {
      writeEpoch += 1;
      undoTarget = undefined;
      return load();
    }
    update({ displayed: active.mine ?? DEFAULT_LANE_MODEL_SETTINGS, notice: undefined });
    // "Use mine" is a normal save even for a reset, so Undo can restore theirs.
    return runWrite(active.mine, false);
  }
  return {
    getSnapshot: (): LaneModelSettingsState => state,
    subscribe: (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load, save, undo, resolveConflict, setLocalNotice: (notice: string): void => { if (!state.saving) update({ notice }); },
  };
}
