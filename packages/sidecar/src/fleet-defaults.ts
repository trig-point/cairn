import { readFileSync, statSync, watch, type FSWatcher } from "node:fs";
import { dirname } from "node:path";
import { validateModelValues, type FleetDefaults } from "@cairn/contract/fleet";
import { modelDefaultsVersion, parseRegistry } from "@cairn/fleet-settings";

// Bound staleness on coarse-timestamp filesystems without reading every heartbeat.
const CONTENT_REVALIDATION_INTERVAL_MS = 30_000;

export type FleetDefaultsSourceStatus = Readonly<{ state: "ready" | "missing" | "unreadable" | "malformed"; version: string | null }>;

/** A failed read retains evidence of the last valid document and publishes no replacement. */
export class FleetDefaultsSource {
  private snapshot: FleetDefaults | undefined;
  private reading: FleetDefaultsSourceStatus = { state: "missing", version: null };
  private watcher: FSWatcher | undefined;
  private changed: (() => void) | undefined;
  private readOnCurrent = false;
  private watcherFailureReported = false;
  private sourceFileVersion: string | undefined;
  private lastReadAt: number | undefined;

  private readonly path: string;
  private readonly read: (path: string) => string;
  private readonly onDiagnostic: (error: unknown) => void;
  private readonly now: () => number;

  public constructor(
    path: string,
    read: (path: string) => string = (path) => readFileSync(path, "utf8"),
    onDiagnostic: (error: unknown) => void = console.error,
    now: () => number = () => performance.now(),
  ) {
    this.path = path; this.read = read; this.onDiagnostic = onDiagnostic; this.now = now;
    this.refresh();
  }

  public start(changed: () => void): void {
    this.changed = changed;
    this.watcher?.close();
    this.watcher = undefined;
    this.readOnCurrent = false;
    try {
      this.watcher = watch(dirname(this.path), () => { this.refresh(); });
      this.watcher.on("error", (error) => { this.watchFailed(error); });
    } catch (error) {
      this.watchFailed(error);
    }
    this.refresh();
  }

  public close(): void { this.watcher?.close(); this.watcher = undefined; this.changed = undefined; }

  public status(): FleetDefaultsSourceStatus { return this.reading; }

  public current(): FleetDefaults | undefined {
    // macOS may miss writes before its native watcher finishes registering.
    if (this.readOnCurrent || (this.watcher !== undefined && this.needsRefresh())) this.refresh();
    return this.reading.state === "ready" ? this.snapshot : undefined;
  }

  private needsRefresh(): boolean {
    const version = this.fileVersion();
    return version === undefined || version !== this.sourceFileVersion
      || this.lastReadAt === undefined || this.now() - this.lastReadAt >= CONTENT_REVALIDATION_INTERVAL_MS;
  }

  private fileVersion(): string | undefined {
    try {
      const metadata = statSync(this.path, { bigint: true });
      return `${metadata.dev}:${metadata.ino}:${metadata.size}:${metadata.mtimeNs}:${metadata.ctimeNs}`;
    } catch {
      return undefined;
    }
  }

  private watchFailed(error: unknown): void {
    this.readOnCurrent = true;
    this.watcher?.close();
    this.watcher = undefined;
    if (!this.watcherFailureReported) {
      this.watcherFailureReported = true;
      this.onDiagnostic(error);
    }
  }

  private refresh(): FleetDefaults | undefined {
    this.sourceFileVersion = this.fileVersion();
    const before = JSON.stringify(this.reading);
    let text: string;
    try { text = this.read(this.path); }
    catch (error) {
      this.sourceFileVersion = undefined;
      const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
      this.reading = { state: code === "ENOENT" ? "missing" : "unreadable", version: this.snapshot?.version ?? null };
      if (before !== JSON.stringify(this.reading)) this.changed?.();
      return undefined;
    }
    this.lastReadAt = this.now();
    try {
      const registry = parseRegistry(text, "fleet defaults");
      const values = validateModelValues(Object.fromEntries([...registry.entries].map(([key, entry]) => [key, entry.value])));
      this.snapshot = { family: "models", version: modelDefaultsVersion(values), values };
      this.reading = { state: "ready", version: this.snapshot.version };
    } catch {
      this.reading = { state: "malformed", version: this.snapshot?.version ?? null };
      if (before !== JSON.stringify(this.reading)) this.changed?.();
      return undefined;
    }
    if (before !== JSON.stringify(this.reading)) this.changed?.();
    return this.snapshot;
  }
}
