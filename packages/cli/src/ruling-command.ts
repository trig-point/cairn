import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  operatorRulingRequestSchema, quoted, receiptCheckWords, receiptSourceLines, type OperatorRulingRequestMessage, type OperatorRulingResultMessage,
} from "@cairn/contract";
import { holdsKey } from "@cairn/corpus-core/secret-shapes";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { loadLanePlaneEndpoint, openPlaneConnection, PlaneConnectionError, type OpenPlaneConnection, type PlaneConnection } from "@cairn/host-service/plane-client";

export const RULING_USAGE = [
  "  cairn ruling list [--json] [--include-ended] [--timeout-ms <n>]",
  "  cairn ruling (add | clear | retire | scope | import) --json [--timeout-ms <n>] < payload.json",
  "  Exit 2 invalid, 3 not configured, 4 host unreachable, 5 refused.",
].join("\n");

export const RULING_EXIT = { invalid: 2, "not-configured": 3, "host-unreachable": 4, refused: 5 } as const;
type RefusalCode = keyof typeof RULING_EXIT;
type Operation = OperatorRulingRequestMessage["operation"];
type Result = OperatorRulingResultMessage["result"];
type ListResult = Extract<Result, { kind: "list" }>;
type ListOperation = Extract<Operation, { action: "list" }>;
type Listed = ListResult["entries"][number];
type Check = NonNullable<Listed["receipts"]>["raw"];
const OPERATIONS = new Set(["list", "add", "clear", "retire", "scope", "import"]);
const DEFAULT_TIMEOUT_MILLISECONDS = 3_000;
const STDIN_LIMIT_BYTES = 1024 * 1024;
const MAX_PAYLOAD_BYTES = 4 * 1024 * 1024;
const PROGRESS_AFTER_MILLISECONDS = 2_000;

class RulingRefusal extends Error {
  readonly code: RefusalCode;
  readonly reason: string | undefined;
  constructor(code: RefusalCode, message: string, reason?: string) { super(message); this.code = code; this.reason = reason; }
}

export type RulingIo = Readonly<{
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  print: (text: string) => Promise<void>;
  warn: (line: string) => void;
  environment: NodeJS.ProcessEnv;
  open?: OpenPlaneConnection;
  loadEndpoint?: typeof loadLanePlaneEndpoint;
  clock?: Pick<AdmissionClock, "now" | "schedule">;
  deadline?: (milliseconds: number) => AbortSignal;
}>;

function readStdin(stream: RulingIo["stdin"], signal: AbortSignal): Promise<string> {
  if (stream.isTTY === true) return Promise.reject(new RulingRefusal("invalid", "Pipe the payload on stdin"));
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let length = 0;
    const settle = (error?: Error): void => {
      stream.off("data", onData); stream.off("end", onEnd); stream.off("error", onError); signal.removeEventListener("abort", onAbort);
      stream.pause();
      if (error !== undefined) { reject(error); return; }
      try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
      catch { reject(new RulingRefusal("invalid", "Payload must be UTF-8 text")); }
    };
    const onData = (chunk: Buffer | string): void => {
      const bytes = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
      length += bytes.length;
      if (length > STDIN_LIMIT_BYTES) { settle(new RulingRefusal("invalid", "Payload exceeds 1 MiB")); return; }
      chunks.push(bytes);
    };
    const onEnd = (): void => { settle(); };
    const onError = (): void => { settle(new RulingRefusal("invalid", "Could not read stdin")); };
    const onAbort = (): void => { settle(new RulingRefusal("invalid", "Timed out reading stdin")); };
    if (signal.aborted) { onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    stream.on("data", onData); stream.once("end", onEnd); stream.once("error", onError);
  });
}

type Command = Readonly<{ action: string; includeEnded: boolean; json: boolean; timeoutMilliseconds: number }>;

async function readOperation({ action, includeEnded, json }: Command, io: RulingIo, signal: AbortSignal): Promise<Operation> {
  // The texts are asked for only to be read: the JSON list is read at every prompt and stays small.
  if (action === "list") return { action, includeEnded, ...(json ? {} : { withTexts: true }) };
  if (includeEnded) throw new RulingRefusal("invalid", "--include-ended requires ruling list");
  let payload: unknown;
  try { payload = JSON.parse(await readStdin(io.stdin, signal)) as unknown; }
  catch (error) { throw error instanceof RulingRefusal ? error : new RulingRefusal("invalid", "Payload must be JSON"); }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload) || Object.hasOwn(payload, "action")) {
    throw new RulingRefusal("invalid", "Payload must be a JSON object of the operation's fields, without action");
  }
  return { ...payload, action } as Operation;
}

