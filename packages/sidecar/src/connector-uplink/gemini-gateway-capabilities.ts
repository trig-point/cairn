import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type GeminiGatewayDeclaration = Readonly<{ supported: boolean; declaredAt: string }>;
type RecordValue = GeminiGatewayDeclaration & Readonly<{ nodeId: string; credentialGeneration: number }>;

export class GeminiGatewayCapabilities {
  private readonly path: string;
  private readonly onDiagnostic: (message: string) => void;
  private readonly saved = new Map<string, RecordValue>();
  private readonly confirmed = new Map<string, number>();
  private readonly pending = new Map<string, RecordValue>();
  private tail: Promise<void>;
  private loaded = false;
  private stopped = false;

  private constructor(path: string, onDiagnostic: (message: string) => void) {
    this.path = path;
    this.onDiagnostic = onDiagnostic;
    this.tail = this.load().finally(() => { this.loaded = true; });
  }

  public static open(statePath: string, onDiagnostic: (message: string) => void): GeminiGatewayCapabilities {
    return new GeminiGatewayCapabilities(join(dirname(statePath), "gemini-gateway-capabilities.json"), onDiagnostic);
  }

  private async load(): Promise<void> {
    try {
      const rows: unknown = JSON.parse(await readFile(this.path, "utf8"));
      if (!Array.isArray(rows) || !rows.every(isRecordValue)) throw new Error("invalid records");
      for (const row of rows) this.saved.set(row.nodeId, row);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        this.onDiagnostic(`Cannot read Gemini gateway capabilities: ${String(error)}`);
      }
    }
  }

  public read(nodeId: string, generation: number, live?: GeminiGatewayDeclaration): GeminiGatewayDeclaration | undefined {
    if (!this.loaded) return undefined;
    const saved = this.saved.get(nodeId);
    const current = saved?.credentialGeneration === generation ? saved : undefined;
    if (live !== undefined) return current?.supported === live.supported ? current : live;
    if (this.pending.get(nodeId)?.credentialGeneration === generation) return undefined;
    // A saved positive could predate a failed downgrade write before this host started.
    return current?.supported === true && this.confirmed.get(nodeId) !== generation ? undefined : current;
  }

  public record(nodeId: string, credentialGeneration: number, declaration: GeminiGatewayDeclaration): void {
    const row = { nodeId, credentialGeneration, ...declaration };
    this.pending.set(nodeId, row);
    this.tail = this.tail.then(() => this.save(row)).catch(error => {
      this.onDiagnostic(`Cannot save Gemini gateway capability for ${nodeId}: ${String(error)}`);
    });
  }

  public settled(): Promise<void> { return this.tail; }

  public stop(): void { this.stopped = true; }

  private save(row: RecordValue): void {
    if (this.stopped) return;
    const { nodeId, credentialGeneration, supported } = row;
    const previous = this.saved.get(nodeId);
    if (previous === undefined || previous.credentialGeneration <= credentialGeneration) {
      if (previous?.credentialGeneration !== credentialGeneration || previous.supported !== supported) {
        const records = new Map(this.saved).set(nodeId, row);
        writeRecords(this.path, records);
        this.saved.set(nodeId, row);
      }
      this.confirmed.set(nodeId, credentialGeneration);
    }
    if (this.pending.get(nodeId) === row) this.pending.delete(nodeId);
  }
}

// Keep the temporary file within one event loop turn so shutdown cannot race an open handle.
function writeRecords(path: string, records: ReadonlyMap<string, RecordValue>): void {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify([...records.values()])}\n`, { flag: "wx", mode: 0o600 });
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function isRecordValue(value: unknown): value is RecordValue {
  if (typeof value !== "object" || value === null) return false;
  const row = value as Partial<RecordValue>;
  if (typeof row.nodeId !== "string" || row.nodeId.length === 0 || typeof row.credentialGeneration !== "number" ||
    !Number.isSafeInteger(row.credentialGeneration) || row.credentialGeneration < 0 || typeof row.supported !== "boolean" ||
    typeof row.declaredAt !== "string") return false;
  const milliseconds = Date.parse(row.declaredAt);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === row.declaredAt;
}
