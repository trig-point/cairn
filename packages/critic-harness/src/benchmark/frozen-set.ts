import { createHash } from "node:crypto";
import { BenchError } from "./bench-error.ts";

export const DEDUP_VERSION = "finding-evidence-exact-v1";
export const LABEL_CLASSES = ["BLOCKS", "SMALL", "EDGE", "PROCESS-TEXT", "TEST", "UNSURE"] as const;
export const DECISIONS = ["block", "do not block", "insufficient context"] as const;

export type LabelClass = (typeof LABEL_CLASSES)[number];
export type Decision = (typeof DECISIONS)[number];

/** One scored finding: the first row of each identical finding-and-evidence pair, with the ids it absorbed. */
export type BenchItem = {
  id: string;
  duplicateIds: string[];
  findingText: string;
  evidenceText: string;
  readerLabel: LabelClass;
  hisLabel: LabelClass | null;
};

export type FrozenSet = { sha256: string; rowCount: number; items: BenchItem[] };

/** The decision a label class expects; EDGE and UNSURE expect none and are counted only per class. */
export function expectedDecision(label: LabelClass): Decision | null {
  switch (label) {
    case "BLOCKS": return "block";
    case "SMALL":
    case "PROCESS-TEXT":
    case "TEST": return "do not block";
    case "EDGE":
    case "UNSURE": return null;
  }
}

function isLabel(value: unknown): value is LabelClass {
  return typeof value === "string" && (LABEL_CLASSES as readonly string[]).includes(value);
}

function parseRow(line: string): BenchItem {
  let row: Record<string, unknown>;
  try {
    row = JSON.parse(line) as Record<string, unknown>;
  } catch {
    throw new BenchError("set_row_invalid");
  }
  const source = row?.source as Record<string, unknown> | undefined;
  const textFields = [row?.id, row?.finding_text, row?.evidence_text, row?.pr_kind];
  if (!textFields.every(value => typeof value === "string" && value.length > 0) ||
      !source || typeof source !== "object" || typeof source.file !== "string" || typeof source.repo !== "string" ||
      !isLabel(row.reader_label) || (row.his_label !== "" && !isLabel(row.his_label))) {
    throw new BenchError("set_row_invalid");
  }
  return {
    id: row.id as string, duplicateIds: [], findingText: row.finding_text as string, evidenceText: row.evidence_text as string,
    readerLabel: row.reader_label, hisLabel: row.his_label === "" ? null : row.his_label,
  };
}

/** Validates a JSON Lines set, refuses one whose hash differs from the declared one, and dedupes exact pairs. */
export function readFrozenSet(bytes: Buffer, declaredSha256: string): FrozenSet {
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  if (sha256 !== declaredSha256.toLowerCase()) throw new BenchError("set_hash_mismatch");
  const lines = bytes.toString("utf8").split("\n").filter(line => line.trim() !== "");
  const byPair = new Map<string, BenchItem>();
  const seenIds = new Set<string>();
  for (const line of lines) {
    const item = parseRow(line);
    if (seenIds.has(item.id)) throw new BenchError("set_duplicate_id");
    seenIds.add(item.id);
    const pairKey = JSON.stringify([item.findingText, item.evidenceText]);
    const first = byPair.get(pairKey);
    if (!first) {
      byPair.set(pairKey, item);
    } else if (first.readerLabel !== item.readerLabel || first.hisLabel !== item.hisLabel) {
      throw new BenchError("set_duplicate_label_conflict");
    } else {
      first.duplicateIds.push(item.id);
    }
  }
  if (byPair.size === 0) throw new BenchError("set_empty");
  return { sha256, rowCount: lines.length, items: [...byPair.values()] };
}
