const KEPT_DRAFTS_KEY = "cairn.drafts-kept";

export type KeptComposerDraft = Readonly<{
  paneKey: string;
  text: string;
  route: string | null;
  terminalId?: string;
  occurrenceIds?: readonly string[];
}>;

type KeptDrafts = Readonly<{
  composers: readonly KeptComposerDraft[];
  answers: Readonly<Record<string, string>>;
  prompts: Readonly<Record<string, string>>;
}>;

const answers = new Map<string, string>();
const droppedPrompts = new Map<string, string>();
const clearListeners = new Set<() => void>();

export function onClearKeptDrafts(listener: () => void): void {
  clearListeners.add(listener);
}

function browserSessionStorage(): Pick<Storage, "removeItem"> | undefined {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch (error) {
    console.warn("kept drafts storage unavailable", error);
    return undefined;
  }
}

export const answerDraftKey = (machine: string, sessionId: string | null, questionId: string): string =>
  JSON.stringify([machine, sessionId, questionId]);

const promptDraftKey = (nodeId: string, sessionId: string): string => JSON.stringify([nodeId, sessionId]);

export const getAnswerDraft = (key: string): string => answers.get(key) ?? "";

export function setAnswerDraft(key: string, text: string): void {
  if (text === "") answers.delete(key);
  else answers.set(key, text);
}

export function setDroppedPrompt(nodeId: string, sessionId: string, text: string): void {
  if (text === "") droppedPrompts.delete(promptDraftKey(nodeId, sessionId));
  else droppedPrompts.set(promptDraftKey(nodeId, sessionId), text);
}

export function takeDroppedPrompt(nodeId: string, sessionId: string): string | undefined {
  const key = promptDraftKey(nodeId, sessionId);
  const text = droppedPrompts.get(key);
  if (text !== undefined) droppedPrompts.delete(key);
  return text;
}

/** Clears carried drafts in memory and browser storage when a sign-in ends or signs out. */
export function clearKeptDrafts(storage = browserSessionStorage()): void {
  answers.clear();
  droppedPrompts.clear();
  for (const listener of clearListeners) listener();
  try {
    storage?.removeItem(KEPT_DRAFTS_KEY);
  } catch (error) {
    console.warn("kept drafts not cleared", error);
  }
}

/** Writes carried non-secret drafts (composers, agent answers, dropped prompts) once for the next load. */
export function keepDrafts(storage: Pick<Storage, "setItem">, composers: readonly KeptComposerDraft[] = []): void {
  const payload: KeptDrafts = {
    composers: composers.filter((draft) => draft.text !== ""),
    answers: Object.fromEntries(answers),
    prompts: Object.fromEntries(droppedPrompts),
  };
  storage.setItem(KEPT_DRAFTS_KEY, JSON.stringify(payload));
}

/** Reads and removes carried drafts once, restoring agent answers and dropped prompts. */
export function takeDrafts(storage: Pick<Storage, "getItem" | "removeItem">): KeptDrafts {
  const stored = storage.getItem(KEPT_DRAFTS_KEY);
  if (stored === null) return { composers: [], answers: {}, prompts: {} };
  storage.removeItem(KEPT_DRAFTS_KEY);
  const parsed = JSON.parse(stored) as Partial<KeptDrafts> | null;
  const restored: KeptDrafts = {
    composers: Array.isArray(parsed?.composers) ? parsed.composers : [],
    answers: parsed?.answers ?? {},
    prompts: parsed?.prompts ?? {},
  };
  for (const [key, text] of Object.entries(restored.answers)) setAnswerDraft(key, text);
  for (const [key, text] of Object.entries(restored.prompts)) if (text !== "") droppedPrompts.set(key, text);
  return restored;
}
