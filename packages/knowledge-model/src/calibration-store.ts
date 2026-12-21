import {readFile} from "node:fs/promises";

import {isAbsentLog} from "./absent-log.ts";
import {parseTopicId, type IdentityState, type TopicId} from "./identity.ts";
import {appendSynced, syncLog} from "./synced-append.ts";
import {
  assertExactFields,
  ContractValidationError,
  isRecord,
  validationIssue,
} from "./validation.ts";

export const MAX_CALIBRATION_EVENT_BYTES = 1024;

export type CalibrationExit = "attested" | "placement-floor";

export interface TopicCalibration {
  readonly exit: CalibrationExit;
  readonly at: string;
}

/** A topic with no entry is uncalibrated. */
export type CalibrationState = ReadonlyMap<TopicId, TopicCalibration>;

export interface TopicCalibratedEvent extends TopicCalibration {
  readonly type: "topic-calibrated";
  readonly topicId: TopicId;
}

/**
 * Forward-only control: each topic makes at most one transition, and only for a topic in identity
 * state. A transition with no exit observation in the observation log is a legal state.
 */
export interface CalibrationStore {
  load(identityState: IdentityState): Promise<CalibrationState>;
  append(event: TopicCalibratedEvent, identityState: IdentityState): Promise<void>;
  /** Flushes the control, so a transition read back from it is durable before a record depends on it. */
  sync(): Promise<void>;
}

export class CalibrationStoreReadError extends Error {
  override readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`failed to read calibration control ${filePath}`);
    this.name = "CalibrationStoreReadError";
    this.cause = cause;
  }
}

export class CalibrationStoreCorruptionError extends Error {
  readonly code = "knowledge-log-corrupt";
  readonly lineNumber: number;
  override readonly cause: unknown;

  constructor(filePath: string, lineNumber: number, cause: unknown) {
    super(`invalid calibration control ${filePath} at line ${lineNumber}`);
    this.name = "CalibrationStoreCorruptionError";
    this.lineNumber = lineNumber;
    this.cause = cause;
  }
}

export class CalibrationEventTooLargeError extends Error {
  readonly encodedBytes: number;

  constructor(encodedBytes: number) {
    super(
      `calibration event is ${encodedBytes} bytes, exceeding the ${MAX_CALIBRATION_EVENT_BYTES}-byte cap`,
    );
    this.name = "CalibrationEventTooLargeError";
    this.encodedBytes = encodedBytes;
  }
}

export class CalibrationStoreAppendError extends Error {
  override readonly cause: unknown;

  constructor(filePath: string, cause: unknown) {
    super(`failed to append the complete calibration event to ${filePath}`);
    this.name = "CalibrationStoreAppendError";
    this.cause = cause;
  }
}

function invalid(code: string, message: string, field?: string): ContractValidationError {
  return new ContractValidationError("invalid calibration event", [validationIssue(code, message, field)]);
}

// The fixed length excludes the expanded years that toISOString writes for years outside 0000 to 9999.
function parseAt(value: unknown): string {
  if (typeof value === "string" && value.length === 24) {
    const parsed = new Date(value);
    if (!Number.isNaN(parsed.getTime()) && parsed.toISOString() === value) return value;
  }
  throw invalid("invalid-calibration-at", "at must be a UTC timestamp in YYYY-MM-DDTHH:mm:ss.sssZ form", "at");
}

export function parseCalibrationEvent(value: unknown): TopicCalibratedEvent {
  if (!isRecord(value)) throw invalid("invalid-event", "calibration event must be an object");
  if (value.type !== "topic-calibrated") {
    throw invalid(
      "unknown-event-type",
      `calibration control holds only topic-calibrated, not ${String(value.type)}`,
      "type",
    );
  }
  assertExactFields(value, ["type", "topicId", "exit", "at"], "calibration event");
  if (value.exit !== "attested" && value.exit !== "placement-floor") {
    throw invalid("invalid-calibration-exit", `calibration exit ${String(value.exit)} is not allowed`, "exit");
  }
  return Object.freeze({
    type: "topic-calibrated",
    topicId: parseTopicId(value.topicId),
    exit: value.exit,
    at: parseAt(value.at),
  });
}

/** Returns the control after the planned transition, refusing it as append and load would. */
export function planCalibrationTransition(
  calibrationState: CalibrationState,
  event: TopicCalibratedEvent,
  identityState: IdentityState,
): CalibrationState {
  const parsedEvent = parseCalibrationEvent(event);
  if (!identityState.topics.has(parsedEvent.topicId)) {
    throw invalid("unknown-topic", `topic ${parsedEvent.topicId} does not exist`, "topicId");
  }
  if (calibrationState.has(parsedEvent.topicId)) {
    throw invalid(
      "topic-already-calibrated",
      `topic ${parsedEvent.topicId} is already calibrated; control moves forward once`,
      "topicId",
    );
  }
  encodeCalibrationEvent(parsedEvent);
  const nextState = new Map(calibrationState);
  nextState.set(parsedEvent.topicId, Object.freeze({exit: parsedEvent.exit, at: parsedEvent.at}));
  return nextState;
}

function encodeCalibrationEvent(event: TopicCalibratedEvent): string {
  const line = `${JSON.stringify(event)}\n`;
  const encodedBytes = Buffer.byteLength(line, "utf8");
  if (encodedBytes > MAX_CALIBRATION_EVENT_BYTES) throw new CalibrationEventTooLargeError(encodedBytes);
  return line;
}

export class JsonLinesCalibrationStore implements CalibrationStore {
  readonly #filePath: string;

  constructor(filePath: string) {
    this.#filePath = filePath;
  }

  async load(identityState: IdentityState): Promise<CalibrationState> {
    let contents: string;
    try {
      contents = await readFile(this.#filePath, "utf8");
    } catch (error: unknown) {
      if (isRecord(error) && error.code === "ENOENT" && (await isAbsentLog(this.#filePath))) {
        return new Map();
      }
      throw new CalibrationStoreReadError(this.#filePath, error);
    }
    if (contents.length === 0) return new Map();
    if (!contents.endsWith("\n")) {
      throw new CalibrationStoreCorruptionError(
        this.#filePath,
        contents.split("\n").length,
        new Error("calibration control ends with a truncated record"),
      );
    }
    let state: CalibrationState = new Map();
    for (const [lineIndex, line] of contents.slice(0, -1).split("\n").entries()) {
      try {
        const encodedBytes = Buffer.byteLength(line, "utf8") + 1;
        if (encodedBytes > MAX_CALIBRATION_EVENT_BYTES) throw new CalibrationEventTooLargeError(encodedBytes);
        state = planCalibrationTransition(state, parseCalibrationEvent(JSON.parse(line)), identityState);
      } catch (error: unknown) {
        throw new CalibrationStoreCorruptionError(this.#filePath, lineIndex + 1, error);
      }
    }
    return state;
  }

  async append(event: TopicCalibratedEvent, identityState: IdentityState): Promise<void> {
    const parsedEvent = parseCalibrationEvent(event);
    planCalibrationTransition(await this.load(identityState), parsedEvent, identityState);
    try {
      await appendSynced(this.#filePath, encodeCalibrationEvent(parsedEvent));
    } catch (error: unknown) {
      throw new CalibrationStoreAppendError(this.#filePath, error);
    }
  }

  async sync(): Promise<void> {
    await syncLog(this.#filePath);
  }
}
