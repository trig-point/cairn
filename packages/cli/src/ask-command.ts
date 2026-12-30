import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import {
  REVIEW_ROUND_DEADLINE_MS, operatorAskRequestSchema, type AskOperation, type AskResult, type ErrorMessage,
} from "@cairn/contract";
import { ASK_COMMAND_DEADLINE_MILLISECONDS } from "@cairn/contract/connect-retry";
import { normalizeTicketKey } from "@cairn/contract/tracked-work";
import { admissionClock } from "./admission-probe.ts";
import { ASK_RECEIPT_EXIT, ASK_RECEIPT_WRITE_FAILED, askReceiptDirectory, paneFolderName, parseSince, probeReceiptDirectory, readAskReceipts, writeAskReceipt } from "./ask-receipts.ts";
import { readBody } from "./body-file.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnectionWithRetry, type PaneCheck, type PlaneRetryOptions } from "@cairn/host-service/plane-client";

export const ASK_USAGE = [
  "  cairn ask post --crew <crew> --title <title> --body-file <path> [--pane <name-or-id>] [--ticket <KEY>] [--option <label>...] [--id <uuid>]",
  "  Answers go to --pane, or to HERDR_PANE_ID once Cairn confirms it (unconfirmed HERDR_PANE_ID fails). Outside a Claude background session, with neither --pane nor a nonblank HERDR_PANE_ID, the ask only alerts you.",
  "  cairn ask post --file <path> [--pane <name-or-id>] [--ticket <KEY>]",
  "  --file is a JSON file with crew, title, options, body and id. It replaces --crew, --title, --option, --body-file and --id.",
  "  --ticket names the Linear ticket the ask is about, so Tracked work shows it.",
  "  Review asks take --review-round <owner/repo>#<pr>:<round> and three --review-answer flags in gate order.",
  "  --command-file <path> --machine <node> --folder <path> adds one command that the operator can run once.",
  "  A push with the operator's login names the primary checkout, not a lane's worktree: a worktree still sends its Git traffic to the relay.",
  "  A file that the command runs can change after the post.",
  "  On Windows, exit loses the exit code. Programs that the command starts end with the terminal.",
  "  From Git Bash, set MSYS_NO_PATHCONV=1 for a folder on a Mac.",
  "  cairn ask update <id> --body-file <path>",
  "  cairn ask withdraw <id>",
  "  cairn ask get <id> [--delivery]",
  "  cairn ask receipt --pane <pane-id> --since <iso-or-epoch-ms> [--json]",
  "  Reads local receipts that post and update write for a delivery pane. Never contacts the host.",
  "  Exit 0 found, 10 none, 11 cannot read, 2 usage. Receipts live in CAIRN_ASK_RECEIPT_DIR when set.",
].join("\n");

export const ANSWER_USAGE = [
  "  cairn answer post --crew <crew> --title <title> --question <text> --body-file <path> [--id <uuid>]",
  "  cairn answer get <id>",
].join("\n");

type LaneOperation = Exclude<AskOperation, { action: "answer" | "list" | "retry" | "open-answer" | "list-answers" }>;

function normalizeAskId(id: string): string {
  return id.toLowerCase();
}

function reviewPostFields(scope: string | undefined, reviewAnswers: string[] | undefined):
  Pick<Extract<AskOperation, { action: "post" }>, "reviewRound" | "reviewAnswers"> {
  if (scope === undefined && reviewAnswers === undefined) return {};
  if (scope === undefined) throw new Error("--review-round is required for review answers");
  if (reviewAnswers?.length !== 3 || reviewAnswers.some(answer => answer.trim() === "")) throw new Error("Provide three --review-answer values");
  const [, repository, prText, roundText] = /^([a-z0-9](?:[a-z0-9]|-(?=[a-z0-9])){0,38}\/[a-z0-9_.-]{1,100})#([1-9][0-9]*):([1-9][0-9]*)$/iu.exec(scope) ?? [];
  const pr = Number(prText);
  const round = Number(roundText);
  if (repository === undefined || !Number.isSafeInteger(pr) || !Number.isSafeInteger(round) || round < 2) throw new Error("Invalid --review-round");
  return { reviewRound: { repository: repository.toLowerCase(), pr, round }, reviewAnswers };
}

