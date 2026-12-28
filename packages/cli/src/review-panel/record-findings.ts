import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { reportStoreError, runDecisionsInput } from "@cairn/contract/review-history-tools";
import { askHistory, sendPanelRun, type HistoryAsk } from "../review-request.ts";
import { storeWaitingRun } from "./stored-run.ts";

const ANSWER_LIMIT_MILLISECONDS = 30_000;
const usage = "usage: cairn review-panel record <run-id> --file <path> [--machine <id>]";

function readDecisions(file: string) {
  let value: unknown;
  try { value = JSON.parse(readFileSync(file, "utf8")); }
  catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error(`Nothing was recorded, ${file} needs a correction: ${error.message}`, { cause: error });
  }
  const parsed = runDecisionsInput.safeParse(value);
  if (parsed.success) return parsed.data;
  throw new Error(`Nothing was recorded, ${file} needs a correction: ${parsed.error.issues.map(({ path, message }) => `${path.join(".") || "file"}: ${message}`).join("; ")}`);
}

/** One call under one operation ID. A lost answer is asked for again, which writes nothing new. */
async function askTwice(ask: HistoryAsk, operation: Parameters<HistoryAsk>[0]) {
  const lost: unknown[] = [];
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const reply = await ask(operation, AbortSignal.timeout(ANSWER_LIMIT_MILLISECONDS));
      if (reply.kind === "fleet" && reply.result.outcome === "tool-result") return reply;
      const unconfirmed = reply.kind === "delivery-unconfirmed" || (reply.kind === "fleet" && reply.result.outcome === "delivery-unconfirmed");
      // After a lost answer, a host that can't be reached says nothing about the first call.
      if (!unconfirmed && lost.length === 0) return reply;
      lost.push(reply);
    } catch (error) { lost.push(error); }
  }
  throw new Error("The host did not confirm the record. Run the same command again", { cause: lost });
}

/** `cairn review-panel record <run-id> --file <path>`: sends what an agent decided, and prints the receipt and the count. */
export async function recordFindings(args: readonly string[], output: (text: string) => void, send = sendPanelRun, ask = askHistory): Promise<number> {
  const { values: { file, machine }, positionals: [runId, ...rest] } = parseArgs({ args: [...args], allowPositionals: true,
    options: { file: { type: "string" }, machine: { type: "string" } } });
  if (!file || !runId || rest.length || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(runId)) throw new Error(usage);
  const decisions = readDecisions(file);
  if (machine === undefined) await storeWaitingRun(runId, send);
  const reply = await askTwice(ask, { name: "review_findings_record", operationId: randomUUID(),
    arguments: { ...decisions, runId, ...(machine !== undefined && { machine }) } });
  if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result") {
    throw new Error(`Nothing was recorded: ${JSON.stringify(reply.kind === "fleet" ? reply.result : reply)}`);
  }
  const { isError, content } = reply.result.result;
  const body = content[0]?.text;
  if (typeof body !== "string") throw new Error("The host's answer could not be read. Run the same command again");
  if (isError !== true) {
    output(body);
    return 0;
  }
  const refusal = reportStoreError.safeParse(JSON.parse(body));
  throw new Error(`Nothing was recorded: ${refusal.success ? refusal.data.message : body}`);
}
