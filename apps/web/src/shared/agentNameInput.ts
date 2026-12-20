/** Herdr's longest agent name; `AGENT_NAME_PATTERN` in the contract allows 32 characters. */
export const AGENT_NAME_MAX_LENGTH = 32;

/**
 * Turns what the user typed into an agent name herdr accepts: capitals lowercased, other forbidden
 * characters dropped, anything before the first letter dropped, a space between words turned into
 * `-`, and the name cut at 32. A trailing space stays as one space so the next word can follow it;
 * `committedAgentName` drops it.
 */
export function normalizeAgentNameInput(rawValue: string): string {
  const allowed = rawValue.toLowerCase().replace(/[^a-z0-9_\s-]/gu, "");
  const fromFirstLetter = allowed.replace(/^[^a-z]+/u, "");
  const endsWithSpace = /\s$/u.test(fromFirstLetter);
  const name = fromFirstLetter.trimEnd().replace(/\s+/gu, "-").slice(0, AGENT_NAME_MAX_LENGTH);
  return endsWithSpace && name.length > 0 && name.length < AGENT_NAME_MAX_LENGTH ? `${name} ` : name;
}

/** The name a field holds once its pending trailing space is dropped; empty means nothing to submit. */
export function committedAgentName(fieldValue: string): string {
  return fieldValue.trimEnd();
}

interface AgentNameEdit {
  readonly value: string;
  readonly caret: number;
}

/** A paste carries no pending word, so its trailing space is stripped rather than kept. */
function editAgentName(rawValue: string, rawCaret: number, pasted: boolean): AgentNameEdit {
  const normalized = normalizeAgentNameInput(rawValue);
  const value = pasted ? committedAgentName(normalized) : normalized;
  const caret = Math.min(normalizeAgentNameInput(rawValue.slice(0, rawCaret)).length, value.length);
  return { value, caret };
}

/**
 * Normalizes an agent name input in place from its change event and returns the new value. Writing
 * the element before React re-renders keeps the caret where the edit left it.
 */
export function applyAgentNameInput(input: HTMLInputElement, nativeEvent: Event): string {
  const pasted = "inputType" in nativeEvent && nativeEvent.inputType === "insertFromPaste";
  const edit = editAgentName(input.value, input.selectionStart ?? input.value.length, pasted);
  if (edit.value !== input.value) {
    input.value = edit.value;
    input.setSelectionRange(edit.caret, edit.caret);
  }
  return edit.value;
}