/** The post's ticket field: the key trimmed and uppercased once, nothing when the flag is absent. */
function ticketField(raw: string | undefined): Pick<Extract<AskOperation, { action: "post" }>, "ticket"> {
  if (raw === undefined) return {};
  const ticket = normalizeTicketKey(raw);
  if (ticket === undefined) throw new Error("Invalid --ticket: expected a Linear key like CAI-123");
  return { ticket };
}

type CommandFlags = { "command-file"?: string | undefined; machine?: string | undefined; folder?: string | undefined };

async function commandField(flags: CommandFlags, review: boolean): Promise<Pick<Extract<AskOperation, { action: "post" }>, "command">> {
  const { "command-file": file, machine, folder } = flags;
  if (file === undefined && machine === undefined && folder === undefined) return {};
  if (!file || !machine || !folder) throw new Error("--command-file, --machine and --folder go together");
  if (review) throw new Error("A review ask cannot hold a command");
  const text = (await readBody(file, "Command file")).replace(/\r?\n$/u, "");
  if (text.includes("\r")) throw new Error("Save the command file with LF line endings");
  if (text.includes("\n")) throw new Error("The command file must hold one line");
  if (text.trim() === "") throw new Error("The command file is empty");
  return { command: { nodeId: machine, folder, text } };
}

type AskText = Readonly<{ crew: string; title: string; options: string[]; body: string; id: string }>;
const ASK_FILE_FIELDS = ["crew", "title", "options", "body", "id"];

/** `--file`: the question's text comes from a file, so none of it passes through a shell. */
async function readAskFile(path: string): Promise<AskText> {
  const text = await readBody(path, "Ask file");
  let parsed: unknown;
  try { parsed = JSON.parse(text); }
  catch (error) { throw new Error(`Ask file is not JSON: ${(error as Error).message}`, { cause: error }); }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("Ask file must hold a JSON object");
  const unknown = Object.keys(parsed).find(key => !ASK_FILE_FIELDS.includes(key));
  if (unknown !== undefined) throw new Error(`Ask file has an unknown field: ${unknown}`);
  const { id, options = [] } = parsed as Partial<AskText>;
  if (typeof id !== "string") throw new Error("Invalid id: expected a UUID");
  // The rest is checked by the request schema, like the same values from flags.
  return { ...parsed as AskText, id, options };
}

type AskTextFlags = { "body-file"?: string | undefined; crew?: string | undefined; title?: string | undefined; option?: string[] | undefined; id?: string | undefined; file?: string | undefined };

async function postText({ "body-file": bodyFile, crew, title, option, id, file }: AskTextFlags): Promise<AskText | undefined> {
  if (file !== undefined) return readAskFile(file);
  if (!bodyFile || !crew || !title) return undefined;
  return { crew, title, options: option ?? [], body: await readBody(bodyFile), id: id ?? randomUUID() };
}

/** The session's own pane, only once Herdr confirms it: a shared agent server hands out another session's pane. */
async function inheritedPane(checkPane: PaneCheck, progress: ProgressContext["progress"]): Promise<string | undefined> {
  const caller = callerPane(process.env);
  if ("refusal" in caller) {
    if (caller.refusal === "no-pane-id") return undefined;
    throw new Error(CALLER_PANE_REFUSALS[caller.refusal]);
  }
  const refused = await installWait({ progress, elapsed: true }, "checking the pane", admissionClock, () => checkPane(caller.paneId));
  if (refused === undefined) return caller.paneId;
  throw new Error(`${CALLER_PANE_REFUSALS[refused.refusal]}${"cause" in refused ? ` (${refused.cause})` : ""}`);
}

