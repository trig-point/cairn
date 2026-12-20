import { createHash } from "node:crypto";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { BenchError, benchErrorCode } from "./bench-error.ts";
import { fitsCap, runBenchmark, PROBE_CALLS, type RunRecord } from "./benchmark-run.ts";
import { DECISIONS, readFrozenSet } from "./frozen-set.ts";
import {
  createLiquidAdapter, ENDPOINT_VARIABLE, KEY_PATH_VARIABLE, LIQUID_MODEL, readEndpoint, readKeyFile, type LiquidTransport,
} from "./liquid-adapter.ts";

const USAGE = [
  "usage: cairn-decision-benchmark probe --set <jsonl> --set-sha256 <hex> --bar <md> --out <json> [--endpoint <url>] [--key-file <path>]",
  "       cairn-decision-benchmark run --set <jsonl> --set-sha256 <hex> --bar <md> --out <json> --cap-usd <dollars>",
  "                                    --probe-record <json> [--endpoint <url>] [--key-file <path>]",
  `The endpoint may instead come from ${ENDPOINT_VARIABLE}, and the key file path from ${KEY_PATH_VARIABLE}.`,
].join("\n");

export type CommandIo = {
  env: NodeJS.ProcessEnv;
  stdout: (text: string) => void;
  stderr: (text: string) => void;
  transport?: LiquidTransport;
};

function readInput(path: string): Buffer {
  try {
    return readFileSync(path);
  } catch {
    throw new BenchError("input_unreadable");
  }
}

function writeRecordFile(path: string, record: RunRecord): void {
  const staging = `${path}.partial`;
  writeFileSync(staging, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  renameSync(staging, path);
}

/** The highest cost among a probe's decided rows, which must number PROBE_CALLS whatever the retries, for this model, set and bar. */
function probeCostPerCall(path: string, setSha256: string, barSha256: string): number {
  let probe: RunRecord;
  try {
    probe = JSON.parse(readFileSync(path, "utf8")) as RunRecord;
  } catch {
    throw new BenchError("probe_record_invalid");
  }
  const rows = Array.isArray(probe?.rows) ? probe.rows : [];
  const costs = rows.filter(row => (DECISIONS as readonly unknown[]).includes(row?.answer?.choice)).map(row => row?.costUsd);
  if (probe?.mode !== "probe" || costs.length !== PROBE_CALLS ||
      !costs.every(cost => typeof cost === "number" && Number.isFinite(cost) && cost >= 0)) {
    throw new BenchError("probe_record_invalid");
  }
  if (probe.setSha256 !== setSha256 || probe.barSha256 !== barSha256 || probe.adapter?.model !== LIQUID_MODEL) {
    throw new BenchError("probe_record_mismatch");
  }
  return Math.max(...(costs as number[]));
}

function summary(record: RunRecord): string {
  const reader = record.agreement?.readerLabel.byChoice;
  const his = record.agreement?.hisLabel.byChoice;
  return [
    `calls sent: ${record.callsSent}, known spend: $${record.spentUsd}, calls with unknown charge: ${record.callsChargeUnknown}`,
    `calls retried: ${record.callsRetried}, rows failed: ${record.rowsFailed}`,
    `stopped: ${record.stopped ? `${record.stopped.code} at ${record.stopped.id ?? "start"}` : "no"}`,
    reader ? `reader_label (one reader's class, not the operator's): ${reader.agree} of ${reader.eligible} agree` : "",
    his ? `his_label: ${his.agree} of ${his.eligible} agree` : "",
  ].filter(Boolean).join("\n") + "\n";
}

/** Runs the benchmark command; returns the exit code. Output carries only fixed codes and validated fields. */
export async function runCommand(argv: string[], io: CommandIo): Promise<number> {
  try {
    const { positionals, values } = parseArgs({
      args: argv, allowPositionals: true, strict: true,
      options: {
        "set": { type: "string" }, "set-sha256": { type: "string" }, "bar": { type: "string" }, "out": { type: "string" },
        "endpoint": { type: "string" }, "key-file": { type: "string" }, "cap-usd": { type: "string" }, "probe-record": { type: "string" },
      },
    });
    const mode = positionals[0];
    if ((mode !== "probe" && mode !== "run") || positionals.length !== 1 || !values.set || !values["set-sha256"] ||
        !values.bar || !values.out || (mode === "run" && (!values["cap-usd"] || !values["probe-record"]))) {
      io.stderr(`${USAGE}\n`);
      return 2;
    }
    const set = readFrozenSet(readInput(values.set), values["set-sha256"]);
    const barBytes = readInput(values.bar);
    if (barBytes.toString("utf8").trim() === "") throw new BenchError("bar_empty");
    const bar = { text: barBytes.toString("utf8"), sha256: createHash("sha256").update(barBytes).digest("hex") };
    let capUsd: number | null = null;
    let perCallEstimateUsd: number | null = null;
    if (mode === "run") {
      capUsd = Number(values["cap-usd"]);
      if (!Number.isFinite(capUsd) || capUsd <= 0) throw new BenchError("usage");
      perCallEstimateUsd = probeCostPerCall(values["probe-record"]!, set.sha256, bar.sha256);
      if (!fitsCap(0, set.items.length, perCallEstimateUsd, capUsd)) throw new BenchError("cap_exceeded_estimate");
    }
    const endpoint = readEndpoint(values.endpoint ?? io.env[ENDPOINT_VARIABLE]);
    const adapter = createLiquidAdapter(readKeyFile(values["key-file"] ?? io.env[KEY_PATH_VARIABLE]), endpoint, io.transport);
    io.stdout(`${set.items.length} distinct findings from ${set.rowCount} rows; set ${set.sha256}; bar ${bar.sha256}\n`);
    const record = await runBenchmark({
      mode: mode === "probe" ? "probe" : "full", set, bar, adapter, capUsd, perCallEstimateUsd,
      writeRecord: current => writeRecordFile(values.out!, current),
      log: line => io.stdout(`${line}\n`),
    });
    io.stdout(summary(record));
    const decided = record.rows.filter(row => row.status === "answered").length;
    return record.stopped || decided < (record.mode === "probe" ? PROBE_CALLS : 1) ? 1 : 0;
  } catch (error) {
    io.stderr(`error: ${benchErrorCode(error, "usage")}\n`);
    return 1;
  }
}
