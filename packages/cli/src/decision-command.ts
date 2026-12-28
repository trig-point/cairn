import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { text } from "node:stream/consumers";
import { parseArgs } from "node:util";
import {
  designDecisionRequestSchema, designDecisionResultLines, designDecisionTickets, readDesignDecisionDraft, readDesignDecisionPivot,
  type DesignDecisionPivotFields, type DesignDecisionRequestMessage,
} from "@cairn/contract";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnection, PANE_CHECK_MILLISECONDS, sendAndWait, type PaneCheck } from "@cairn/host-service/plane-client";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";

export const DECISION_USAGE = [
  "  cairn decision add --words <text>|--words-file <path|-> --said <time> --covers <sentence> --proof <sentence>",
  "      --message <id> --machine <name> | --ask <id> | --no-message-id <reason> --conversation <name>",
  "      [--ticket <key>]... [--different]",
  "  cairn decision build <id> <ticket>...",
  "  cairn decision pivot <id> --tried <text> --showed <text> --evidence <link> --instead <text>",
  "      --covers <sentence> --proof <sentence> [--ticket <key>]... | --end",
  "  cairn decision pivot <id>, with the new --words, --said and receipt of add in place of the four parts",
  "  A pivot asks the operator. The decision stays in force until the answer.",
  "  cairn decision list [--json] [--offset <n>]",
  "  Records a design decision of the operator. An agent cannot change or remove an entry; only the operator's answer does.",
].join("\n");

const HOST_MILLISECONDS = 30_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

type Io = Readonly<{
  environment: NodeJS.ProcessEnv;
  directory: string;
  print(line: string): void;
  warn(line: string): void;
  readInput?: () => Promise<string>;
  checkPane?: PaneCheck;
}>;
type Operation = Omit<DesignDecisionRequestMessage, "type" | "requestId" | "paneId">;

/** A refusal that is already worded for the person. */
class Refused extends Error {}

/** Names the step and the elapsed time once a wait passes two seconds. */
async function step<Value>(name: string, io: Io, work: () => Promise<Value>): Promise<Value> {
  const started = admissionClock.now();
  const cancel = admissionClock.schedule(() => {
    io.warn(`cairn decision: ${name} (${Math.floor((admissionClock.now() - started) / 1_000)}s)`);
  }, 2_000);
  try { return await work(); }
  finally { cancel(); }
}

function parsed(args: readonly string[]) {
  const word = { type: "string" } as const;
  try {
    return parseArgs({ args: [...args], strict: true, allowPositionals: true, options: {
      words: word, "words-file": word, said: word, covers: word, proof: word, message: word, machine: word, ask: word,
      "no-message-id": word, conversation: word, ticket: { type: "string", multiple: true }, different: { type: "boolean" },
      json: { type: "boolean" }, offset: word, tried: word, showed: word, evidence: word, instead: word, end: { type: "boolean" },
    } });
  } catch (error) { throw new Refused(`${error instanceof Error ? error.message : String(error)}\n${DECISION_USAGE}`, { cause: error }); }
}

const usage = () => new Refused(`usage:\n${DECISION_USAGE}`);

async function wordsFrom(file: string, io: Io): Promise<string> {
  try {
    const read = file === "-" ? await (io.readInput ?? (() => text(process.stdin)))() : await readFile(resolve(io.directory, file), "utf8");
    // The last line break belongs to the file, not to what was said.
    return read.replace(/\r?\n$/u, "");
  } catch (error) { throw new Refused("Could not read the words", { cause: error }); }
}

function pivotOperation([id, ...more]: readonly string[], fields: DesignDecisionPivotFields, different: boolean | undefined): Operation {
  if (id === undefined || more.length > 0 || different !== undefined) throw usage();
  const sent = { ...fields, id: id.toLowerCase() };
  const read = readDesignDecisionPivot(sent);
  if ("problem" in read) throw new Refused(read.problem);
  return { action: "pivot", ...sent, tickets: sent.tickets && [...sent.tickets] };
}