type UpdateFlags = AskTextFlags & CommandFlags & { "review-round"?: string | undefined; "review-answer"?: string[] | undefined; ticket?: string | undefined; pane?: string | undefined };

async function updateOperation(values: UpdateFlags, positionals: readonly string[]): Promise<LaneOperation | undefined> {
  const { "body-file": bodyFile, crew, title, option, id, pane } = values;
  if (values["review-round"] !== undefined || values["review-answer"] !== undefined) throw new Error("Review options require ask post");
  if (values.ticket !== undefined) throw new Error("--ticket requires ask post");
  if ((values["command-file"] ?? values.machine ?? values.folder) !== undefined) throw new Error("--command-file requires ask post");
  const [askId] = positionals;
  if (!bodyFile || positionals.length !== 1 || !askId || [crew, title, option, id, pane].some(value => value !== undefined)) return undefined;
  return { action: "update", id: normalizeAskId(askId), body: await readBody(bodyFile) };
}

async function readOperation(args: readonly string[], checkPane: PaneCheck, progress: ProgressContext["progress"]): Promise<LaneOperation | undefined> {
  const [action, ...rest] = args;
  if (action === "get" || action === "withdraw") {
    const [id] = rest;
    const supported = rest.length === 1 || (action === "get" && rest.length === 2 && rest[1] === "--delivery");
    return id && supported ? { action, id: normalizeAskId(id) } : undefined;
  }
  if (action !== "post" && action !== "update") return undefined;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    "review-round": { type: "string" }, "review-answer": { type: "string", multiple: true },
    "body-file": { type: "string" }, crew: { type: "string" }, title: { type: "string" }, option: { type: "string", multiple: true }, id: { type: "string" }, pane: { type: "string" },
    ticket: { type: "string" }, "command-file": { type: "string" }, machine: { type: "string" }, folder: { type: "string" }, file: { type: "string" },
  } });
  const { "body-file": bodyFile, crew, title, option, id, file, "review-round": scope, "review-answer": reviewAnswers } = values;
  if (file !== undefined && (action !== "post" || [bodyFile, crew, title, option, id].some(value => value !== undefined))) {
    throw new Error("--file goes with ask post, without --crew, --title, --option, --body-file and --id");
  }
  if (!bodyFile && file === undefined) return undefined;
  if (action === "update") return updateOperation(values, positionals);
  const review = reviewPostFields(scope, reviewAnswers);
  const ticket = ticketField(values.ticket);
  const text = positionals.length === 0 ? await postText(values) : undefined;
  if (text === undefined) return undefined;
  const command = await commandField(values, scope !== undefined);
  const pane = values.pane === undefined ? await inheritedPane(checkPane, progress) : values.pane.trim();
  return { action, ...text, id: normalizeAskId(text.id), pane, ...ticket, ...review, ...command };
}

async function readAnswerOperation(args: readonly string[]): Promise<LaneOperation | undefined> {
  const [action, ...rest] = args;
  if (action === "get") return rest.length === 1 && rest[0] ? { action: "get-answer", id: rest[0] } : undefined;
  if (action !== "post") return undefined;
  const { values, positionals } = parseArgs({ args: rest, allowPositionals: true, options: {
    "body-file": { type: "string" }, crew: { type: "string" }, title: { type: "string" }, question: { type: "string" }, id: { type: "string" },
  } });
  const { "body-file": bodyFile, crew, title, question, id } = values;
  if (positionals.length > 0 || !bodyFile || !crew || !title || !question) return undefined;
  const pane = process.env.HERDR_PANE_ID?.trim();
  return { action: "post-answer", id: id ?? randomUUID(), crew, title, question, body: await readBody(bodyFile), ...(pane ? { pane } : {}) };
}

