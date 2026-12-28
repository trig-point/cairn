import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import { fullEvidenceRevision, withEvidenceCheckout, type EvidenceCheckout } from "./judge-evidence-checkout.ts";
import type { SeatProcessGate } from "./seat-cli-process.ts";
import { readCommittedBlobs } from "./seat-snapshot.ts";

const maxAnchors = 1_000;
const maxBatchAnchors = 4_000;
const maxBlobBytes = 5 * 1024 * 1024;
const maxBatchBlobBytes = 64 * 1024 * 1024;
const maxTreeBytes = 32 * 1024;
// A listed folder brings its other children with it, so one listing is bounded far above one row.
const maxListingBytes = 16 * 1024 * 1024;
// Git takes these paths as arguments only, and an argument list has a length limit.
const maxPathArgumentBytes = 24 * 1024;
const evidenceTool = "cairn.critic-harness.evidence";
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export interface EvidenceAnchor {
  readonly file: string;
  readonly line?: number;
}

export interface EvidenceFinding {
  readonly id: string;
  readonly anchors?: readonly EvidenceAnchor[];
}

type EvidenceStatus = "present" | "absent" | "unverifiable";
type CheckedFile = { readonly kind: "file"; readonly file: string; readonly line: null; readonly symbol: null };
type CheckedLine = { readonly kind: "line"; readonly file: string; readonly line: number; readonly symbol: null };
type CheckedSymbol = { readonly kind: "symbol"; readonly file: string | null; readonly line: number | null; readonly symbol: string };
export type EvidenceCheck = (CheckedFile | CheckedLine | CheckedSymbol) & {
  readonly status: EvidenceStatus;
  readonly reason: string | null;
};

export interface EvidenceRecord {
  readonly id: string;
  readonly findingId: string;
  readonly revision: string;
  readonly acquiredAt: string;
  readonly provenance: { readonly tool: string; readonly verifierVersion: string };
  readonly checks: readonly EvidenceCheck[];
}

export type EvidenceAcquisitionResult =
  | { readonly status: "recorded"; readonly record: EvidenceRecord }
  | { readonly status: "failed"; readonly reason: string; readonly checks: readonly EvidenceCheck[] };

export interface EvidenceRequest {
  readonly repoRoot: string;
  readonly revision: string;
  readonly findings: readonly EvidenceFinding[];
  readonly signal: AbortSignal;
  readonly gate: SeatProcessGate;
  readonly unverifiedDrain: (retainedScratch?: string) => void;
}

interface TreeEntry {
  readonly mode: string;
  readonly id: string;
  readonly bytes: number | undefined;
}

interface NormalizedAnchor {
  readonly file: string;
  readonly line: number | null;
}