async function operationOf(args: readonly string[], io: Io): Promise<Readonly<{ operation: Operation; json: boolean }>> {
  const [action, ...rest] = args;
  const { values, positionals } = parsed(rest);
  const { json = false, offset, ...others } = values;
  if (action === "list") {
    if (positionals.length > 0 || Object.keys(others).length > 0 || (offset !== undefined && !/^\d{1,9}$/u.test(offset))) throw usage();
    return { operation: { action, offset: Number(offset ?? 0) }, json };
  }
  if (json || offset !== undefined) throw usage();
  if (action === "build") {
    const [id, ...tickets] = positionals;
    if (id === undefined || tickets.length === 0 || Object.keys(others).length > 0) throw usage();
    const asked = designDecisionTickets(tickets);
    if ("problem" in asked) throw new Refused(asked.problem);
    return { operation: { action, id: id.toLowerCase(), tickets: asked.keys }, json };
  }
  const { words, "words-file": file, said, "no-message-id": noMessageReason, ticket: tickets, different, tried, showed, evidence, instead, end, ...same } = others;
  if ((action !== "add" && action !== "pivot") || (words !== undefined && file !== undefined)) throw usage();
  const fields = { ...same, words: file === undefined ? words : await wordsFrom(file, io), saidAt: said, noMessageReason, tickets };
  const parts = { tried, showed, evidence, instead, end };
  if (action === "pivot") return { operation: pivotOperation(positionals, { ...fields, ...parts }, different), json };
  if (positionals.length > 0 || Object.values(parts).some((value) => value !== undefined)) throw usage();
  const given = readDesignDecisionDraft(fields);
  if ("problem" in given) throw new Refused(given.problem);
  return { operation: { action, ...fields, different }, json };
}

async function ask({ operation, json }: Awaited<ReturnType<typeof operationOf>>, paneId: string | undefined, io: Io): Promise<void> {
  const request = designDecisionRequestSchema.safeParse({ type: "design-decision.request", requestId: randomUUID(), paneId, ...operation });
  if (!request.success) throw new Refused("Give the decision's ID as cairn decision list shows it");
  // A second add with --different would make a second entry that nobody can remove.
  const unconfirmed = operation.different === true ? "The host did not confirm; wait ten seconds, then read cairn decision list before you add it again"
    : "The host did not confirm; the same command is safe to run again";
  const signal = AbortSignal.timeout(HOST_MILLISECONDS + PANE_CHECK_MILLISECONDS);
  const endpoint = await loadLanePlaneEndpoint(io.environment, signal, MAX_REPLY_BYTES);
  const connection = await openPlaneConnection(endpoint, signal);
  try {
    // Last before the send, because the pane can change hands while the connection opens.
    const refused = paneId === undefined ? undefined : await (io.checkPane ?? createPaneCheck(io.environment))(paneId);
    if (refused !== undefined) throw new Refused(CALLER_PANE_REFUSALS[refused.refusal]);
    const writes = operation.action !== "list";
    const reply = await sendAndWait(connection, request.data, signal).catch((error: unknown) => {
      throw writes ? new Refused(unconfirmed, { cause: error }) : error;
    });
    if (reply.type === "error" && reply.code === "internal" && writes) throw new Refused(unconfirmed);
    if (reply.type === "error") throw new Refused(reply.code === "unknown-message-type" || reply.fieldPath === "type" ? "Update Cairn on the host to use this command" : reply.message);
    if (reply.type !== "design-decision.result") throw new Refused("Unexpected reply from the host");
    const { result } = reply;
    if (result.kind === "error") throw new Refused(result.detail);
    if (json && result.kind === "list") io.print(JSON.stringify({ decisions: result.decisions, total: result.total, nextOffset: result.nextOffset ?? null }));
    else for (const line of designDecisionResultLines(result)) io.print(line);
  } finally { connection.close("terminate"); }
}

export async function runDecisionCommand(args: readonly string[], io: Io): Promise<number> {
  if (args.includes("--help")) {
    io.print(DECISION_USAGE);
    return 0;
  }
  const started = process.hrtime.bigint();
  let exitCode = 0;
  try {
    const asked = await operationOf(args, io);
    // Reading names no pane, so it works from any terminal.
    let paneId: string | undefined;
    if (asked.operation.action !== "list") {
      const caller = callerPane(io.environment);
      if ("refusal" in caller) throw new Refused(CALLER_PANE_REFUSALS[caller.refusal]);
      paneId = caller.paneId;
    }
    await step("Contacting the host", io, () => ask(asked, paneId, io));
  } catch (error) {
    exitCode = 1;
    io.warn(`cairn decision: ${error instanceof Refused ? error.message : `Could not finish: ${error instanceof Error ? error.message : String(error)}`}`);
  }
  await emitCommandRun("decision", started, exitCode, io.environment);
  return exitCode;
}
