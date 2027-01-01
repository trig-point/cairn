import { WAITING_FOR_BATCH_WORD } from "@cairn/contract/tracked-work";
import { inputUnknownDetail, inputUnknownLabel, READ_FROM_SCREEN_LABEL } from "./inputUnknownCopy.ts";
import { needsHumanInputUnknown, type AgentRow } from "./model.ts";

/** The colour token a status word takes: `--color-<tone>`. */
export type StatusTone = "ok" | "ink-2" | "ink-3" | "caution" | "needs-human";

/** The one word a fleet row shows for its state, with the colour it takes and its full sentence. */
export interface StatusWord {
  readonly word: string;
  readonly tone: StatusTone;
  readonly title: string;
}

export type StatusWordRow = Pick<
  AgentRow,
  | "liveness"
  | "assignment"
  | "background"
  | "feed"
  | "hasWorked"
  | "inputReady"
  | "inputUnknownReason"
  | "inputUnknownDismissed"
  | "agentKind"
  | "activeRun"
  | "reviewPullRequest"
  | "reviewQueueWaiting"
>;

const unknownWord: StatusWord = { word: "unknown", tone: "needs-human", title: "state unknown" };

/**
 * A fleet row reads one word for what the agent is doing (operator ruling, CAI-2685). A row with no
 * assignment on a feed that stopped, or with an unknown process reading, reads unknown before any
 * launch reading, so a lost agent never passes for idle or starting. A sessionless agent that has run
 * a turn reads running: its feed cannot tell a new turn from rest. Otherwise a launching agent reads
 * starting, and one with nothing to do reads idle.
 */
export function statusWord(row: StatusWordRow): StatusWord {
  switch (row.assignment) {
    case "question":
      return { word: "question", tone: "caution", title: `question, ${READ_FROM_SCREEN_LABEL}` };
    case "blocked":
      return { word: "blocked", tone: "needs-human", title: `blocked, ${READ_FROM_SCREEN_LABEL}` };
    case "unknown":
      return {
        word: inputUnknownLabel(row.inputUnknownReason),
        tone: needsHumanInputUnknown(row) ? "needs-human" : "ink-3",
        title: inputUnknownDetail(row.inputUnknownReason, row.agentKind),
      };
    case "working":
      return row.background === true
        ? { word: "background", tone: "ok", title: "turn ended, a background task is still running" }
        : { word: "working", tone: "ok", title: "working" };
    case "waiting":
      return waitingWord(row);
    default:
      return unhandledAssignment(row.assignment);
  }
}

/** Whether the row is a resting lane whose ticket has an open pull request. */
export function isInReview(row: StatusWordRow): boolean {
  return row.assignment === "waiting" && row.reviewPullRequest !== undefined && row.activeRun === undefined
    && notAtRestWord(row) === undefined;
}

/** The word a waiting row takes when it cannot be called at rest. */
function notAtRestWord(row: StatusWordRow): StatusWord | undefined {
  if (row.feed !== "live" || row.liveness === "unknown") {
    return unknownWord;
  }
  if (row.liveness === "starting" && row.hasWorked === true) {
    return { word: "running", tone: "ink-2", title: "running, no session: busy or idle is unknown" };
  }
  if (row.liveness === "pending" || (row.liveness === "starting" && row.inputReady !== true)) {
    return { word: "starting", tone: "ink-2", title: "starting" };
  }
  return undefined;
}

function waitingWord(row: StatusWordRow): StatusWord {
  const busy = notAtRestWord(row);
  if (busy !== undefined) return busy;
  if (isInReview(row)) {
    return { word: row.reviewQueueWaiting === true ? WAITING_FOR_BATCH_WORD : "in PR", tone: "ink-2", title: `pull request #${String(row.reviewPullRequest)}` };
  }
  return { word: "idle", tone: "ink-2", title: "idle" };
}

// A new assignment fails to compile here; at runtime an unmapped value reads unknown rather than crash.
function unhandledAssignment(assignment: never): StatusWord {
  return { ...unknownWord, title: `state unknown: ${String(assignment)}` };
}
