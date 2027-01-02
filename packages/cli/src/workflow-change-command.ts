import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { workflowChangeRequestSchema, type WorkflowChangeRequestMessage } from "@cairn/contract";
import { CALLER_PANE_REFUSALS, callerPane, createPaneCheck, loadLanePlaneEndpoint, openPlaneConnectionWithRetry, PANE_CHECK_MILLISECONDS, sendAndWait, type PaneCheck } from "@cairn/host-service/plane-client";
import { readWorkflowCheckout, workflowChangeResultLines, WorkflowCheckoutError, workflowCheckoutLines } from "@cairn/host-service/workflow-change-checkout";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";

export const WORKFLOW_CHANGE_USAGE = [
  "  cairn workflow-change send --branch <name> --title <text> [--ticket <key>] [--reason <text>]",
  "  cairn workflow-change list",
  "  cairn workflow-change withdraw <id>",
  "  Hands a change under .github/workflows/ to Cairn. Nothing is sent to GitHub.",
].join("\n");

const HOST_MILLISECONDS = 10_000;
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

const UNCONFIRMED = "The host did not confirm; the same command is safe to run again";

type Io = Readonly<{
  environment: NodeJS.ProcessEnv;
  directory: string;
  print(line: string): void;
  warn(line: string): void;
  checkPane?: PaneCheck;
}>;
type Operation = WorkflowChangeRequestMessage["operation"];

/** A refusal that is already worded for the person. */
class Refused extends Error {}

/** Names the step and the elapsed time once a wait passes two seconds. */
async function step<Value>(name: string, io: Io, work: () => Promise<Value>): Promise<Value> {
  const started = admissionClock.now();
  const cancel = admissionClock.schedule(() => {
    io.warn(`cairn workflow-change: ${name} (${Math.floor((admissionClock.now() - started) / 1_000)}s)`);
  }, 2_000);
  try { return await work(); }
  finally { cancel(); }
}

function parsed(args: readonly string[]) {
  try {
    return parseArgs({ args: [...args], strict: true, allowPositionals: true, options: {
      branch: { type: "string" }, title: { type: "string" }, ticket: { type: "string" }, reason: { type: "string" },
    } });
  } catch (error) { throw new Refused(`${error instanceof Error ? error.message : String(error)}\n${WORKFLOW_CHANGE_USAGE}`, { cause: error }); }
}

async function operationOf(args: readonly string[], io: Io): Promise<Operation> {
  const [action, ...rest] = args;
  const { values, positionals } = parsed(rest);
  const flags = Object.keys(values).length;
  if (action === "list" && flags === 0 && positionals.length === 0) return { action };
  const [id] = positionals;
  if (action === "withdraw" && flags === 0 && id !== undefined && positionals.length === 1) return { action, id: id.toLowerCase() };
  const { branch, title, ticket, reason } = values;
  if (action !== "send" || positionals.length > 0 || branch === undefined || title === undefined) {
    throw new Refused(`usage:\n${WORKFLOW_CHANGE_USAGE}`);
  }
  const read = await step("Reading the checkout", io, () => readWorkflowCheckout({ directory: io.directory, branch, environment: io.environment }));
  for (const line of workflowCheckoutLines(read)) io.print(line);
  const { repository, head, files } = read;
  return { action, repository, branch, head, title, ticket, reason, files: [...files] };
}

async function ask(operation: Operation, paneId: string, io: Io): Promise<void> {
  const request = workflowChangeRequestSchema.safeParse({ type: "workflow-change.request", requestId: randomUUID(), paneId, operation });
  if (!request.success) throw new Refused("Give the change's ID as cairn workflow-change list shows it");
  const signal = AbortSignal.timeout(HOST_MILLISECONDS + PANE_CHECK_MILLISECONDS);
  const endpoint = await loadLanePlaneEndpoint(io.environment, signal, MAX_REPLY_BYTES);
  const connection = await openPlaneConnectionWithRetry(endpoint, signal);
  try {
    // Last before the send, because the pane can change hands while the connection opens.
    const refused = await (io.checkPane ?? createPaneCheck(io.environment))(paneId);
    if (refused !== undefined) throw new Refused(CALLER_PANE_REFUSALS[refused.refusal]);
    const reply = await sendAndWait(connection, request.data, signal).catch((error: unknown) => {
      throw operation.action === "list" ? error : new Refused(UNCONFIRMED, { cause: error });
    });
    if (reply.type === "error" && reply.code === "internal" && operation.action !== "list") throw new Refused(UNCONFIRMED);
    if (reply.type === "error") throw new Refused(reply.fieldPath === "type" ? "Update Cairn on the host to use this command" : reply.message);
    if (reply.type !== "workflow-change.result") throw new Refused("Unexpected reply from the host");
    if (reply.result.kind === "error") throw new Refused(reply.result.detail);
    for (const line of workflowChangeResultLines(reply.result)) io.print(line);
  } finally { connection.close("terminate"); }
}

export async function runWorkflowChangeCommand(args: readonly string[], io: Io): Promise<number> {
  if (args.length === 1 && args[0] === "--help") {
    io.print(WORKFLOW_CHANGE_USAGE);
    return 0;
  }
  const started = process.hrtime.bigint();
  let exitCode = 0;
  try {
    const caller = callerPane(io.environment);
    if ("refusal" in caller) throw new Refused(CALLER_PANE_REFUSALS[caller.refusal]);
    const operation = await operationOf(args, io);
    await step("Contacting the host", io, () => ask(operation, caller.paneId, io));
  } catch (error) {
    exitCode = 1;
    const worded = error instanceof Refused || error instanceof WorkflowCheckoutError;
    io.warn(`cairn workflow-change: ${worded ? error.message : `Could not finish: ${error instanceof Error ? error.message : String(error)}`}`);
  }
  await emitCommandRun("workflow-change", started, exitCode, io.environment);
  return exitCode;
}
