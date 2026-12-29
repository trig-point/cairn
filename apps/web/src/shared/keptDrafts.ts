const KEPT_DRAFTS_KEY = "cairn.drafts-kept";

export type KeptComposerDraft = Readonly<{
  paneKey: string;
  text: string;
  route: string | null;
  terminalId?: string;
  occurrenceIds?: readonly string[];
}>;

type KeptOperatorAskOption = Readonly<{ choice: string; updatedAt: string }>;

type KeptOperatorAskDraft = Readonly<{
  reply: string;
  option?: KeptOperatorAskOption;
}>;

/** Non-secret fields of a dropped start; passwords, tokens, paidKey and bypass are never stored. */
type KeptSpawnDraft = Readonly<{
  machine: string;
  name: string;
  kind: string;
  model: string;
  effort: string;
  workingDirectory: string;
  parentAgentId: string | null;
  parentNodeId: string | null;
  orchestrator?: true;
  ticket?: string;
}>;

type KeptDrafts = Readonly<{
  composers: readonly KeptComposerDraft[];
  answers: Readonly<Record<string, string>>;
  operatorAsks: Readonly<Record<string, KeptOperatorAskDraft>>;
  prompts: Readonly<Record<string, string>>;
  spawn?: KeptSpawnDraft;
}>;

const answers = new Map<string, string>();
const operatorAsks = new Map<string, KeptOperatorAskDraft>();
const droppedPrompts = new Map<string, string>();
let droppedSpawn: KeptSpawnDraft | undefined;
let restoredSpawn: KeptSpawnDraft | undefined;

export function answerDraftKey(machine: string, sessionId: string | null, questionId: string): string {
  return JSON.stringify([machine, sessionId, questionId]);
}

function promptDraftKey(nodeId: string, sessionId: string): string {
  return JSON.stringify([nodeId, sessionId]);
}

export function getAnswerDraft(key: string): string {
  return answers.get(key) ?? "";
}

export function setAnswerDraft(key: string, text: string): void {
  if (text === "") answers.delete(key);
  else answers.set(key, text);
}

export function getOperatorAskDraft(askId: string): KeptOperatorAskDraft | undefined {
  return operatorAsks.get(askId);
}

export function setOperatorAskDraft(askId: string, draft: KeptOperatorAskDraft | undefined): void {
  if (draft === undefined || (draft.reply === "" && draft.option === undefined)) {
    operatorAsks.delete(askId);
  } else {
    operatorAsks.set(askId, draft);
  }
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

type DroppedSpawnInput = Omit<KeptSpawnDraft, "orchestrator" | "ticket"> & Readonly<{
  orchestrator?: boolean | undefined;
  ticket?: string | undefined;
}>;

export function setDroppedSpawnDraft(draft: DroppedSpawnInput | undefined): void {
  if (draft === undefined) {
    droppedSpawn = undefined;
    return;
  }
  droppedSpawn = {
    machine: draft.machine,
    name: draft.name,
    kind: draft.kind,
    model: draft.model,
    effort: draft.effort,
    workingDirectory: draft.workingDirectory,
    parentAgentId: draft.parentAgentId,
    parentNodeId: draft.parentNodeId,
    ...(draft.orchestrator === true ? { orchestrator: true } : {}),
    ...(draft.ticket !== undefined && draft.ticket !== "" ? { ticket: draft.ticket } : {}),
  };
}

export function takeRestoredSpawnDraft(): KeptSpawnDraft | undefined {
  const next = restoredSpawn;
  restoredSpawn = undefined;
  return next;
}

export function resetKeptDrafts(): void {
  answers.clear();
  operatorAsks.clear();
  droppedPrompts.clear();
  droppedSpawn = undefined;
  restoredSpawn = undefined;
}

/** Writes every carried non-secret draft (composers, answers, operator asks, dropped sends) once for the next load. */
export function keepDrafts(
  storage: Pick<Storage, "setItem">,
  composers: readonly KeptComposerDraft[] = [],
): void {
  const payload: KeptDrafts = {
    composers: composers.filter((draft) => draft.text !== ""),
    answers: Object.fromEntries(answers),
    operatorAsks: Object.fromEntries(operatorAsks),
    prompts: Object.fromEntries(droppedPrompts),
    ...(droppedSpawn === undefined ? {} : { spawn: droppedSpawn }),
  };
  storage.setItem(KEPT_DRAFTS_KEY, JSON.stringify(payload));
}

/** Reads and removes the carried drafts once, restoring answers, operator asks, dropped prompts and dropped start. */
export function takeDrafts(storage: Pick<Storage, "getItem" | "removeItem">): KeptDrafts {
  const empty: KeptDrafts = { composers: [], answers: {}, operatorAsks: {}, prompts: {} };
  const stored = storage.getItem(KEPT_DRAFTS_KEY);
  if (stored === null) return empty;
  storage.removeItem(KEPT_DRAFTS_KEY);
  const parsed = JSON.parse(stored) as Partial<KeptDrafts> | null;
  const restored: KeptDrafts = {
    composers: Array.isArray(parsed?.composers) ? parsed.composers : [],
    answers: parsed?.answers ?? {},
    operatorAsks: parsed?.operatorAsks ?? {},
    prompts: parsed?.prompts ?? {},
    ...(parsed?.spawn === undefined ? {} : { spawn: parsed.spawn }),
  };
  for (const [key, text] of Object.entries(restored.answers)) setAnswerDraft(key, text);
  for (const [askId, draft] of Object.entries(restored.operatorAsks)) setOperatorAskDraft(askId, draft);
  for (const [key, text] of Object.entries(restored.prompts)) {
    if (text !== "") droppedPrompts.set(key, text);
  }
  restoredSpawn = restored.spawn;
  return restored;
}
