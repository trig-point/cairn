import { NOT_SENT_NOTICE, STOP_UNCONFIRMED_NOTICE, type KeyboardStateStore } from "../keyboard/index.ts";

type KeyboardOutcome = ReturnType<KeyboardStateStore["lastOutcome"]>;

/** How long a notice that needs no action stays. */
export const NOTICE_VISIBLE_MS = 6_000;

/** Whether a notice from `at` has been shown long enough; one without a time stays. */
export function noticeExpired(at: string | undefined, nowMs: number): boolean {
  return at !== undefined && nowMs - Date.parse(at) >= NOTICE_VISIBLE_MS;
}

export function composerRequestsStop(input: string, keyboardEvent: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly key: string;
  readonly metaKey: boolean;
}): boolean {
  return input.length === 0
    && keyboardEvent.ctrlKey
    && !keyboardEvent.altKey
    && !keyboardEvent.metaKey
    && keyboardEvent.key.toLowerCase() === "c";
}

export function composerRequestsSubmit(keyboardEvent: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly isComposing: boolean;
  readonly key: string;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): boolean {
  return keyboardEvent.key === "Enter"
    && !keyboardEvent.shiftKey
    && !keyboardEvent.altKey
    && !keyboardEvent.ctrlKey
    && !keyboardEvent.metaKey
    && !keyboardEvent.isComposing;
}

export function visibleKeyboardOutcome(
  outcome: KeyboardOutcome | null,
  nowMs: number,
): KeyboardOutcome | null {
  if (outcome === null) {
    return null;
  }
  // Input that never left stays reported until the operator types to the agent again.
  if (outcome.kind === "refused" && (outcome.reason === NOT_SENT_NOTICE || outcome.reason === STOP_UNCONFIRMED_NOTICE)) {
    return outcome;
  }
  const outcomeTimeMs = Date.parse(outcome.at);
  return Number.isFinite(outcomeTimeMs)
    && nowMs - outcomeTimeMs >= 0
    && !noticeExpired(outcome.at, nowMs)
    ? outcome
    : null;
}

export function keyboardOutcomeNotice(outcome: KeyboardOutcome | null): string | null {
  if (outcome === null) {
    return null;
  }
  if (outcome.kind === "accepted") {
    return outcome.notice ?? "interrupt accepted";
  }
  if (outcome.reason === NOT_SENT_NOTICE) {
    return NOT_SENT_NOTICE;
  }
  if (outcome.reason.includes("not-authorized")) {
    return "keystroke refused: not authorized for this machine";
  }
  const message = outcome.reason.replace(/^[^:]+:\s*/u, "");
  return isStopNotice(message) ? message : `keystroke refused: ${message}`;
}

export function isStopNotice(message: string): boolean {
  return ["An approval is open", "A question is open", "A menu is open", NOT_SENT_NOTICE, STOP_UNCONFIRMED_NOTICE].includes(message);
}