function replyLine(action: AskOperation["action"], reply: Extract<AskResult, { kind: "detail" | "answer" }>, deliveryOnly: boolean): string {
  if (action === "post" || action === "post-answer") {
    if (reply.link === null) throw new Error(`${action === "post" ? "Ask" : "Answer"} link unavailable`);
    return reply.link;
  }
  if (reply.kind === "detail") {
    const { status, answer, decisionOutcome, command: posted, run, delivery, deliveryPane, deliveryAgent, deliveryReason, machine, createdAt, updatedAt } = reply.ask;
    return JSON.stringify(deliveryOnly
      ? { status, delivery: delivery ?? null, target: { machine, pane: deliveryPane ?? null, agent: deliveryAgent ?? null }, createdAt, updatedAt, deliveryReason }
      : { status, answer, ...(decisionOutcome === undefined ? {} : { decisionOutcome }),
        ...(posted === undefined ? {} : { command: { machine: posted.nodeId, folder: posted.folder, command: posted.text } }),
        ...(run === undefined ? {} : { run: { state: run.state, exitCode: run.exitCode } }) });
  }
  const { crew, title, question, body, readAt } = reply.answer;
  return JSON.stringify({ crew, title, question, body, readAt });
}

function askProgress(progress: ProgressContext["progress"], signal: AbortSignal, reviewPost: boolean): ProgressContext {
  return { progress, signal: reviewPost ? undefined : signal, elapsed: true, heartbeat: reviewPost };
}

/** `cairn ask receipt`: local disk only, so it opens no connection, reads no credential and sends no telemetry. */
async function runReceiptRead(args: readonly string[]): Promise<number> {
  let values: { pane?: string | undefined; since?: string | undefined; json?: boolean | undefined };
  try {
    ({ values } = parseArgs({ args: [...args], strict: true, options: { pane: { type: "string" }, since: { type: "string" }, json: { type: "boolean" } } }));
  } catch {
    values = {};
  }
  const pane = values.pane;
  const sinceMs = values.since === undefined ? undefined : parseSince(values.since);
  if (pane === undefined || paneFolderName(pane) === undefined || sinceMs === undefined) {
    console.error(ASK_USAGE);
    return ASK_RECEIPT_EXIT.usage;
  }
  let result: Awaited<ReturnType<typeof readAskReceipts>>;
  try {
    result = await readAskReceipts(askReceiptDirectory(process.env), pane, sinceMs);
  } catch (error) {
    result = { version: 1, status: "cannot-read", pane, sinceMs, receipts: [], error: error instanceof Error ? error.message : String(error) };
  }
  if (values.json === true) console.log(JSON.stringify(result));
  else if (result.status === "found") console.log(`${result.receipts.length} receipt${result.receipts.length === 1 ? "" : "s"} for ${pane}`);
  else if (result.status === "none") console.log(`No receipts for ${pane}`);
  else console.error(`cairn ask: cannot read receipts: ${result.error ?? "unknown error"}`);
  return result.status === "found" ? ASK_RECEIPT_EXIT.found : result.status === "none" ? ASK_RECEIPT_EXIT.none : ASK_RECEIPT_EXIT.cannotRead;
}

const UPGRADE_FOR_COMMAND = "Upgrade the plane host";

/** A host older than the field refuses it by name. */
const refusesCommand = ({ code, fieldPath, message }: ErrorMessage): boolean =>
  code === "validation-failed" && fieldPath === "operation" && message.includes('"command"');

function checkStoredCommand(operation: AskOperation, reply: Extract<AskResult, { kind: "detail" | "answer" }>): void {
  if (operation.action !== "post" || operation.command === undefined) return;
  const stored = reply.kind === "detail" ? reply.ask.command : undefined;
  if (stored === undefined) throw new Error(UPGRADE_FOR_COMMAND);
  const { nodeId, folder, text } = operation.command;
  if (stored.nodeId !== nodeId || stored.folder !== folder || stored.text !== text) throw new Error(`The host stored a different command in ask ${operation.id}`);
}

