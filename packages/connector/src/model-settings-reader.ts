import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { LANE_MODEL_SETTINGS_CACHE_PREFIX, laneModelSettingsAnswerSchema, REVIEW_MODEL_SETTINGS_CACHE_PREFIX, reviewModelSettingsAnswerSchema, type ClientMessage, type LaneModelSettingsAnswer, type ReviewModelSettingsAnswer } from "@cairn/contract";
import { loadConfig, resolveConfigFilePath, resolveFleetStatePath } from "@cairn/contract/config";
import { LANE_UPLINK_PATH } from "@cairn/contract/fleet";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { ASK_COMMAND_DEADLINE_MILLISECONDS, connectCauseRetryable, type RetryClock } from "@cairn/contract/connect-retry";
import { loadLanePlaneEndpoint, openPlaneConnectionWithRetry, PlaneConnectionError, sendAndWait, type PlaneEndpoint, type PlaneRetryOptions } from "@cairn/host-service/plane-client";
import { acquireRosterKernelLock } from "./dispatch-roster-kernel-lock.ts";

type Answer = LaneModelSettingsAnswer | ReviewModelSettingsAnswer;
type SettingsKind = "lane" | "review";
const unreadable = (error: string): Answer => ({ status: "unreadable", error });

function hostDidNotAnswer(error: unknown, signal: AbortSignal): boolean {
  if (error instanceof PlaneConnectionError) {
    const cause = error.connectCause;
    return cause === undefined || connectCauseRetryable(cause)
      || ("close" in cause && cause.close === 1000)
      || ("errno" in cause && ["ENETUNREACH", "ENETDOWN", "EHOSTUNREACH", "EHOSTDOWN", "ETIMEDOUT"].includes(cause.errno))
      || ("status" in cause && [521, 522, 523, 524, 530].includes(cause.status));
  }
  return signal.aborted && error instanceof Error && signal.reason instanceof Error && error.message === signal.reason.message;
}

function parse(kind: SettingsKind, input: unknown): Answer {
  return kind === "lane" ? laneModelSettingsAnswerSchema.parse(input) : reviewModelSettingsAnswerSchema.parse(input);
}

async function readCopy(path: string, kind: SettingsKind): Promise<{ answer: Extract<Answer, { status: "saved-copy" }>; started: bigint }> {
  const stored: unknown = JSON.parse(await readFile(path, "utf8"));
  if (typeof stored !== "object" || stored === null) throw new Error("Invalid saved copy");
  const { started, ...contents } = stored as Record<string, unknown>;
  const answer = parse(kind, contents);
  if (answer.status !== "saved-copy") throw new Error("Invalid saved copy");
  return { answer, started: typeof started === "string" ? BigInt(started) : 0n };
}

async function saveCopy(path: string, kind: SettingsKind, answer: Answer, started: bigint): Promise<boolean> {
  if (answer.status !== "fresh" && answer.status !== "not-set") return false;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lock = await acquireRosterKernelLock(`${path}.lock`);
  try {
    let previous: Awaited<ReturnType<typeof readCopy>> | undefined;
    try { previous = await readCopy(path, kind); }
    catch (error) {
      if (!(error instanceof SyntaxError) && !(error instanceof Error && (error.name === "ZodError" || ("code" in error && error.code === "ENOENT")))) throw error;
    }
    if (previous !== undefined && (previous.answer.copy.readAt > answer.readAt ||
      (previous.answer.copy.readAt === answer.readAt && previous.started >= started))) return false;
    const copy = answer.status === "fresh" ? Object.fromEntries(Object.entries(answer).filter(([key]) => key !== "notOffered")) : answer;
    await writeConfigFileAtomically(path, JSON.stringify({ status: "saved-copy", copy, started: started.toString() }), { replaceExisting: true });
    return true;
  } finally { await lock.release(); }
}

async function noCairn(environment: NodeJS.ProcessEnv): Promise<boolean> {
  try {
    const config: unknown = JSON.parse(await readFile(resolveConfigFilePath(environment), "utf8"));
    if (typeof config !== "object" || config === null || Array.isArray(config)) throw new Error("Invalid Cairn config");
    const connector = (config as { connector?: { uplink?: { url?: unknown } } }).connector;
    return connector?.uplink?.url === undefined;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return true;
    throw error;
  }
}

async function readHost(kind: SettingsKind, endpoint: PlaneEndpoint, signal: AbortSignal, options: PlaneRetryOptions, log: (line: string) => void): Promise<Answer> {
  const connection = await openPlaneConnectionWithRetry(endpoint, signal, options);
  try {
    const request: ClientMessage = kind === "lane"
      ? { type: "lane-model-settings.request", requestId: randomUUID(), operation: { op: "read" } }
      : { type: "review-model-settings.request", requestId: randomUUID(), operation: { op: "read" } };
    const reply = await sendAndWait(connection, request, signal);
    if ((kind === "lane" && reply.type === "lane-model-settings.result") || (kind === "review" && reply.type === "review-model-settings.result")) {
      try {
        const answer = parse(kind, JSON.parse(reply.answer));
        return kind === "lane" && answer.status === "refused" ? unreadable(answer.error) : answer;
      } catch (error) {
        log(`Model settings reply invalid (${error instanceof Error ? error.name : typeof error})`);
        return unreadable(error instanceof SyntaxError ? "Invalid model settings JSON" : "Invalid model settings answer");
      }
    }
    if (reply.type === "error") log(`Model settings host error: ${reply.code}`);
    return unreadable("Host refused model settings request");
  } finally { connection.close("terminate"); }
}