function parseCommand(args: readonly string[]): Command {
  const [action, ...rest] = args;
  let parsed;
  try {
    parsed = parseArgs({ args: rest, strict: true, options: {
      json: { type: "boolean" }, "include-ended": { type: "boolean" }, "timeout-ms": { type: "string" },
    } });
  } catch { throw new RulingRefusal("invalid", "Unknown or malformed option"); }
  const { values } = parsed;
  if (action === undefined || !OPERATIONS.has(action)) throw new RulingRefusal("invalid", "Unknown ruling operation");
  if (values.json !== true && action !== "list") throw new RulingRefusal("invalid", "--json is required");
  const timeoutText = values["timeout-ms"];
  const timeoutMilliseconds = timeoutText === undefined ? DEFAULT_TIMEOUT_MILLISECONDS : Number(timeoutText);
  if (!/^[1-9][0-9]{0,5}$/u.test(timeoutText ?? "1") || timeoutMilliseconds > 600_000) {
    throw new RulingRefusal("invalid", "--timeout-ms must be an integer from 1 to 600000");
  }
  return { action, includeEnded: values["include-ended"] === true, json: values.json === true, timeoutMilliseconds };
}

function connectRefusal(error: unknown, signal: AbortSignal): RulingRefusal {
  if (signal.aborted) return new RulingRefusal("host-unreachable", "Timed out waiting for the host", "timeout");
  const status = error instanceof PlaneConnectionError && error.connectCause !== undefined && "status" in error.connectCause
    ? error.connectCause.status : undefined;
  if (status === 401 || status === 403) return new RulingRefusal("refused", "The host refused the lane credential", "unauthenticated");
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("plane refused the hello")) return new RulingRefusal("refused", message, "hello-refused");
  return new RulingRefusal("host-unreachable", message, "connect-failed");
}

async function exchange(connection: PlaneConnection, operation: Operation, signal: AbortSignal): Promise<Result> {
  const request: OperatorRulingRequestMessage = { type: "operator.ruling.request", requestId: randomUUID(), operation };
  const from = connection.history().length;
  try { connection.send(request); }
  catch (error) { throw new RulingRefusal("host-unreachable", signal.aborted ? "Timed out waiting for the host" : error instanceof Error ? error.message : String(error), signal.aborted ? "timeout" : "closed"); }
  const result = await connection.waitFor(message => {
    if (!("requestId" in message) || message.requestId !== request.requestId) return undefined;
    if (message.type === "error") throw new RulingRefusal("refused", message.message, message.code);
    return message.type === "operator.ruling.result" ? message.result : undefined;
  }, signal, from).catch((error: unknown) => {
    if (error instanceof RulingRefusal) throw error;
    // The host commits a mutation before it replies, so a sent change that gets no answer may have been applied.
    if (operation.action !== "list") throw new RulingRefusal("host-unreachable", "No answer after sending; the change may have been applied", "unconfirmed");
    if (signal.aborted) throw new RulingRefusal("host-unreachable", "Timed out waiting for the host", "timeout");
    throw new RulingRefusal("host-unreachable", error instanceof Error ? error.message : String(error), "closed");
  });
  if (result.kind !== "error") return result;
  if (result.code === "not-host") throw new RulingRefusal("not-configured", "The uplink does not reach the plane host", "not-host");
  throw new RulingRefusal("refused", result.detail ?? `The host refused the ruling ${operation.action}`, result.code);
}

/** Follows list pages on the same connection so the caller gets one revision's full list. */
async function listAll(connection: PlaneConnection, operation: ListOperation, signal: AbortSignal): Promise<Omit<ListResult, "nextOffset">> {
  let page = await exchange(connection, operation, signal) as ListResult;
  const { storeId, revision } = page;
  const entries = [...page.entries];
  while (page.nextOffset !== null) {
    page = await exchange(connection, { ...operation, cursor: { storeId, revision, offset: page.nextOffset } }, signal) as ListResult;
    if (page.storeId !== storeId || page.revision !== revision) throw new RulingRefusal("refused", "Rulings changed. Restart the list.", "conflict");
    entries.push(...page.entries);
  }
  return { kind: "list", storeId, revision, entries };
}

function untilAborted<Value>(work: Promise<Value>, signal: AbortSignal): Promise<Value> {
  return new Promise((resolve, reject) => {
    const onAbort = (): void => { reject(new RulingRefusal("host-unreachable", "Timed out waiting for the host", "timeout")); };
    if (signal.aborted) { work.catch(() => undefined); onAbort(); return; }
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(resolve, reject).finally(() => { signal.removeEventListener("abort", onAbort); });
  });
}

