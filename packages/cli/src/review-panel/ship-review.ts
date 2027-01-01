import { createHash } from "node:crypto";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { emitCommandRun } from "../command-telemetry.ts";
import { joinAloneSeats, runReviewPanelCommand } from "./command.ts";
import { parseReviewPanelOptions, requiredPromptFile, reviewHeadOption } from "./options.ts";
import { noReviewerVerdict, type PanelEnvelope } from "./panel-envelope.ts";
import { adaptReviewEnvelope } from "./review-adapter.ts";
import { readReviewRunManifest, resolveReviewRunsRoot } from "./run-state.ts";
import { readReviewConfig } from "@cairn/connector/review-seat-login";

const usage = [
  "cairn review-panel ship run --expected-head <sha> --request-id <id> --prompt-file <path> [review-panel options]",
  "cairn review-panel ship records --expected-head <sha> --round-key <key>",
].join("\n");

type PanelOptions = Exclude<ReturnType<typeof parseReviewPanelOptions>, "help">;
type PanelExecution = NonNullable<Parameters<typeof runReviewPanelCommand>[2]>;
type HistoryRoute = () => Promise<Parameters<typeof requestLocalReviewHistory>[0]>;

function jsonObject(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text);
  if (!object(parsed)) throw new Error("Expected a JSON object");
  return parsed;
}

