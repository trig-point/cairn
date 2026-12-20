/**
 * Page chrome that animates its own height marks the animation here, so anything that measures
 * the boxes below it (the terminal fit) can wait for the final size instead of reacting to every
 * frame of the motion. The question box and an open soft keyboard hold the same mark while they
 * cover the page, so the terminal sends no resize until the last of them ends.
 */
export interface LayoutSettling {
  isMoving(): boolean;
  isQuestionHeld?(): boolean;
  onQuestionHeld?(listener: () => void): () => void;
  /** Called each time the first hold begins. Returns the unsubscribe callback. */
  onHeld(listener: () => void): () => void;
  /** Called each time the last running hold ends. Returns the unsubscribe callback. */
  onSettled(listener: () => void): () => void;
}

let runningCount = 0;
let questionCount = 0;
const heldListeners = new Set<() => void>();
const questionListeners = new Set<() => void>();
const settledListeners = new Set<() => void>();

/**
 * Marks one hold (a height animation, a shown question box or an open soft keyboard) as running.
 * The returned end is safe to call more than once.
 */
export function beginLayoutMove(reason?: "question"): () => void {
  runningCount += 1;
  if (reason === "question") {
    questionCount += 1;
  }
  if (runningCount === 1) {
    for (const listener of [...heldListeners]) {
      listener();
    }
  }
  if (reason === "question" && questionCount === 1) {
    for (const listener of [...questionListeners]) {
      listener();
    }
  }
  let ended = false;
  return () => {
    if (ended) {
      return;
    }
    ended = true;
    runningCount -= 1;
    if (reason === "question") {
      questionCount -= 1;
    }
    if (runningCount === 0) {
      for (const listener of [...settledListeners]) {
        listener();
      }
    }
  };
}

function subscribe(listeners: Set<() => void>, listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const pageLayoutSettling: LayoutSettling = {
  isMoving: () => runningCount > 0,
  isQuestionHeld: () => questionCount > 0,
  onQuestionHeld: (listener) => subscribe(questionListeners, listener),
  onHeld: (listener) => subscribe(heldListeners, listener),
  onSettled: (listener) => subscribe(settledListeners, listener),
};
