import { createHash } from "node:crypto";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { requestLocalReviewHistory } from "@cairn/connector";
import { loadConfig } from "@cairn/contract/config";
import { emitCommandRun } from "../command-telemetry.ts";
import { joinAloneSeats, runReviewPanelCommand } from "./command.ts";
import { parseReviewPanelOptions, reviewHeadOption } from "./options.ts";
import { readPanelChoice } from "./panel-choice.ts";
import type { PanelEnvelope } from "./panel-envelope.ts";
import { adaptReviewEnvelope } from "./review-adapter.ts";
import { readReviewRunManifest, resolveReviewRunsRoot } from "./run-state.ts";
import { readReviewConfig } from "./seat-login.ts";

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

function readEvidence(raw: string, options: PanelOptions, expectedHead: string, artifactRoot?: string) {
  const root = artifactRoot ?? resolveReviewRunsRoot();
  const envelope = jsonObject(raw);
  if (envelope.headSha !== expectedHead || envelope.treeClean !== true) {
    throw new Error("Review evidence does not cover the requested clean head");
  }
  const runDir = join(root, options.requestId);
  const sidecarDir = join(artifactRoot ?? options.sidecarDir ?? root, options.requestId);
  const seats = options.panel === "auto" ? envelope.selectedSeatIds : options.seats.map(seat => seat.id);
  if (!Array.isArray(seats) || !seats.every((seat): seat is string => typeof seat === "string" && /^[a-z0-9][a-z0-9.-]*$/iu.test(seat))) {
    throw new Error("Invalid reviewer IDs in the panel result");
  }
  const read = readReviewRunManifest(runDir);
  if (read.kind !== "ok") throw new Error(read.message);
  const { manifest } = read;
  if (manifest.mode !== undefined || manifest.status !== "completed" || manifest.runId !== options.requestId ||
    manifest.repo !== realpathSync.native(options.repo) || manifest.targetBranch !== options.targetBranch ||
    manifest.baseRemote !== options.baseRemote || (manifest.sidecarDir ?? runDir) !== sidecarDir ||
    manifest.expectedSeats !== seats.length || !isDeepStrictEqual(manifest.selectedSeatIds, seats)) {
    throw new Error("Run manifest does not match the requested review");
  }
  return { envelope, manifest, runDir, sidecarDir, seats };
}

/** `answer` runs as soon as the panel's result is out, before the run is sent to the store. */
async function runReview(args: string[], execution: PanelExecution, answer: (settle: () => object & { ok: boolean }) => void) {
  const parsed = parseReviewPanelOptions(args);
  if (parsed === "help") throw new Error("Use ship --help for adapter options");
  const config = readReviewConfig();
  const expectedHead = reviewHeadOption(parsed.expectedHead);
  const outputs: string[] = [];
  let answered = false;
  const settle = (exit: number) => {
    answered = true;
    answer(() => {
      const choice = parsed.panel && readPanelChoice(parsed.requestId);
      if (choice?.panel === "none" && outputs[0] === choice.result) return noPanelResult(exit, outputs, choice.result, expectedHead);
      return readResult(exit, outputs, joinAloneSeats(parsed, config), expectedHead, execution.artifactRoot);
    });
  };
  const exit = await runReviewPanelCommand(args, text => outputs.push(text), { ...execution, beforeDelivery: settle });
  if (!answered) settle(exit);
}

/** No reviewer read the change, so this is no review: it has a kind of its own and no run folder. */
function noPanelResult(exit: number, outputs: string[], stored: string | undefined, expectedHead: string) {
  if (exit !== 0 || outputs.length !== 1 || stored === undefined || outputs[0] !== stored) throw new Error("Result differs from the stored choice of no panel");
  const envelope = jsonObject(stored);
  if (envelope.headSha !== expectedHead) throw new Error("The stored choice of no panel does not cover the requested head");
  return { ok: true, kind: "no-panel", envelope };
}

function readResult(exit: number, outputs: string[], options: PanelOptions, expectedHead: string, artifactRoot: string | undefined) {
  if (exit !== 0 || outputs.length !== 1) throw new Error("Review panel did not complete with one result");
  const raw = outputs[0]!;
  const { envelope, manifest, runDir, sidecarDir, seats } = readEvidence(
    raw, options, expectedHead, artifactRoot,
  );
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
  return adapted.ok
    ? { ok: true, kind: "review", runDir, envelope: envelope as unknown as PanelEnvelope,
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
