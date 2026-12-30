import { type Deadline } from "@cairn/herdr-client";
import type {
  ControlReadiness,
  MachineAuthorityRegistry,
} from "./machine-authority.ts";

type FenceReadinessAuthority = Partial<
  Pick<MachineAuthorityRegistry, "controlReadiness" | "waitForCurrentFenceAcknowledgement">
>;

export type FenceReadinessTimer = (callback: () => void, delayMs: number) => () => void;

type FenceWaitOutcome<TValue> =
  | Readonly<{ kind: "resolved"; value: TValue }>
  | Readonly<{ kind: "rejected"; error: unknown }>
  | Readonly<{ kind: "timed-out" }>;

type FenceReadinessOptions<TResult> = Readonly<{
  authority: FenceReadinessAuthority;
  nodeId: string;
  deadline: Deadline;
  timer: FenceReadinessTimer;
  signal?: AbortSignal;
  runReady: () => TResult;
  onTimedOut: (readiness: ControlReadiness | undefined, currentFence?: number) => TResult;
  onWaitRejected: (error: unknown) => TResult;
}>;

type FenceReadinessStep<TResult> =
  | Readonly<{ kind: "repeat"; readiness: ControlReadiness; currentFence: number }>
  | Readonly<{ kind: "complete"; result: TResult }>;

export async function withCurrentFenceReadiness<TResult>(
  options: FenceReadinessOptions<TResult>,
): Promise<TResult> {
  if (options.signal?.aborted) return options.onTimedOut(undefined);
  const readReadiness = options.authority.controlReadiness;
  const waitForFence = options.authority.waitForCurrentFenceAcknowledgement;
  if (readReadiness === undefined) {
    return await waitWithoutControlReadiness(options, waitForFence);
  }
  if (waitForFence === undefined) {
    return options.runReady();
  }

  let readiness = readReadiness.call(options.authority, options.nodeId);
  let currentFenceNumber: number | undefined;
  while (fenceNeedsAcknowledgement(readiness)) {
    const step = await waitForReadinessStep(
      options,
      readReadiness,
      waitForFence,
      readiness,
      currentFenceNumber,
    );
    if (step.kind === "complete") {
      return step.result;
    }
    readiness = step.readiness;
    currentFenceNumber = step.currentFence;
  }
  return options.runReady();
}

function fenceNeedsAcknowledgement(readiness: ControlReadiness): boolean {
  return readiness.leg !== undefined && readiness.acknowledgedFence === undefined;
}

async function waitWithoutControlReadiness<TResult>(
  options: FenceReadinessOptions<TResult>,
  waitForFence: FenceReadinessAuthority["waitForCurrentFenceAcknowledgement"],
): Promise<TResult> {
  if (waitForFence === undefined) {
    return options.runReady();
  }
  const waitResult = waitForFence.call(options.authority, options.nodeId);
  if (waitResult === undefined) {
    return options.runReady();
  }
  let outcome: FenceWaitOutcome<number>;
  try {
    outcome = await waitUntilBeforeDeadline(
      waitResult.acknowledged,
      options.deadline,
      options.timer,
      options.signal,
    );
  } finally {
    waitResult.cancel();
  }
  if (outcome.kind === "timed-out") {
    return options.onTimedOut(undefined, waitResult.currentFence());
  }
  if (outcome.kind === "rejected") {
    return options.onWaitRejected(outcome.error);
  }
  return options.runReady();
}

async function waitForReadinessStep<TResult>(
  options: FenceReadinessOptions<TResult>,
  readReadiness: NonNullable<FenceReadinessAuthority["controlReadiness"]>,
  waitForFence: NonNullable<FenceReadinessAuthority["waitForCurrentFenceAcknowledgement"]>,
  readiness: ControlReadiness,
  currentFenceNumber: number | undefined,
): Promise<FenceReadinessStep<TResult>> {
  if (options.signal?.aborted || options.deadline.expired()) {
    return { kind: "complete", result: options.onTimedOut(readiness, currentFenceNumber) };
  }
  const waitResult = waitForFence.call(options.authority, options.nodeId);
  if (waitResult === undefined) {
    return { kind: "complete", result: options.runReady() };
  }
  let outcome: FenceWaitOutcome<number>;
  try {
    outcome = await waitUntilBeforeDeadline(
      waitResult.acknowledged,
      options.deadline,
      options.timer,
      options.signal,
    );
  } finally {
    waitResult.cancel();
  }
  if (outcome.kind === "timed-out") {
    const currentReadiness = readReadiness.call(options.authority, options.nodeId);
    return {
      kind: "complete",
      result: options.onTimedOut(currentReadiness, waitResult.currentFence()),
    };
  }
  if (outcome.kind === "rejected") {
    return { kind: "complete", result: options.onWaitRejected(outcome.error) };
  }
  const nextFence = waitResult.currentFence();
  const nextReadiness = readReadiness.call(options.authority, options.nodeId);
  if (options.signal?.aborted || options.deadline.expired()) {
    return {
      kind: "complete",
      result: options.onTimedOut(nextReadiness, nextFence),
    };
  }
  if (fenceNeedsAcknowledgement(nextReadiness)) {
    return { kind: "repeat", readiness: nextReadiness, currentFence: nextFence };
  }
  return { kind: "complete", result: options.runReady() };
}

export function waitUntilBeforeDeadline<TValue>(
  promise: Promise<TValue>,
  deadline: Deadline,
  timer: FenceReadinessTimer,
  signal?: AbortSignal,
): Promise<FenceWaitOutcome<TValue>> {
  let cancelTimer: (() => void) | undefined;
  let settled = false;
  return new Promise((resolve) => {
    const settle = (outcome: FenceWaitOutcome<TValue>): void => {
      if (settled) {
        return;
      }
      settled = true;
      cancelTimer?.();
      signal?.removeEventListener("abort", abort);
      resolve(outcome);
    };
    const abort = () => settle({ kind: "timed-out" });
    if (signal?.aborted) {
      abort();
      return;
    }
    signal?.addEventListener("abort", abort, { once: true });
    const settleBeforeDeadline = (
      outcome: Exclude<FenceWaitOutcome<TValue>, { kind: "timed-out" }>,
    ): void => {
      settle(deadline.expired() ? { kind: "timed-out" } : outcome);
    };
    void promise.then(
      (value) => settleBeforeDeadline({ kind: "resolved", value }),
      (error: unknown) => settleBeforeDeadline({ kind: "rejected", error }),
    );
    const remainingMs = deadline.remainingMs();
    if (remainingMs <= 0) {
      settle({ kind: "timed-out" });
      return;
    }
    try {
      cancelTimer = timer(() => settle({ kind: "timed-out" }), Math.ceil(remainingMs));
    } catch (error: unknown) {
      settle({ kind: "rejected", error });
    }
  });
}