async function savedAnswer(path: string, legacy: string, kind: SettingsKind, log: (line: string) => void): Promise<Answer> {
  try { return (await readCopy(path, kind)).answer; }
  catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return kind === "lane" ? (await readCopy(legacy, kind)).answer : unreadable("Host did not answer and there is no saved copy yet");
    }
    log(`Saved model settings could not be read (${error instanceof Error ? error.name : typeof error})`);
    return unreadable("Host did not answer and the saved copy is invalid");
  }
}

async function saveAnswer(path: string, kind: SettingsKind, answer: Answer, started: bigint, log: (line: string) => void): Promise<void> {
  try {
    const saved = await saveCopy(path, kind, answer, started);
    if (kind === "review" && saved) log("Review model settings saved on this machine");
  } catch (error) { log(`Could not cache model settings (${error instanceof Error ? error.name : typeof error})`); }
}

function settingsCopyPath(environment: NodeJS.ProcessEnv, prefix: string, identity: unknown): string {
  const root = dirname(resolveFleetStatePath(undefined, { ...environment, HOME: environment.HOME || homedir() }));
  const hash = createHash("sha256").update(JSON.stringify(identity)).digest("hex");
  return join(root, `${prefix}${hash}.json`);
}

/** Capacity refreshes without waiting for a network read. */
export async function readSavedReviewModelSettings(environment: NodeJS.ProcessEnv) {
  if (await noCairn(environment)) return undefined;
  const config = await loadConfig({ environment, onWarning: () => undefined });
  if (!config.connector) throw new Error("Connector uplink is missing");
  const url = new URL(LANE_UPLINK_PATH, config.connector.uplink.url).href;
  return reviewModelSettingsAnswerSchema.parse((await readCopy(settingsCopyPath(environment, REVIEW_MODEL_SETTINGS_CACHE_PREFIX, url), "review")).answer);
}

export async function readModelSettings(kind: "lane", environment: NodeJS.ProcessEnv, report?: (line: string) => void, clock?: RetryClock): Promise<LaneModelSettingsAnswer>;
export async function readModelSettings(kind: "review", environment: NodeJS.ProcessEnv, report?: (line: string) => void, clock?: RetryClock): Promise<ReviewModelSettingsAnswer>;
export async function readModelSettings(kind: SettingsKind, environment: NodeJS.ProcessEnv, report?: (line: string) => void, clock?: RetryClock): Promise<Answer> {
  const started = process.hrtime.bigint();
  const signal = AbortSignal.timeout(ASK_COMMAND_DEADLINE_MILLISECONDS);
  const log = report ?? console.error;
  try {
    if (kind === "review" && await noCairn(environment)) return { status: "no-cairn", revision: "unset", readAt: new Date().toISOString() };
    const endpoint = await loadLanePlaneEndpoint(environment, signal, 256 * 1024);
    const prefix = kind === "lane" ? LANE_MODEL_SETTINGS_CACHE_PREFIX : REVIEW_MODEL_SETTINGS_CACHE_PREFIX;
    const path = settingsCopyPath(environment, prefix, endpoint.url);
    const legacy = settingsCopyPath(environment, prefix, [endpoint.url, endpoint.nodeId]);
    let answer: Answer;
    try {
      answer = await readHost(kind, endpoint, signal, {
        ...(report === undefined ? {} : { report }), ...(clock === undefined ? {} : { clock }),
      }, log);
    } catch (error) {
      log(`Model settings host read ended (${error instanceof Error ? error.name : typeof error})`);
      if (!hostDidNotAnswer(error, signal)) return unreadable("Could not get model settings from host");
      return await savedAnswer(path, legacy, kind, log);
    }
    await saveAnswer(path, kind, answer, started, log);
    return answer;
  } catch (error) {
    log(`Model settings could not be read (${error instanceof Error ? error.name : typeof error})`);
    if (kind === "lane" && error instanceof Error && "code" in error && error.code === "ENOENT") return unreadable("Model settings are unavailable");
    return unreadable("Could not read model settings");
  }
}

export async function readReviewModelSettings(environment: NodeJS.ProcessEnv, report: (line: string) => void = console.error, clock?: RetryClock): Promise<ReviewModelSettingsAnswer> {
  const result = await readModelSettings("review", environment, report, clock);
  const answer = result.status === "unreadable" ? { ...result, revision: result.revision ?? null, readAt: new Date().toISOString() } : result;
  const reading = answer.status === "saved-copy" ? answer.copy : answer;
  const revision = "revision" in reading ? reading.revision ?? "unknown" : "unknown";
  const readAt = "readAt" in reading ? reading.readAt : "unknown";
  report(`Review model settings source: ${answer.status}, revision: ${revision}, read at: ${readAt}`);
  return answer;
}