function object(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSeat(path: string) {
  const entry = statSync(path);
  if (!entry.isFile() || entry.size > 1024 * 1024) throw new Error("Invalid seat artifact");
  const text = readFileSync(path, "utf8");
  if (Buffer.byteLength(text) > 1024 * 1024) throw new Error("Seat artifact exceeds 1 MiB");
  return jsonObject(text);
}

function readEvidence(envelope: Record<string, unknown>, options: PanelOptions, expectedHead: string, expectedStatus: "completed" | "failed", artifactRoot?: string) {
  const root = artifactRoot ?? resolveReviewRunsRoot();
  if (envelope.headSha !== expectedHead || envelope.treeClean !== true) {
    throw new Error("Review evidence does not cover the requested clean head");
  }
  const runDir = join(root, options.requestId);
  const sidecarDir = join(artifactRoot ?? options.sidecarDir ?? root, options.requestId);
  const read = readReviewRunManifest(runDir);
  if (read.kind !== "ok") throw new Error(read.message);
  const { manifest } = read;
  const seats = options.panel !== "auto" ? options.seats.map(seat => seat.id)
    : manifest.mode === undefined && manifest.panelChoice?.panel === "quick" ? manifest.selectedSeatIds : envelope.selectedSeatIds;
  if (!Array.isArray(seats) || !seats.every((seat): seat is string => typeof seat === "string" && /^[a-z0-9][a-z0-9._-]*$/iu.test(seat))) {
    throw new Error("Invalid reviewer IDs in the panel result");
  }
  if (manifest.mode !== undefined || manifest.status !== expectedStatus || manifest.runId !== options.requestId ||
    manifest.repo !== realpathSync.native(options.repo) || manifest.targetBranch !== options.targetBranch ||
    manifest.baseRemote !== options.baseRemote || (manifest.sidecarDir ?? runDir) !== sidecarDir ||
    manifest.expectedSeats !== seats.length || !isDeepStrictEqual(manifest.selectedSeatIds, seats)) {
    throw new Error("Run manifest does not match the requested review");
  }
  return { manifest, runDir, sidecarDir, seats };
}

/** `answer` runs as soon as the panel's result is out, before the run is sent to the store. */
async function runReview(args: string[], execution: PanelExecution, answer: (settle: () => object & { ok: boolean }) => void) {
  const parsed = parseReviewPanelOptions(args);
  if (parsed === "help") throw new Error("Use ship --help for adapter options");
  requiredPromptFile(parsed);
  const options = parsed.panel ? parsed : joinAloneSeats(parsed, readReviewConfig());
  const expectedHead = reviewHeadOption(options.expectedHead);
  const outputs: string[] = [];
  let answered = false;
  let refusal: string | undefined;
  const settle = (exit: number) => {
    answered = true;
    answer(() => {
      if (refusal !== undefined) throw new Error(refusal);
      return readResult(exit, outputs, options, expectedHead, execution.artifactRoot);
    });
  };
  const exit = await runReviewPanelCommand(args, text => outputs.push(text),
    { ...execution, beforeDelivery: settle, onRefusal: line => { refusal = line; } });
  if (!answered) settle(exit);
}

function readResult(exit: number, outputs: string[], options: PanelOptions, expectedHead: string, artifactRoot: string | undefined) {
  const incomplete = "Review panel did not complete with one result";
  if ((exit !== 0 && exit !== 2) || outputs.length !== 1) throw new Error(incomplete);
  const raw = outputs[0]!;
  const envelope = jsonObject(raw);
  const failed = exit === 2;
  if (failed && (envelope.panelStatus !== "failed" || envelope.stopReason !== undefined ||
    !Array.isArray(envelope.sidecarErrors) || envelope.sidecarErrors.length !== 0)) throw new Error(incomplete);
  if (options.panel && envelope.panelStatus === "not-needed") {
    if (envelope.headSha !== expectedHead || envelope.runId !== options.requestId) throw new Error("The no-panel result does not cover the requested run and head");
    return { ok: true, kind: "no-panel", envelope };
  }
  const { manifest, runDir, sidecarDir, seats } = readEvidence(envelope, options, expectedHead, failed ? "failed" : "completed", artifactRoot);
  if (envelope.sidecarRunDir !== sidecarDir || envelope.targetBranch !== options.targetBranch ||
    envelope.baseRef !== `refs/remotes/${options.baseRemote}/${options.targetBranch}` ||
    envelope.expectedSeats !== seats.length || !isDeepStrictEqual(envelope.selectedSeatIds, seats)) {
    throw new Error("Review envelope does not match the requested run");
  }
  const sidecars = seats.map(seat => readSeat(join(sidecarDir, `${encodeURIComponent(seat)}.json`)));
  if (!isDeepStrictEqual(envelope.seats, sidecars)) throw new Error("Review sidecars differ from the panel result");
  const transcripts = Object.fromEntries(sidecars.map((seat, index) => {
    const outcome = seat.outcome;
    return [seats[index]!, object(outcome) && typeof outcome.text === "string" ? outcome.text : ""];
  }));
  const adapted = adaptReviewEnvelope(envelope, transcripts);
  if (failed && (!adapted.ok || adapted.value.inventory.reviewed.length > 0)) throw new Error(incomplete);
  return adapted.ok
    ? { ok: !failed, kind: "review", ...(failed && { reason: noReviewerVerdict }), runDir, envelope: envelope as unknown as PanelEnvelope,
      envelopeHash: createHash("sha256").update(raw).digest("hex"), manifest, transcripts, adapted: adapted.value }
    : { ok: false, kind: "review-refused", rejection: adapted.rejection };
}

function parseRoundKey(value: string | undefined, expectedHead: string): string {
  if (!value?.trim()) throw new Error("--round-key is required");
  const key: unknown = JSON.parse(value);
  if (!Array.isArray(key) || key.length !== 3 || !key.every(part => typeof part === "string" && part.trim()) ||
    key[2] !== expectedHead) throw new Error("Round key does not cover the requested head");
  return JSON.stringify(key);
}

export async function configuredHistory(): ReturnType<HistoryRoute> {
  const config = await loadConfig();
  if (config.connector === undefined) throw new Error("Connector is not configured");
  return { stateRoot: config.connector.paths.stateRoot, credentialPath: config.connector.uplink.credentialPath };
}

async function readRecords(args: string[], route: HistoryRoute, signal: AbortSignal | undefined) {
  const { values } = parseArgs({ args, options: { "round-key": { type: "string" }, "expected-head": { type: "string" } } });
  const expectedHead = reviewHeadOption(values["expected-head"]);
  const roundKey = parseRoundKey(values["round-key"], expectedHead);
  const began = performance.now();
  const progress = setInterval(() => process.stderr.write(
    `Reading review records, ${Math.floor((performance.now() - began) / 1_000)}s elapsed\n`,
  ), 2_000).unref();
  try {
    const reply = await requestLocalReviewHistory(await route(), { name: "review_query", arguments: { roundKey } }, signal);
    if (reply.kind !== "fleet" || reply.result.outcome !== "tool-result" || reply.result.result.isError) {
      return { ok: false, kind: "history-refused", reply };
    }
    const { content } = reply.result.result;
    const text = content[0]?.text;
    if (content.length !== 1 || content[0]?.type !== "text" || typeof text !== "string") {
      throw new Error("Expected one review history result");
    }
    const records: unknown = JSON.parse(text);
    if (!Array.isArray(records) || !records.every(record => object(record) &&
      record.roundKey === roundKey && record.targetRef === expectedHead)) {
      throw new Error("Review records do not cover the requested round and head");
    }
    if (records.length === 0) return { ok: false, kind: "history-missing", roundKey };
    return { ok: true, kind: "records", records };
  } finally { clearInterval(progress); }
}

export async function runShipReviewCommand(args: string[],
  output: (line: string) => void = line => process.stdout.write(`${line}\n`),
  execution: PanelExecution & { historyRoute?: HistoryRoute } = {},
): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 2;
  const refuse = (error: unknown) => output(JSON.stringify({ ok: false, kind: "ship-review-refused",
    reason: error instanceof Error ? error.message : "Ship review failed" }));
  const answer = (settle: () => object & { ok: boolean }) => {
    try {
      const result = settle();
      output(JSON.stringify(result));
      if (result.ok) exitCode = 0;
    } catch (error) { refuse(error); }
  };
  try {
    const [verb, ...options] = args;
    if (verb === "--help" && options.length === 0) { output(usage); exitCode = 0; return exitCode; }
    if (verb === "run") await runReview(options, execution, answer);
    else if (verb === "records") {
      const records = await readRecords(options, execution.historyRoute ?? configuredHistory, execution.signal);
      answer(() => records);
    } else throw new Error("Expected ship run or ship records. See ship --help.");
  } catch (error: unknown) {
    refuse(error);
  } finally { await emitCommandRun("review-panel-ship", started, exitCode, process.env); }
  return exitCode;
}