async function runRuling(command: Command, io: RulingIo): Promise<unknown> {
  const { timeoutMilliseconds } = command;
  const signal = (io.deadline ?? AbortSignal.timeout)(timeoutMilliseconds);
  const clock = io.clock ?? admissionClock;
  const started = clock.now();
  let step = "Reading stdin";
  const cancelProgress = clock.schedule(() => {
    io.warn(`cairn ruling: ${step} (${String(Math.floor((clock.now() - started) / 1_000))}s)`);
  }, PROGRESS_AFTER_MILLISECONDS);
  try { return await exchangeOperation(command, io, signal, next => { step = next; }); }
  finally { cancelProgress(); }
}

async function exchangeOperation(command: Command, io: RulingIo, signal: AbortSignal, enter: (step: string) => void): Promise<unknown> {
  const parsed = operatorRulingRequestSchema.safeParse({ type: "operator.ruling.request", requestId: "check",
    operation: await readOperation(command, io, signal) });
  if (!parsed.success) throw new RulingRefusal("invalid", "Payload does not match the ruling operation");
  const { operation } = parsed.data;
  enter("Loading the Cairn connection");
  const endpoint = await untilAborted((io.loadEndpoint ?? loadLanePlaneEndpoint)(io.environment, signal, MAX_PAYLOAD_BYTES), signal).catch((error: unknown) => {
    if (error instanceof RulingRefusal) throw error;
    throw new RulingRefusal("not-configured", "Could not load the Cairn connection", "connection-config");
  });
  enter("Contacting the host");
  // One attempt: a session hook falls back to its cache instead of waiting out a restarting plane.
  const connection = await (io.open ?? openPlaneConnection)(endpoint, signal).catch((error: unknown) => { throw connectRefusal(error, signal); });
  try {
    enter("Waiting for the host");
    return operation.action === "list" ? await listAll(connection, operation, signal) : await exchange(connection, operation, signal);
  } finally { connection.close("terminate"); }
}

function rulingText(text: string): string {
  return holdsKey(text) ? "withheld, it holds a key" : quoted(text);
}

function textLines(label: string, words: string | undefined, check: Check | undefined, rule?: string, missing = "none given"): string[] {
  const said = words === undefined ? missing : rulingText(words);
  // No ruling is checked again later, so it is never "not checked yet".
  const result = check === undefined || check.result === "not-checked" ? "not checked" : receiptCheckWords(check);
  return [`  ${label}: ${said}`, ...(rule === undefined ? [] : [`  Rule: ${rulingText(rule)}`]), `  Check: ${result}`,
    ...(check === undefined ? [] : receiptSourceLines(check))];
}

function entryLines({ entry, receipts, textsLeftOut }: Listed): string[] {
  const ended = entry.clearedAt !== undefined || entry.retired !== undefined;
  return [
    `${entry.id} (${entry.kind}${ended ? ", ended" : ""})`,
    ...(textsLeftOut === true ? ["  Messages left out: too long for one reply (cairn receipt check shows one)"] : []),
    ...textLines("Words", entry.raw.words ?? entry.raw.option, receipts?.raw, entry.rule),
    ...(entry.confirmed === undefined ? [] : textLines("Yes to the card", entry.confirmed.words, receipts?.confirmed)),
    ...(entry.earlierScopes ?? []).flatMap((earlier, index) => textLines("Earlier yes", earlier.confirmed.words, receipts?.earlier[index])),
    ...(ended ? textLines("Ended with", entry.retired?.words ?? receipts?.ended?.words, receipts?.ended, undefined,
      entry.clearedAt !== undefined && textsLeftOut === true ? "left out" : "not stored") : []),
  ];
}

function rulingLines({ entries }: Omit<ListResult, "nextOffset">): string {
  return entries.length === 0 ? "No rulings\n" : `${entries.map(listed => entryLines(listed).join("\n")).join("\n\n")}\n`;
}

export async function runRulingCommand(args: readonly string[], io: RulingIo): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    await io.print(`${RULING_USAGE}\n`);
    return 0;
  }
  let exitCode: number;
  let output: unknown;
  let command: Command | undefined;
  try {
    command = parseCommand(args);
    const result = await runRuling(command, io);
    if (command.action === "list" && !command.json) {
      await io.print(rulingLines(result as Omit<ListResult, "nextOffset">));
      return 0;
    }
    output = { ok: true, result };
    exitCode = 0;
  } catch (error) {
    const refusal = error instanceof RulingRefusal ? error : new RulingRefusal("host-unreachable", error instanceof Error ? error.message : String(error), "internal");
    output = { ok: false, code: refusal.code, ...(refusal.reason === undefined ? {} : { reason: refusal.reason }), message: refusal.message };
    exitCode = RULING_EXIT[refusal.code];
    io.warn(`cairn ruling: ${refusal.message}`);
  }
  // A plain list that failed prints nothing: the warning above says why.
  if (command?.action !== "list" || command.json) await io.print(`${JSON.stringify(output)}\n`);
  return exitCode;
}
