import { closeSync, constants, openSync } from "node:fs";
import type { ClientRequest, IncomingMessage, RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { isAbsolute } from "node:path";
import { privateCredentialFile, readBounded, verifyPrivateAccess } from "../seat-credential.ts";
import { BenchError, benchErrorCode } from "./bench-error.ts";
import { DECISIONS, type Decision } from "./frozen-set.ts";

export const LIQUID_MODEL = "d1.3-ultra";
/** Whole-call ceiling for one decision request; the operator asked for longer than ten seconds. */
export const CALL_TIMEOUT_MS = 60_000;
export const KEY_PATH_VARIABLE = "CAIRN_BENCH_LIQUID_KEY_FILE";
export const ENDPOINT_VARIABLE = "CAIRN_BENCH_LIQUID_ENDPOINT";
const MAX_KEY_BYTES = 4096;
const MAX_RESPONSE_BYTES = 1 << 20;

type DecisionQuestion = { instructions: string; state: string };

export type DecisionAnswer = {
  choice: Decision;
  probabilities: Partial<Record<Decision, number>>;
  blockProbability: number | null;
  confidence: number | null;
};

/** One sent call. `costUsd` is null when the reply gave no usable charge; `failure` is set when no answer was usable; `httpStatus` is set on a non-2xx reply and on a timeout after the headers arrived. */
export type DecisionCall = { costUsd: number | null; answer: DecisionAnswer | null; failure: BenchError | null; httpStatus: number | null };

/** A model that answers one benchmark question. A comparison arm implements this with its own isolated route. */
export interface DecisionAdapter {
  readonly name: string;
  readonly model: string;
  readonly settings: Record<string, number | string>;
  decide(question: DecisionQuestion): Promise<DecisionCall>;
}

type RequestFunction = (url: URL, options: RequestOptions, callback: (response: IncomingMessage) => void) => ClientRequest;
export type LiquidTransport = { request: RequestFunction; timeoutMs: number };

const defaultTransport: LiquidTransport = { request: httpsRequest, timeoutMs: CALL_TIMEOUT_MS };

/** The decision endpoint comes from the run (`--endpoint` or the environment), never from source; it may carry no userinfo. */
export function readEndpoint(value: string | undefined): URL {
  if (!value) throw new BenchError("endpoint_missing");
  const endpoint = URL.parse(value);
  if (!endpoint || endpoint.username || endpoint.password) throw new BenchError("endpoint_invalid");
  return endpoint;
}

/** Reads the key from an absolute, owner-only (0600) regular file; the value is returned only to the adapter. */
export function readKeyFile(path: string | undefined): string {
  if (!path) throw new BenchError("key_path_missing");
  if (!isAbsolute(path)) throw new BenchError("key_path_invalid");
  let descriptor: number;
  try {
    descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new BenchError("key_file_unsafe");
  }
  try {
    privateCredentialFile(descriptor, MAX_KEY_BYTES);
    verifyPrivateAccess(path);
    const key = readBounded(descriptor, MAX_KEY_BYTES).replace(/\r?\n$/u, "");
    if (!/^[\x21-\x7e]+$/u.test(key)) throw new BenchError("key_invalid");
    return key;
  } catch (error) {
    throw new BenchError(benchErrorCode(error, "key_file_unsafe"));
  } finally {
    closeSync(descriptor);
  }
}

/** A timeout that came after the response headers, so the provider's status is known. */
class TimeoutAfterStatus extends BenchError {
  readonly httpStatus: number;
  constructor(httpStatus: number) {
    super("call_timeout");
    this.httpStatus = httpStatus;
  }
}

function postJson(endpoint: URL, transport: LiquidTransport, key: string, payload: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let headerStatus: number | null = null;
    const finish = (error: BenchError | null, result?: { status: number; body: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error) { request?.destroy(); reject(error); } else resolve(result!);
    };
    const timer = setTimeout(() => finish(headerStatus === null ? new BenchError("call_timeout") : new TimeoutAfterStatus(headerStatus)), transport.timeoutMs);
    let request: ClientRequest | undefined;
    try {
      // agent: false gives a fresh agent with no inherited proxy; Node's request never follows redirects.
      request = transport.request(endpoint, {
        method: "POST", agent: false,
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
      }, response => {
        headerStatus = response.statusCode ?? null;
        const chunks: Buffer[] = [];
        let size = 0;
        response.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX_RESPONSE_BYTES) finish(new BenchError("response_too_large"));
          else chunks.push(chunk);
        });
        response.on("end", () => finish(null, { status: response.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
        response.on("error", () => finish(new BenchError("call_failed")));
      });
      request.on("error", () => finish(new BenchError("call_failed")));
      request.end(payload);
    } catch {
      finish(new BenchError("call_failed"));
    }
  });
}

function probability(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1 ? value : null;
}

/** The charge field is unprobed; a reply without `usage.cost` as a non-negative number counts as no cost data. */
function reportedCost(reply: unknown): number | null {
  const cost = (reply as { usage?: { cost?: unknown } } | null)?.usage?.cost;
  return typeof cost === "number" && Number.isFinite(cost) && cost >= 0 ? cost : null;
}

function decodeAnswer(reply: unknown): DecisionAnswer {
  const verdict = (reply as { answers?: { verdict?: Record<string, unknown> } } | null)?.answers?.verdict;
  const choice = verdict?.choice;
  if (typeof choice !== "string" || !(DECISIONS as readonly string[]).includes(choice)) throw new BenchError("answer_invalid");
  const probabilities: Partial<Record<Decision, number>> = {};
  const given = verdict?.probabilities;
  if (given && typeof given === "object") {
    for (const decision of DECISIONS) {
      const value = probability((given as Record<string, unknown>)[decision]);
      if (value !== null) probabilities[decision] = value;
    }
  }
  return {
    choice: choice as Decision, probabilities,
    blockProbability: probabilities.block ?? null, confidence: probability(verdict?.confidence),
  };
}

function liquidRequestBody(question: DecisionQuestion): string {
  return JSON.stringify({
    model: LIQUID_MODEL,
    state: question.state,
    questions: { verdict: {
      type: "choice", instructions: question.instructions, criteria: Object.fromEntries(DECISIONS.map(decision => [decision, null])),
    } },
  });
}

export function createLiquidAdapter(key: string, endpoint: URL, transport: LiquidTransport = defaultTransport): DecisionAdapter {
  return {
    name: "liquid-decisions",
    model: LIQUID_MODEL,
    settings: { timeoutMs: transport.timeoutMs },
    async decide(question) {
      let reply: { status: number; body: string };
      try {
        reply = await postJson(endpoint, transport, key, liquidRequestBody(question));
      } catch (error) {
        const httpStatus = error instanceof TimeoutAfterStatus ? error.httpStatus : null;
        return { costUsd: null, answer: null, failure: new BenchError(benchErrorCode(error, "call_failed")), httpStatus };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(reply.body);
      } catch {
        parsed = null;
      }
      const costUsd = reportedCost(parsed);
      if (reply.status < 200 || reply.status >= 300) return { costUsd, answer: null, failure: new BenchError("http_status"), httpStatus: reply.status };
      if (parsed === null) return { costUsd, answer: null, failure: new BenchError("response_invalid"), httpStatus: null };
      try {
        return { costUsd, answer: decodeAnswer(parsed), failure: null, httpStatus: null };
      } catch (error) {
        return { costUsd, answer: null, failure: new BenchError(benchErrorCode(error, "answer_invalid")), httpStatus: null };
      }
    },
  };
}
