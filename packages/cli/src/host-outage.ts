import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseEnv } from "node:util";
import { resolveConfigFilePath } from "@cairn/contract/config";
import { emitLogRecord, stringAttribute } from "./command-telemetry.ts";

/** Same event and field names as the sidecar's browser outages, so both read together. */
export async function emitHostOutage(startedAtMs: number, durationMs: number, environment: Readonly<NodeJS.ProcessEnv>): Promise<void> {
  try {
    const settings = await exporterSettings(environment);
    await emitLogRecord("transport", "cairn.transport_drop", startedAtMs, [
      stringAttribute("event.id", randomUUID()), stringAttribute("source", "host"),
      stringAttribute("cause", "planned-restart"), stringAttribute("hop", "origin-to-sidecar"),
      { key: "started_at_ms", value: { intValue: String(startedAtMs) } },
      { key: "duration_ms", value: { intValue: String(durationMs) } },
    ], { ...environment, ...settings });
  } catch (error) { process.emitWarning(new Error("Host outage not recorded", { cause: error })); }
}

// The host keeps its Grafana settings beside its config, where the sidecar reads them too.
async function exporterSettings(environment: Readonly<NodeJS.ProcessEnv>): Promise<NodeJS.Dict<string>> {
  if (environment.OTEL_EXPORTER_OTLP_ENDPOINT && environment.OTEL_EXPORTER_OTLP_HEADERS) return {};
  try {
    const saved = parseEnv(await readFile(join(dirname(resolveConfigFilePath(environment)), "grafana-cloud.env"), "utf8"));
    return { OTEL_EXPORTER_OTLP_ENDPOINT: saved.OTEL_EXPORTER_OTLP_ENDPOINT, OTEL_EXPORTER_OTLP_HEADERS: saved.OTEL_EXPORTER_OTLP_HEADERS };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
}

const FIRST_LOOK_MILLISECONDS = 1_000;
const LOOK_EVERY_MILLISECONDS = 100;

/** A planned restart is an outage only when the sidecar was seen to answer, then not, then answer again. */
export function hostOutage(environment: Readonly<NodeJS.ProcessEnv>, emit: typeof emitHostOutage = emitHostOutage) {
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;
  let confirmed = false;
  const ended = new AbortController();
  const answered = (): void => { if (startedAtMs !== undefined) endedAtMs ??= Date.now(); };
  const unobserved = (error: unknown): void => { process.emitWarning(new Error("Host outage not observed", { cause: error })); };
  return {
    answered,
    /** The restart went through, so an outage seen around it is the planned one. */
    confirm(): void { confirmed = true; },
    /** Settles once the sidecar has had one chance to answer; the looks after that hold nobody up. */
    async watch(healthy: (signal: AbortSignal) => Promise<boolean>, wait: (milliseconds: number, signal: AbortSignal) => Promise<void>): Promise<void> {
      const first = new AbortController();
      try {
        const signal = AbortSignal.any([ended.signal, first.signal]);
        if (!await Promise.race([healthy(signal), wait(FIRST_LOOK_MILLISECONDS, first.signal).then(() => false)])) return;
      } catch (error) { return process.emitWarning(new Error("Host outage not observed", { cause: error })); }
      finally { first.abort(); }
      void (async () => {
        while (!ended.signal.aborted) {
          await wait(LOOK_EVERY_MILLISECONDS, ended.signal);
          if (ended.signal.aborted) return;
          const up = await healthy(ended.signal);
          if (ended.signal.aborted) return;
          if (!up) startedAtMs ??= Date.now();
          else if (startedAtMs !== undefined) return answered();
        }
      })().catch(unobserved);
    },
    async report(): Promise<void> {
      ended.abort();
      if (!confirmed || startedAtMs === undefined || endedAtMs === undefined) return;
      await emit(startedAtMs, endedAtMs - startedAtMs, environment);
    },
  };
}
export type HostOutage = ReturnType<typeof hostOutage>;
