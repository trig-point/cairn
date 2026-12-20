/*
 * Runs the canonical connector's publication collection on its own timer and keeps the result in
 * two places (CAI-2069): in memory for the heartbeat, and as the state file the canonical machine's
 * MCP reads. The file holds only the last result, failures included.
 */
import { randomUUID } from "node:crypto";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { CorpusPublicationResult, CorpusPublicationSample } from "@cairn/contract";
import {
  PUBLICATION_REPORT_FILENAME,
  PUBLICATION_REPORT_SCHEMA_VERSION,
  serializePublicationReport,
} from "@cairn/corpus-core/publication";
import type { Collection, CollectorTimers } from "./publication-collector.ts";

const PUBLICATION_COLLECTION_INTERVAL_MILLISECONDS = 60_000;
const RENAME_RETRY_DELAY_MILLISECONDS = 50;
const RENAME_RETRIES = 3;
const RETRYABLE_RENAME_CODES: ReadonlySet<string> = new Set(["EPERM", "EACCES", "EBUSY"]);
const NONE_YET_SAMPLE_ID = 1;

export type ReportFileSystem = Readonly<{
  writeFile(path: string, data: string, options: { flag: "wx"; mode: number }): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  rm(path: string, options: { force: true }): Promise<void>;
  readdir(path: string): Promise<string[]>;
}>;

const nodeReportFileSystem: ReportFileSystem = { writeFile, rename, rm, readdir };

export type CorpusPublicationReporterOptions = Readonly<{
  nodeId: string;
  stateRoot: string;
  collect: () => Promise<Collection>;
  timers: CollectorTimers;
  monotonicNowMilliseconds: () => number;
  wallNowMilliseconds: () => number;
  onDiagnostic: (message: string, error?: unknown) => void;
  intervalMilliseconds?: number;
  fileSystem?: ReportFileSystem;
  platform?: NodeJS.Platform;
}>;

type Latest = Readonly<{ sampleId: number; sampledAtMonotonicMilliseconds: number; result: CorpusPublicationResult }>;

export class CorpusPublicationReporter {
  readonly #options: CorpusPublicationReporterOptions;
  readonly #fileSystem: ReportFileSystem;
  readonly #startedAtMonotonicMilliseconds: number;
  #latest: Latest | undefined;
  #nextSampleId = NONE_YET_SAMPLE_ID + 1;
  #running = false;
  #stopped = false;
  #timer: unknown;

  public constructor(options: CorpusPublicationReporterOptions) {
    this.#options = options;
    this.#fileSystem = options.fileSystem ?? nodeReportFileSystem;
    this.#startedAtMonotonicMilliseconds = options.monotonicNowMilliseconds();
  }

  public get reportPath(): string {
    return join(this.#options.stateRoot, PUBLICATION_REPORT_FILENAME);
  }

  /** What the next heartbeat carries; `none-yet` until the first collection finishes. */
  public current(): CorpusPublicationSample {
    const now = this.#options.monotonicNowMilliseconds();
    const latest = this.#latest;
    if (latest === undefined) {
      return {
        sampleId: NONE_YET_SAMPLE_ID,
        sampleAgeMilliseconds: Math.max(0, Math.round(now - this.#startedAtMonotonicMilliseconds)),
        result: { kind: "none-yet" },
      };
    }
    return {
      sampleId: latest.sampleId,
      sampleAgeMilliseconds: Math.max(0, Math.round(now - latest.sampledAtMonotonicMilliseconds)),
      result: latest.result,
    };
  }

  public async start(): Promise<void> {
    await this.#removeStrayTemporaries();
    this.#tick();
  }

  public stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) this.#options.timers.clearTimeout(this.#timer);
    this.#timer = undefined;
  }

  /** One collection and its write. A call that finds one already running is skipped. */
  public async runOnce(): Promise<"collected" | "skipped" | "threw"> {
    if (this.#running) return "skipped";
    this.#running = true;
    try {
      const collection = await this.#options.collect();
      const sampleId = this.#nextSampleId;
      this.#nextSampleId += 1;
      this.#latest = { sampleId, sampledAtMonotonicMilliseconds: collection.sampledAtMonotonicMilliseconds, result: collection.result };
      await this.#writeReport(sampleId, collection);
      return "collected";
    } catch (error: unknown) {
      this.#options.onDiagnostic("corpus publication: collection threw", error);
      return "threw";
    } finally {
      this.#running = false;
    }
  }

  #tick(): void {
    if (this.#stopped) return;
    void this.runOnce().finally(() => {
      if (this.#stopped) return;
      this.#timer = this.#options.timers.setTimeout(
        () => this.#tick(),
        this.#options.intervalMilliseconds ?? PUBLICATION_COLLECTION_INTERVAL_MILLISECONDS,
      );
      (this.#timer as { unref?: () => void } | undefined)?.unref?.();
    });
  }

  // A failed write keeps the in-memory result for the heartbeat; the file then ages into expiry.
  async #writeReport(sampleId: number, collection: Collection): Promise<void> {
    const text = serializePublicationReport({
      schemaVersion: PUBLICATION_REPORT_SCHEMA_VERSION,
      identity: { nodeId: this.#options.nodeId, ...collection.identity },
      sampleId,
      sampledAt: new Date(collection.sampledAtMilliseconds).toISOString(),
      collectedAt: new Date(this.#options.wallNowMilliseconds()).toISOString(),
      result: collection.result,
    });
    const temporaryPath = `${this.reportPath}.${randomUUID()}.tmp`;
    try {
      await this.#fileSystem.writeFile(temporaryPath, text, { flag: "wx", mode: 0o600 });
      await this.#renameWithRetry(temporaryPath);
    } catch (error: unknown) {
      this.#options.onDiagnostic(`corpus publication: could not write ${this.reportPath}`, error);
      await this.#fileSystem.rm(temporaryPath, { force: true }).catch(() => undefined);
    }
  }

  async #renameWithRetry(temporaryPath: string): Promise<void> {
    const retries = (this.#options.platform ?? process.platform) === "win32" ? RENAME_RETRIES : 0;
    for (let attempt = 0; ; attempt += 1) {
      try {
        await this.#fileSystem.rename(temporaryPath, this.reportPath);
        return;
      } catch (error: unknown) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (attempt >= retries || code === undefined || !RETRYABLE_RENAME_CODES.has(code)) throw error;
        await new Promise<void>((resolve) => {
          this.#options.timers.setTimeout(resolve, RENAME_RETRY_DELAY_MILLISECONDS);
        });
      }
    }
  }

  async #removeStrayTemporaries(): Promise<void> {
    let names: string[];
    try {
      names = await this.#fileSystem.readdir(this.#options.stateRoot);
    } catch (error: unknown) {
      this.#options.onDiagnostic(`corpus publication: could not list ${this.#options.stateRoot}`, error);
      return;
    }
    const prefix = `${PUBLICATION_REPORT_FILENAME}.`;
    for (const name of names) {
      if (!name.startsWith(prefix) || !name.endsWith(".tmp")) continue;
      await this.#fileSystem.rm(join(this.#options.stateRoot, name), { force: true }).catch((error: unknown) => {
        this.#options.onDiagnostic(`corpus publication: could not remove ${name}`, error);
      });
    }
  }
}
