import {
  DEFAULT_LANE_MODEL_SETTINGS, LANE_MODEL_SETTINGS_PATH, LANE_MODEL_SETTINGS_UNSET, laneModelSettingsAnswerSchema,
  type LaneModelSettings, type LaneModelSettingsAnswer, type LaneModelSettingsWrite,
} from "@cairn/contract";
import { NOT_SAVED, RELOAD_BEFORE_SAVING, SAVE_UNCONFIRMED, saveOutcome } from "../saveOutcome.ts";
import type { NotOfferedEntry } from "./model.ts";

const MODEL_SAVE_ERRORS = { refused: "Could not save model settings", unconfirmed: "Model settings change unconfirmed" };
const KNOWN_ERRORS = new Set(["Operator sign-in required", "Model settings change refused", "Model settings unavailable"]);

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

export function createHttpLaneModelSettingsTransport(
  accessToken?: string, onError?: (error: unknown) => void, fetchImpl: typeof fetch = fetch,
): LaneModelSettingsTransport {
  const authHeaders = accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` };
  const baseInit = { cache: "no-store" as const, mode: "same-origin" as const, redirect: "error" as const };
  return {
    async read(): Promise<LaneModelSettingsAnswer> {
      try {
        const response = await fetchImpl(LANE_MODEL_SETTINGS_PATH, { ...baseInit, ...(authHeaders === undefined ? {} : { headers: authHeaders }) });
        const body = await readJsonBody(response);
        if (body.ok) {
          const parsed = laneModelSettingsAnswerSchema.safeParse(body.value);
          if (parsed.success) return parsed.data;
          const refusal = knownRefusal(errorField(body.value));
          if (refusal !== undefined) return { status: "unreadable", error: refusal };
        }
        return { status: "unreadable", error: "Could not load model settings" };
      } catch (error) { onError?.(error); return { status: "unreadable", error: "Could not load model settings" }; }
    },
    async write(change: LaneModelSettingsWrite): Promise<LaneModelSettingsSaveResult> {
      try {
        const response = await fetchImpl(LANE_MODEL_SETTINGS_PATH, {
          ...baseInit, method: change.document === null ? "DELETE" : "PUT",
          headers: { ...authHeaders, "content-type": "application/json" }, body: JSON.stringify(change),
        });
        if (response.status === 409) return { kind: "conflict" };
        const body = await readJsonBody(response);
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
        return outcome === SAVE_UNCONFIRMED ? { kind: "unconfirmed" } : { kind: "failed", error: outcome ?? knownRefusal(message) ?? NOT_SAVED };
      } catch (error) { onError?.(error); return { kind: "unconfirmed" }; }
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

export function createLaneModelSettingsController(transport: LaneModelSettingsTransport) {
  let state: LaneModelSettingsState = {
    phase: "loading", saved: null, displayed: null, revision: LANE_MODEL_SETTINGS_UNSET,
    notOffered: [], saving: false, notice: undefined, error: undefined, canUndo: false, conflict: undefined,
  };
  let undoTarget: LaneModelSettings | null | undefined;
  let lastOwnRevision: string | undefined;
  let queuedDocument: LaneModelSettings | undefined;
  const listeners = new Set<() => void>();
  const update = (patch: Partial<LaneModelSettingsState>): void => { state = { ...state, ...patch, canUndo: undoTarget !== undefined }; for (const listener of listeners) listener(); };
  const applyReady = (ready: ReadyPayload, extra: Partial<LaneModelSettingsState> = {}): void => update({
    phase: "ready", saved: ready.saved, displayed: ready.saved ?? DEFAULT_LANE_MODEL_SETTINGS,
    revision: ready.revision, notOffered: ready.notOffered, saving: false, error: undefined, conflict: undefined, ...extra,
  });
  const enterUnreadable = (error: string): void => {
    undoTarget = undefined; queuedDocument = undefined;
    update({ phase: "unreadable", saved: null, displayed: null, saving: false, error, notice: undefined, conflict: undefined });
  };
  async function load(): Promise<void> {
    if (state.saving) return;
    if (state.phase !== "ready") update({ phase: "loading", error: undefined });
    const parsed = unwrapAnswer(await transport.read());
    if (parsed.kind === "unreadable") return enterUnreadable(parsed.error);
    // Undo goes away once another save changes the host revision.
    if (lastOwnRevision !== undefined && parsed.revision !== lastOwnRevision) undoTarget = undefined;
    applyReady(parsed, { notice: parsed.saved === null ? "Not saved yet" : undefined });
  }
  async function runWrite(target: LaneModelSettings | null, isUndo: boolean): Promise<void> {
    const beforeSave = state.saved;
    update({ saving: true, notice: undefined, error: undefined });
    const result = await transport.write({ revision: state.revision, document: target });
    if (result.kind === "saved") {
      const parsed = unwrapAnswer(result.answer);
      if (parsed.kind === "unreadable") return enterUnreadable(parsed.error);
      lastOwnRevision = parsed.revision;
      undoTarget = isUndo ? undefined : beforeSave;
      const nextQueued = queuedDocument; queuedDocument = undefined;
      if (nextQueued !== undefined) { applyReady(parsed, { displayed: nextQueued, saving: true }); return await runWrite(nextQueued, false); }
      return applyReady(parsed, { notice: parsed.saved === null ? "Not saved yet" : "Saved" });
    }
    if (result.kind === "conflict" || result.kind === "unconfirmed") {
      const mine = queuedDocument ?? target;
      queuedDocument = undefined; undoTarget = undefined;
      const reread = unwrapAnswer(await transport.read());
      if (reread.kind === "unreadable") return enterUnreadable(result.kind === "unconfirmed" ? `${SAVE_UNCONFIRMED}. ${RELOAD_BEFORE_SAVING}` : reread.error);
      return applyReady(reread, result.kind === "conflict"
        ? { notice: "Model settings changed", conflict: { mine, theirs: reread.saved, theirsSavedBy: reread.savedBy, revision: reread.revision } }
        : { notice: SAVE_UNCONFIRMED });
    }
    queuedDocument = undefined;
    update({ displayed: state.saved ?? DEFAULT_LANE_MODEL_SETTINGS, saving: false, notice: result.error });
  }
  function save(nextDocument: LaneModelSettings): Promise<void> {
    if (state.phase !== "ready" || state.conflict !== undefined) return Promise.resolve();
    update({ displayed: nextDocument, notice: undefined, error: undefined });
    if (state.saving) { queuedDocument = nextDocument; return Promise.resolve(); }
    return runWrite(nextDocument, false);
  }
  function undo(): Promise<void> {
    if (state.phase !== "ready" || state.conflict !== undefined || state.saving || undoTarget === undefined) return Promise.resolve();
    const target = undoTarget;
    update({ displayed: target ?? DEFAULT_LANE_MODEL_SETTINGS, notice: undefined });
    return runWrite(target, true);
  }
  function resolveConflict(choice: "mine" | "theirs"): Promise<void> {
    if (state.conflict === undefined || state.saving) return Promise.resolve();
    const active = state.conflict;
    update({ conflict: undefined });
    if (choice === "theirs") {
      undoTarget = undefined;
      update({ displayed: active.theirs ?? DEFAULT_LANE_MODEL_SETTINGS, notice: active.theirs === null ? "Not saved yet" : undefined });
      return Promise.resolve();
    }
    update({ displayed: active.mine ?? DEFAULT_LANE_MODEL_SETTINGS, notice: undefined });
    return runWrite(active.mine, active.mine === null);
  }
  return {
    getSnapshot: (): LaneModelSettingsState => state,
    subscribe: (listener: () => void): (() => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    load, save, undo, resolveConflict, setLocalNotice: (notice: string): void => update({ notice }),
  };
}
