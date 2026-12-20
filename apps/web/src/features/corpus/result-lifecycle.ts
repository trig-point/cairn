import type { CorpusListingMessage, CorpusPrefixListingMessage } from "@cairn/contract";

export type CorpusResultRow = CorpusListingMessage["documents"][number];

type CorpusResultStatus = "pending" | "complete" | "unavailable";

/** When the pages behind a listing were read; a listing may span writes, so the first and last can differ. */
export type CorpusReadSpan = Readonly<{ first: string; last: string }>;

export type RetainedCorpusResult = Readonly<{
  rows: ReadonlyMap<string, CorpusResultRow>;
  readAt: CorpusReadSpan | null;
}>;

export type CorpusResultGeneration = Readonly<{
  generationId: string;
  nodeId: string;
  phase: "pending" | "active" | "terminal";
  rows: ReadonlyMap<string, CorpusResultRow>;
  retained: RetainedCorpusResult | null;
  readAt: CorpusReadSpan | null;
  documentCoverage: CorpusResultStatus;
  directoryCounts: CorpusResultStatus;
  prefixCounts: ReadonlyMap<string, CorpusPrefixListingMessage["prefixes"][number]>;
  directDocumentCount: number | null;
  reasons: readonly string[];
}>;

type DocumentPage = Readonly<{
  root: boolean;
  readAt: string;
  documents: readonly CorpusResultRow[];
  nextCursor: string | null;
}>;

type PrefixPage = Readonly<{
  readAt: string;
  directDocumentCount: number;
  prefixes: CorpusPrefixListingMessage["prefixes"];
  nextCursor: string | null;
  countsComplete: boolean;
}>;

function withReason(reasons: readonly string[], reason: string): readonly string[] {
  return reasons.includes(reason) ? reasons : [...reasons, reason];
}

// ISO UTC strings of one format order as text, so the span needs no date parsing.
function widenReadSpan(span: CorpusReadSpan | null, readAt: string): CorpusReadSpan {
  if (span === null) return { first: readAt, last: readAt };
  return {
    first: readAt < span.first ? readAt : span.first,
    last: readAt > span.last ? readAt : span.last,
  };
}

function finishIfSettled(generation: CorpusResultGeneration): CorpusResultGeneration {
  if (generation.phase !== "active") return generation;
  if (generation.documentCoverage === "pending" || generation.directoryCounts === "pending") {
    return generation;
  }
  return { ...generation, phase: "terminal" };
}

export function prepareCorpusResultGeneration(
  generationId: string,
  nodeId: string,
  retained: RetainedCorpusResult | null,
): CorpusResultGeneration {
  return {
    generationId,
    nodeId,
    phase: "pending",
    rows: new Map(),
    retained,
    readAt: null,
    documentCoverage: "pending",
    directoryCounts: "pending",
    prefixCounts: new Map(),
    directDocumentCount: null,
    reasons: [],
  };
}

export function acceptCorpusDocumentPage(
  generation: CorpusResultGeneration,
  page: DocumentPage,
): CorpusResultGeneration {
  if (generation.phase === "terminal") return generation;
  if (page.root ? generation.phase !== "pending" : generation.phase !== "active") return generation;
  const rows = page.root ? new Map<string, CorpusResultRow>() : new Map(generation.rows);
  for (const document of page.documents) {
    if (rows.has(document.relativePath)) {
      return page.root
        ? {
            ...generation,
            phase: "terminal",
            documentCoverage: "unavailable",
            directoryCounts: "unavailable",
            reasons: withReason(generation.reasons, "duplicate document path"),
          }
        : finishIfSettled({
            ...generation,
            documentCoverage: "unavailable",
            reasons: withReason(generation.reasons, "duplicate document path"),
          });
    }
    rows.set(document.relativePath, document);
  }
  return finishIfSettled({
    ...generation,
    phase: "active",
    rows,
    ...(page.root ? { retained: null } : {}),
    readAt: widenReadSpan(generation.readAt, page.readAt),
    documentCoverage: page.nextCursor === null ? "complete" : "pending",
  });
}

export function acceptCorpusPrefixPage(
  generation: CorpusResultGeneration,
  page: PrefixPage,
): CorpusResultGeneration {
  if (generation.phase !== "active") return generation;
  const prefixCounts = new Map(generation.prefixCounts);
  for (const prefix of page.prefixes) prefixCounts.set(prefix.relativePath, prefix);
  const complete = page.nextCursor === null && page.countsComplete;
  return finishIfSettled({
    ...generation,
    prefixCounts,
    directDocumentCount: page.directDocumentCount,
    readAt: widenReadSpan(generation.readAt, page.readAt),
    directoryCounts: complete ? "complete" : "pending",
  });
}

export function failCorpusDocumentTraversal(
  generation: CorpusResultGeneration,
  reason: string,
): CorpusResultGeneration {
  if (generation.phase === "terminal") return generation;
  if (generation.phase === "pending") {
    return {
      ...generation,
      phase: "terminal",
      documentCoverage: "unavailable",
      directoryCounts: "unavailable",
      reasons: withReason(generation.reasons, reason),
    };
  }
  return finishIfSettled({
    ...generation,
    documentCoverage: "unavailable",
    reasons: withReason(generation.reasons, reason),
  });
}

export function failCorpusPrefixTraversal(
  generation: CorpusResultGeneration,
  reason: string,
): CorpusResultGeneration {
  if (generation.phase === "terminal" || generation.phase === "pending") return generation;
  return finishIfSettled({
    ...generation,
    directoryCounts: "unavailable",
    reasons: withReason(generation.reasons, reason),
  });
}

export function terminateCorpusResultGeneration(
  generation: CorpusResultGeneration,
  reason: string,
): CorpusResultGeneration {
  if (generation.phase === "terminal") return generation;
  return {
    ...generation,
    phase: "terminal",
    documentCoverage: generation.documentCoverage === "pending" ? "unavailable" : generation.documentCoverage,
    directoryCounts: generation.directoryCounts === "pending" ? "unavailable" : generation.directoryCounts,
    reasons: withReason(generation.reasons, reason),
  };
}

export function visibleCorpusResult(generation: CorpusResultGeneration): RetainedCorpusResult {
  if (generation.readAt === null && generation.retained !== null) return generation.retained;
  return { rows: generation.rows, readAt: generation.readAt };
}
