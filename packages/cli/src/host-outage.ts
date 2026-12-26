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

/** A planned restart is an outage only when the service was seen running; callers report only after a stop that worked. */
export function hostOutage(environment: Readonly<NodeJS.ProcessEnv>, emit: typeof emitHostOutage = emitHostOutage) {
  let startedAtMs: number | undefined;
  let endedAtMs: number | undefined;
  const ended = new AbortController();
  const answered = (): void => { endedAtMs ??= Date.now(); };
  return {
    stopping(running: boolean): void { startedAtMs = running ? Date.now() : undefined; },
    answered,
    /** Looks for the sidecar's return without holding up the caller; report() ends the look. */
    watch(healthy: (signal: AbortSignal) => Promise<boolean>, wait: (milliseconds: number, signal: AbortSignal) => Promise<void>): void {
      if (startedAtMs === undefined) return;
      void (async () => {
        while (!ended.signal.aborted) {
          if (await healthy(ended.signal)) { if (!ended.signal.aborted) answered(); return; }
          await wait(100, ended.signal);
        }
      })().catch((error: unknown) => { process.emitWarning(new Error("Host outage end not observed", { cause: error })); });
    },
    async report(): Promise<void> {
      ended.abort();
      if (startedAtMs === undefined || endedAtMs === undefined) return;
      await emit(startedAtMs, endedAtMs - startedAtMs, environment);
    },
  };
}
export type HostOutage = ReturnType<typeof hostOutage>;