function reportDelivery(operation: AskOperation, reply: Extract<AskResult, { kind: "detail" | "answer" }>): void {
  if (operation.action !== "post" || reply.kind !== "detail" || reply.ask.status !== "open") return;
  console.error(reply.ask.deliveryPane === undefined
    ? `cairn ask: the answer will not be typed in. Read it with: cairn ask get ${reply.ask.id}`
    : `cairn ask: the answer may be typed into pane ${reply.ask.deliveryPane}. Check with: cairn ask get ${reply.ask.id}`);
}

async function checkReceiptDirectory(operation: AskOperation): Promise<void> {
  if (operation.action !== "update" && (operation.action !== "post" || operation.pane === undefined)) return;
  const problem = await probeReceiptDirectory(process.env);
  if (problem !== undefined) console.error(`cairn ask: receipt folder not writable: ${problem}`);
}

/** Records a host-confirmed open ask for its delivery pane. Never throws: the host already holds the ask. */
async function recordReceipt(action: AskOperation["action"], reply: Extract<AskResult, { kind: "detail" | "answer" }>): Promise<void> {
  if (action !== "post" && action !== "update") return;
  if (reply.kind !== "detail" || reply.ask.status !== "open") return;
  const { id, deliveryPane } = reply.ask;
  if (deliveryPane === undefined) {
    console.error("cairn ask: no local receipt written: alert-only ask (no delivery pane)");
    return;
  }
  try {
    await writeAskReceipt(askReceiptDirectory(process.env), action, id, deliveryPane);
  } catch (error) {
    console.error(`${ASK_RECEIPT_WRITE_FAILED} --id ${id}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

// The limits are the request schema's; these name them.
const ASK_FIELD_LIMITS = {
  title: "title must be one line of 1 to 120 characters",
  crew: "crew must be one line of 1 to 120 characters",
  options: "Choices: at most 12, each one line of 1 to 120 characters",
};

function printInvalidAsk(command: "ask" | "answer", usage: string, operation: AskOperation | undefined, invalidField: (field: string) => boolean, fromFile: boolean): void {
  const limited = Object.entries(ASK_FIELD_LIMITS).find(([field]) => invalidField(field));
  if (operation?.action === "post" && invalidField("id")) {
    console.error(`Invalid ${fromFile ? "id" : "--id"}: expected a UUID`);
  } else if (command === "ask" && limited !== undefined) {
    console.error(limited[1]);
  } else if (invalidField("text")) {
    console.error("Remove tabs and invisible characters from the command");
  } else if (invalidField("nodeId")) {
    console.error("Invalid --machine: expected a node ID");
  } else if (invalidField("folder")) {
    console.error("Invalid --folder");
  } else if (invalidField("body")) {
    console.error(`${command === "ask" ? "Ask" : "Answer"} body must contain 1 to 20,000 characters of text`);
  } else {
    console.error(usage);
  }
}

export async function runAskCommand(args: readonly string[], progress: ProgressContext["progress"], command: "ask" | "answer" = "ask",
  plane: Pick<PlaneRetryOptions, "clock" | "open"> & Readonly<{ checkPane?: PaneCheck }> = {}): Promise<number> {
  if (command === "ask" && args[0] === "receipt") return runReceiptRead(args.slice(1));
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let retryId: string | undefined;
  const fromFile = args.some(arg => arg === "--file" || arg.startsWith("--file="));
  try {
    const usage = command === "ask" ? ASK_USAGE : ANSWER_USAGE;
    if (args.length === 1 && args[0] === "--help") {
      console.log(usage);
      return exitCode = 0;
    }
    const { checkPane = createPaneCheck(process.env), ...connect } = plane;
    const operation = command === "ask" ? await readOperation(args, checkPane, progress) : await readAnswerOperation(args);
    const request = operatorAskRequestSchema.safeParse({ type: "operator.ask.request", requestId: randomUUID(), operation });
    if (!request.success) {
      printInvalidAsk(command, usage, operation, field => request.error.issues.some(issue => issue.path.includes(field)), fromFile);
      return exitCode = 2;
    }
    await checkReceiptDirectory(request.data.operation);
    const deliveryOnly = command === "ask" && args[0] === "get" && args[2] === "--delivery";
    const reviewPost = operation?.action === "post" && operation.reviewRound !== undefined;
    // The request keeps its 10 s after a restarting plane used the connect retry's budget.
    const signal = AbortSignal.timeout(ASK_COMMAND_DEADLINE_MILLISECONDS);
    const reply = await installWait(askProgress(progress, signal, reviewPost), "Contacting the host", admissionClock, async endLine => {
      const endpoint = await loadLanePlaneEndpoint(process.env, signal, 256 * 1024).catch(() => {
        throw new Error("Could not load the Cairn connection");
      });
      const connection = await openPlaneConnectionWithRetry(endpoint, signal, { clock: admissionClock, ...connect, report: line => {
        endLine();
        try { progress?.write(`${line}\n`); } catch { /* Progress is advisory. */ }
      } });
      try {
        const { operation } = request.data;
        if (operation.action === "post" || operation.action === "post-answer") retryId = operation.id;
        const replySignal = reviewPost ? AbortSignal.timeout(REVIEW_ROUND_DEADLINE_MS) : signal;
        const exchange = (frame: typeof request.data) => {
          const history = connection.history();
          connection.send(frame);
          return connection.waitFor(message => {
          if (!("requestId" in message) || message.requestId !== frame.requestId) return undefined;
          if (message.type === "error") {
            // The pane only finds the repository, so a host that refuses it still gets the answer.
            if (frame.operation.action === "post-answer" && frame.operation.pane !== undefined) return "refused-with-pane" as const;
            if (message.code !== "internal") retryId = undefined;
            if (request.data.operation.action === "post" && request.data.operation.pane === undefined &&
                message.code === "validation-failed" && message.message === "Posting pane required") {
              throw new Error("Upgrade the plane host to post alert-only asks");
            }
            throw new Error(refusesCommand(message) ? UPGRADE_FOR_COMMAND : message.message);
          }
          if (message.type === "operator.ask.result" && (message.result.kind === "detail" || message.result.kind === "answer")) return message.result;
          return undefined;
          }, replySignal, history.length);
        };
        let reply = await exchange(request.data);
        if (reply === "refused-with-pane" && operation.action === "post-answer") {
          const { pane, ...paneless } = operation;
          void pane;
          reply = await exchange({ ...request.data, operation: paneless });
        }
        // Unreachable: only a paned answer asks for the repost.
        if (reply === "refused-with-pane") throw new Error("Answer refused");
        return reply;
      } finally { connection.close("terminate"); }
    });
    retryId = undefined;
    checkStoredCommand(request.data.operation, reply);
    console.log(replyLine(request.data.operation.action, reply, deliveryOnly));
    reportDelivery(request.data.operation, reply);
    const posted = request.data.operation.action === "post" ? request.data.operation.command : undefined;
    if (posted !== undefined && reply.kind === "detail" && reply.folderUnchecked === true) console.error(`cairn ask: folder not checked on ${posted.nodeId}`);
    exitCode = 0;
    await recordReceipt(request.data.operation.action, reply);
    return exitCode;
  } catch (error) {
    console.error(`cairn ${command}: ${error instanceof Error ? error.message : String(error)}`);
    if (retryId !== undefined) console.error(fromFile ? "Post unconfirmed. Run the same command again." : `Post unconfirmed. Retry with the same input and --id ${retryId}.`);
    return exitCode;
  } finally { await emitCommandRun("ask-command.ts", started, exitCode, process.env); }
}
