import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import { receiptCheckRequestSchema, receiptCheckWords, receiptSourceLines, RECEIPT_EXIT_CODES } from "@cairn/contract";
import { loadLanePlaneEndpoint, openPlaneConnection, sendAndWait } from "@cairn/host-service/plane-client";
import { step } from "./command-step.ts";
import { emitCommandRun } from "./command-telemetry.ts";

export const RECEIPT_USAGE = [
  "  cairn receipt check --words <text>|--words-file <path|-> (--message <id> | --ask <id>) [--json]",
  "  Says whether the operator wrote these words in that message or answer. Changes nothing.",
  `  Exit codes: ${RECEIPT_EXIT_CODES.found} found, ${RECEIPT_EXIT_CODES["not-in-words"]} words not in it, ${RECEIPT_EXIT_CODES.usage} wrong use,`,
  `      ${RECEIPT_EXIT_CODES["not-from-operator"]} not from the operator, ${RECEIPT_EXIT_CODES.unreadable} could not be read, ${RECEIPT_EXIT_CODES["not-checked"]} not checked yet,`,
  `      ${RECEIPT_EXIT_CODES.refused} refused, ${RECEIPT_EXIT_CODES.unreachable} host not reachable`,
].join("\n");

const HOST_MILLISECONDS = 5_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

type Io = Readonly<{
  environment: NodeJS.ProcessEnv;
  directory: string;
  print(line: string): void;
  warn(line: string): void;
  readInput?: () => Promise<string>;
}>;
type Question = Readonly<{ words: string; message?: string | undefined; ask?: string | undefined; json: boolean }>;

/** A refusal that is already worded for the person, with the exit code that stands for it. */
class Ended extends Error {
  readonly code: number;
  constructor(code: number, message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}
const usage = (cause?: unknown) => new Ended(RECEIPT_EXIT_CODES.usage, `usage:\n${RECEIPT_USAGE}`, { cause });

function parsed(args: readonly string[]) {
  const word = { type: "string" } as const;
  try {
    return parseArgs({ args: [...args], strict: true, allowPositionals: true,
      options: { words: word, "words-file": word, message: word, ask: word, json: { type: "boolean" } } });
  } catch (error) { throw usage(error); }
}

async function wordsFrom(file: string, io: Io): Promise<string> {
  try {
    const read = file === "-" ? await (io.readInput ?? (() => text(process.stdin)))() : await readFile(resolve(io.directory, file), "utf8");
    // The last line break belongs to the file, not to what was said.
    return read.replace(/\r?\n$/u, "");
  } catch (error) { throw new Ended(RECEIPT_EXIT_CODES.usage, "Could not read the words", { cause: error }); }
}

async function questionOf(args: readonly string[], io: Io): Promise<Question> {
  const { values, positionals } = parsed(args);
  const { words, "words-file": file, message, ask, json = false } = values;
  const oneSource = (message === undefined) !== (ask === undefined);
  const oneWords = (words === undefined) !== (file === undefined);
  if (positionals.join(" ") !== "check" || !oneSource || !oneWords) throw usage();
  return { words: words ?? await wordsFrom(file!, io), message, ask, json };
}

async function answerTo({ json, ...question }: Question, io: Io): Promise<number> {
  const request = receiptCheckRequestSchema.parse({ type: "receipt-check.request", requestId: randomUUID(), ...question });
  const signal = AbortSignal.timeout(HOST_MILLISECONDS);
  const connection = await openPlaneConnection(await loadLanePlaneEndpoint(io.environment, signal, MAX_REPLY_BYTES), signal);
  try {
    const reply = await sendAndWait(connection, request, signal);
    if (reply.type === "error") {
      const old = reply.code === "unknown-message-type" || reply.fieldPath === "type";
      throw new Ended(RECEIPT_EXIT_CODES.unreachable, old ? "Update Cairn on the host to use this command" : reply.message);
    }
    if (reply.type !== "receipt-check.result") throw new Ended(RECEIPT_EXIT_CODES.unreachable, "Unexpected reply from the host");
    const { result } = reply;
    if (result.kind === "error") {
      const code = result.code === "invalid" ? "usage" : result.code === "refused" ? "refused" : "unreachable";
      throw new Ended(RECEIPT_EXIT_CODES[code], result.detail);
    }
    if (json) io.print(JSON.stringify(result.check));
    else for (const line of [receiptCheckWords(result.check), ...receiptSourceLines(result.check)]) io.print(line);
    return RECEIPT_EXIT_CODES[result.check.result];
  } finally { connection.close("terminate"); }
}

export async function runReceiptCommand(args: readonly string[], io: Io): Promise<number> {
  if (args.includes("--help")) {
    io.print(RECEIPT_USAGE);
    return 0;
  }
  const started = process.hrtime.bigint();
  let exitCode: number;
  try {
    const question = await questionOf(args, io);
    exitCode = await step("Contacting the host", line => { io.warn(`cairn receipt: ${line}`); }, () => answerTo(question, io));
  } catch (error) {
    exitCode = error instanceof Ended ? error.code : RECEIPT_EXIT_CODES.unreachable;
    io.warn(`cairn receipt: ${error instanceof Ended ? error.message : `Host not reachable: ${error instanceof Error ? error.message : String(error)}`}`);
  }
  // A result that is not "found" is an answer, not a failed command.
  await emitCommandRun("receipt", started, exitCode === RECEIPT_EXIT_CODES.usage || exitCode === RECEIPT_EXIT_CODES.unreachable ? 1 : 0, io.environment);
  return exitCode;
}