function failed(reason: string, checks: readonly EvidenceCheck[] = []): EvidenceAcquisitionResult {
  return { status: "failed", reason, checks };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeAnchors(finding: EvidenceFinding): NormalizedAnchor[] {
  if (!finding.id.trim()) throw new Error("finding id is required");
  if ((finding.anchors?.length ?? 0) > maxAnchors) throw new Error("finding has too many evidence anchors");
  const unique = new Map<string, NormalizedAnchor>();
  for (const anchor of finding.anchors ?? []) {
    const file = anchor.file;
    const line = anchor.line ?? null;
    const parts = file.split("/");
    if (!file.trim() || file.length > 4_096 || parts.length > 64 || !file.isWellFormed() || /[\\:]/u.test(file) ||
        Array.from(file).some(character => character.charCodeAt(0) < 32) ||
        parts.some(part => !part || part === "." || part === ".." || /^\.git[. ]*$|^git~\d+$/iu.test(part))) {
      throw new Error("cited path must be a valid repository-relative file");
    }
    if (line !== null && (!Number.isSafeInteger(line) || line < 1)) throw new Error("cited line must be a positive integer");
    const key = JSON.stringify([file, line]);
    unique.set(key, { file, line });
  }
  if (!unique.size) throw new Error("evidence acquisition performed zero checks");
  return [...unique.values()];
}

function treeEntry(bytes: Buffer, path: string, revision: string): TreeEntry | undefined {
  if (!bytes.length) return undefined;
  const wire = decoder.decode(bytes);
  const header = /^([0-7]{6}) (blob|tree|commit) ([a-f0-9]{40}(?:[a-f0-9]{24})?) +([0-9]+|-)\t([^\0]+)\0$/u.exec(wire);
  if (!header || header[5] !== path || header[3]?.length !== revision.length) {
    throw new Error("Invalid recorded Git tree entry");
  }
  const [, mode, type, id, size] = header;
  const length = size === "-" ? undefined : Number(size);
  if (!mode || !id || (type === "blob" ? !Number.isSafeInteger(length) : length !== undefined)) {
    throw new Error("Invalid recorded Git object length");
  }
  const expectedType = mode === "040000" ? "tree" : mode === "160000" ? "commit" : "blob";
  if (type !== expectedType) throw new Error("Invalid recorded Git object type");
  return { mode, id, bytes: length };
}

function pathChunks(paths: Iterable<string>): string[][] {
  const chunks: string[][] = [];
  let size = Infinity;
  for (const path of paths) {
    const bytes = Buffer.byteLength(path) + 1;
    if (size + bytes > maxPathArgumentBytes) {
      chunks.push([]);
      size = 0;
    }
    chunks.at(-1)!.push(path);
    size += bytes;
  }
  return chunks;
}

/** A row that cannot be read is returned as its own path's error and leaves the others usable. */
function treeRows(listing: Buffer, wanted: ReadonlySet<string>, revision: string): Map<string, TreeEntry | Error> {
  if (listing.length && listing.at(-1) !== 0) throw new Error("Invalid recorded Git tree entry");
  const rows = new Map<string, TreeEntry | Error>();
  for (let start = 0; start < listing.length;) {
    const end = listing.indexOf(0, start) + 1;
    const row = listing.subarray(start, end);
    start = end;
    const path = row.toString("utf8", row.indexOf(9) + 1, row.length - 1);
    if (!wanted.has(path)) continue;
    try { rows.set(path, treeEntry(row, path, revision)!); }
    catch (error) { rows.set(path, new Error("Unreadable tree row", { cause: error })); }
  }
  return rows;
}

function lineCount(content: Buffer): number {
  let lines = content.length !== 0 && content.at(-1) !== 10 ? 1 : 0;
  for (const byte of content) if (byte === 10) lines++;
  return lines;
}

type PathEvidence = {
  readonly status: EvidenceStatus;
  readonly reason: string | null;
  readonly entry?: TreeEntry;
};

function evidenceReader(checkout: EvidenceCheckout, revision: string) {
  const entries = new Map<string, TreeEntry | undefined>();
  const counts = new Map<string, { count: number | null; reason: string | null }>();
  let totalBlobBytes = 0;
  async function lookup(path: string) {
    if (!entries.has(path)) {
      checkout.signal.throwIfAborted();
      const bytes = await checkout.git(["ls-tree", "--full-tree", "-l", "-z", "--end-of-options", revision, "--", path], maxTreeBytes);
      entries.set(path, treeEntry(bytes, path, revision));
    }
    return entries.get(path);
  }
  async function lookupAll(paths: ReadonlySet<string>) {
    const rows = new Map<string, TreeEntry | Error>();
    for (const chunk of pathChunks(paths)) {
      checkout.signal.throwIfAborted();
      const listing = await checkout.git(["ls-tree", "--full-tree", "-t", "-l", "-z", "--end-of-options", revision, "--", ...chunk], maxListingBytes);
      for (const [path, entry] of treeRows(listing, paths, revision)) rows.set(path, entry);
    }
    for (const path of paths) {
      const entry = rows.get(path);
      if (!(entry instanceof Error)) entries.set(path, entry);
    }
  }
  async function readAll(cited: Iterable<string>) {
    const selected = new Map<string, { path: string; id: string; bytes: number }>();
    let total = totalBlobBytes;
    for (const path of cited) {
      const entry = entries.get(path);
      if (!entry || entry.bytes === undefined || (entry.mode !== "100644" && entry.mode !== "100755")) continue;
      if (selected.has(entry.id) || entry.bytes > maxBlobBytes || total + entry.bytes > maxBatchBlobBytes) continue;
      total += entry.bytes;
      selected.set(entry.id, { path, id: entry.id, bytes: entry.bytes });
    }
    const blobs = await readCommittedBlobs([...selected.values()].filter(entry => entry.bytes), checkout.git);
    const contents = new Map(blobs.map(blob => [blob.path, blob.bytes]));
    for (const { path, id } of selected.values()) counts.set(id, { count: lineCount(contents.get(path) ?? Buffer.alloc(0)), reason: null });
    totalBlobBytes = total;
  }
  /** Fills the caches with as few Git starts as it can; whatever it cannot fill is looked up and read one at a time. */
  async function prefetch(anchors: readonly NormalizedAnchor[]): Promise<unknown> {
    const paths = new Set<string>();
    for (const { file } of anchors) {
      for (let end = file.indexOf("/"); end !== -1; end = file.indexOf("/", end + 1)) paths.add(file.slice(0, end));
      paths.add(file);
    }
    try {
      await lookupAll(paths);
      await readAll(anchors.flatMap(anchor => anchor.line === null ? [] : [anchor.file]));
      return undefined;
    } catch (error) {
      checkout.signal.throwIfAborted();
      // The single reads that follow report each path's own failure.
      return error;
    }
  }
  async function inspect(path: string): Promise<PathEvidence> {
    try {
      const entry = await lookup(path);
      if (!entry) {
        for (let end = path.indexOf("/"); end !== -1; end = path.indexOf("/", end + 1)) {
          const ancestor = await lookup(path.slice(0, end));
          if (ancestor?.mode === "120000" || ancestor?.mode === "160000") {
            return { status: "unverifiable", reason: "cited path crosses a symlink or submodule at the requested revision" };
          }
          if (ancestor?.mode !== "040000") break;
        }
        return { status: "absent", reason: "cited file does not exist" };
      }
      switch (entry.mode) {
        case "100644":
        case "100755":
          return { status: "present", reason: null, entry };
        case "040000": return { status: "absent", reason: "cited path is not a file" };
        case "120000":
          return { status: "unverifiable", reason: "cited path is a symlink at the requested revision; live target bytes are not revision-bound" };
        default: return { status: "unverifiable", reason: "cited path has an unsupported Git object mode" };
      }
    } catch {
      checkout.signal.throwIfAborted();
      return { status: "unverifiable", reason: "cited path could not be verified at the requested revision" };
    }
  }
  async function read(path: string, file: PathEvidence, cap: number): Promise<{ bytes: Buffer | null; reason: string | null }> {
    const entry = file.entry;
    if (!entry || entry.bytes === undefined) return { bytes: null, reason: file.reason };
    if (entry.bytes > cap || totalBlobBytes + entry.bytes > maxBatchBlobBytes) {
      return { bytes: null, reason: "cited file is too large to inspect safely" };
    }
    if (entry.bytes === 0) return { bytes: Buffer.alloc(0), reason: null };
    let bytes: Buffer | null;
    checkout.signal.throwIfAborted();
    totalBlobBytes += entry.bytes;
    try {
      const [blob] = await readCommittedBlobs([{ path, id: entry.id, bytes: entry.bytes }], checkout.git);
      bytes = blob?.bytes ?? null;
    } catch {
      checkout.signal.throwIfAborted();
      bytes = null;
    }
    return { bytes, reason: bytes ? null : "cited file bytes could not be verified" };
  }
  async function count(path: string, file: PathEvidence) {
    const id = file.entry?.id;
    const cached = id && counts.get(id);
    if (cached) return cached;
    const { bytes, reason } = await read(path, file, maxBlobBytes);
    const result = { count: bytes ? lineCount(bytes) : null, reason };
    if (id) counts.set(id, result);
    return result;
  }
  return { prefetch, inspect, count };
}

async function collectFindingChecks(
  anchors: readonly NormalizedAnchor[], reader: ReturnType<typeof evidenceReader>, signal: AbortSignal, checks: EvidenceCheck[],
): Promise<void> {
  const files = new Map<string, PathEvidence>();
  const lines = new Set<string>();
  for (const { file, line } of anchors) {
    signal.throwIfAborted();
    let citedFile = files.get(file);
    if (!citedFile) {
      citedFile = await reader.inspect(file);
      files.set(file, citedFile);
      checks.push({ kind: "file", file, line: null, symbol: null, status: citedFile.status, reason: citedFile.reason });
    }
    if (line === null) continue;
    const key = JSON.stringify([file, line]);
    if (lines.has(key)) continue;
    lines.add(key);
    const { count, reason } = await reader.count(file, citedFile);
    const status = count === null ? "unverifiable" : line <= count ? "present" : "absent";
    checks.push({ kind: "line", file, line, symbol: null, status, reason: status === "absent" ? "cited line does not exist" : reason });
  }
}

export async function collectEvidence(
  findings: readonly EvidenceFinding[], revision: string, checkout: EvidenceCheckout,
  retained: EvidenceCheck[][] = [],
): Promise<readonly EvidenceAcquisitionResult[]> {
  const results: EvidenceAcquisitionResult[] = [];
  const reader = evidenceReader(checkout, revision);
  try {
    await checkout.verify();
    const acquiredAt = new Date().toISOString();
    const cited = findings.map(finding => {
      try { return { finding, anchors: normalizeAnchors(finding) }; }
      catch (error) { return { finding, anchors: [], refusal: errorMessage(error) }; }
    });
    await reader.prefetch(cited.flatMap(({ anchors }) => anchors));
    for (const { finding, anchors, refusal } of cited) {
      checkout.signal.throwIfAborted();
      const checks: EvidenceCheck[] = [];
      retained.push(checks);
      if (refusal !== undefined) {
        results.push(failed(refusal, checks));
        continue;
      }
      try {
        await collectFindingChecks(anchors, reader, checkout.signal, checks);
      } catch (error) {
        checkout.signal.throwIfAborted();
        results.push(failed(errorMessage(error), checks));
        continue;
      }
      results.push({ status: "recorded", record: {
        id: randomUUID(), findingId: finding.id, revision, acquiredAt, checks,
        provenance: { tool: evidenceTool, verifierVersion: "2" },
      } });
    }
    checkout.signal.throwIfAborted();
    await checkout.verify();
    checkout.signal.throwIfAborted();
    return results;
  } catch (error) {
    const reason = checkout.signal.aborted ? errorMessage(checkout.signal.reason)
      : results.length ? `evidence acquisition could not be verified: ${errorMessage(error)}` : errorMessage(error);
    return findings.map((_finding, index) => failed(reason, retained[index]));
  }
}

export function validateEvidenceBatch(findings: readonly EvidenceFinding[]): void {
  if (findings.length > maxBatchAnchors || findings.reduce((sum, finding) => sum + (finding.anchors?.length ?? 0), 0) > maxBatchAnchors ||
      new Set(findings.map(finding => finding.id)).size !== findings.length) {
    throw new Error("Evidence batch exceeds its bounds or contains duplicate findings");
  }
}

async function acquire(request: EvidenceRequest): Promise<readonly EvidenceAcquisitionResult[]> {
  const { repoRoot, revision, findings, signal, gate, unverifiedDrain } = request;
  if (!findings.length) return [];
  if (!isAbsolute(repoRoot) || !fullEvidenceRevision.test(revision)) {
    return findings.map(() => failed("Expected an absolute checkout and full recorded commit ID"));
  }
  const retained: EvidenceCheck[][] = [];
  try {
    validateEvidenceBatch(findings);
    return await withEvidenceCheckout(repoRoot, revision, signal, gate, unverifiedDrain,
      checkout => collectEvidence(findings, revision, checkout, retained));
  } catch (error) {
    return findings.map((_finding, index) => failed(errorMessage(error), retained[index]));
  }
}

/** Acquires file and line evidence against one recorded Git commit on the execution node. */
export function acquireFileLineEvidence(request: EvidenceRequest): Promise<readonly EvidenceAcquisitionResult[]> {
  return acquire(request);
}
