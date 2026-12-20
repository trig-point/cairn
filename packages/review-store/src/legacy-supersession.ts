import type { LegacyReconciliation } from "./legacy-scorecards/reconciliation.ts";
import type { LegacyBackfillBatch } from "./legacy-scorecards/parser.ts";

export interface LegacyPreviewBaseline {
  readonly activeBatchId: number | null;
  readonly sources: readonly { readonly path: string; readonly volume: number | null }[];
  readonly reconciliation: readonly LegacyReconciliation[];
}

type LegacyMetricComponent = "reviews" | "hits" | "misses" | "falsePositives" | "hallucinations" | "unreachable";
const LEGACY_METRIC_COMPONENTS = [
  "reviews",
  "hits",
  "misses",
  "falsePositives",
  "hallucinations",
  "unreachable",
] as const satisfies readonly LegacyMetricComponent[];

interface LegacyMetricValues {
  readonly reviews: number;
  readonly hits: number;
  readonly misses: number | null;
  readonly falsePositives: number;
  readonly hallucinations: number;
  readonly unreachable: number;
}

interface LegacyWidenedComponent {
  readonly seat: string;
  readonly component: LegacyMetricComponent;
  readonly before: number;
  readonly after: number;
}

interface LegacyShortfallAcceptance {
  readonly seat: string;
  readonly reason: string;
}

interface LegacyAcceptedShortfall extends LegacyShortfallAcceptance {
  readonly before: LegacyMetricValues;
  readonly after: LegacyMetricValues;
}

export interface LegacySupersessionReport {
  readonly targetBatchId: number;
  readonly activeBatchId: number | null;
  readonly missingSourceVolumes: readonly number[];
  readonly missingSourceIdentities: readonly {readonly path: string; readonly volume: number | null}[];
  readonly droppedSeats: readonly string[];
  readonly widenedSeats: readonly string[];
  readonly widenedComponents: readonly LegacyWidenedComponent[];
  readonly shortfalls: readonly {
    readonly seat: string;
    readonly before: LegacyMetricValues;
    readonly after: LegacyMetricValues;
  }[];
  readonly increasedShortfalls: readonly LegacyWidenedComponent[];
  readonly increasedShortfallSeats: readonly string[];
  readonly acceptedShortfallSeats: readonly string[];
  readonly acceptShortfallCoversExactly: boolean;
  readonly acceptedShortfalls: readonly LegacyAcceptedShortfall[];
  readonly changedDeclaredTotals: readonly {
    readonly seat: string;
    readonly before: LegacyMetricValues;
    readonly after: LegacyMetricValues;
  }[];
  readonly noBaselineSeats: readonly string[];
  readonly refusals: readonly string[];
}

function isNumber(value: number | null): value is number {
  return value !== null;
}

function compareLegacyReconciliation(
  baseline: LegacyReconciliation,
  replacement: LegacyReconciliation,
): {
  widened: LegacyWidenedComponent[];
  increasedShortfalls: LegacyWidenedComponent[];
  beforeShortfall: LegacyMetricValues;
  afterShortfall: LegacyMetricValues;
} {
  const widened: LegacyWidenedComponent[] = [];
  const increasedShortfalls: LegacyWidenedComponent[] = [];
  const deltaAgainstReplacementBasis = (observed: LegacyReconciliation["observed"]): LegacyMetricValues => ({
    reviews: replacement.declared.reviews - observed.reviews,
    hits: replacement.declared.hits - observed.hits,
    misses: replacement.declared.misses === null ? null : replacement.declared.misses - observed.misses,
    falsePositives: replacement.declared.falsePositives - observed.falsePositives,
    hallucinations: replacement.declared.hallucinations - observed.hallucinations,
    unreachable: replacement.declared.unreachable - observed.unreachable,
  });
  const shortfall = (delta: LegacyMetricValues): LegacyMetricValues => ({
    reviews: Math.max(delta.reviews, 0),
    hits: Math.max(delta.hits, 0),
    misses: delta.misses === null ? null : Math.max(delta.misses, 0),
    falsePositives: Math.max(delta.falsePositives, 0),
    hallucinations: Math.max(delta.hallucinations, 0),
    unreachable: Math.max(delta.unreachable, 0),
  });
  const beforeDelta = deltaAgainstReplacementBasis(baseline.observed);
  const afterDelta = deltaAgainstReplacementBasis(replacement.observed);
  const beforeShortfall = shortfall(beforeDelta);
  const afterShortfall = shortfall(afterDelta);
  for (const component of LEGACY_METRIC_COMPONENTS) {
    const beforeComponentDelta = beforeDelta[component];
    const afterComponentDelta = afterDelta[component];
    if (beforeComponentDelta === null || afterComponentDelta === null) continue;
    if (Math.abs(afterComponentDelta) > Math.abs(beforeComponentDelta)) {
      widened.push({seat: replacement.seat, component, before: beforeComponentDelta, after: afterComponentDelta});
    }
    const beforeComponentShortfall = beforeShortfall[component];
    const afterComponentShortfall = afterShortfall[component];
    if (
      beforeComponentShortfall !== null &&
      afterComponentShortfall !== null &&
      afterComponentShortfall > beforeComponentShortfall
    ) {
      increasedShortfalls.push({
        seat: replacement.seat,
        component,
        before: beforeComponentShortfall,
        after: afterComponentShortfall,
      });
    }
  }
  return {widened, increasedShortfalls, beforeShortfall, afterShortfall};
}

function acceptedWideningRefusals(
  widenedSeats: readonly string[],
  acceptWidening: readonly string[] | undefined,
): string[] {
  const refusals: string[] = [];
  const duplicateAcceptedSeats =
    acceptWidening === undefined ? [] : acceptWidening.filter((seat, index) => acceptWidening.indexOf(seat) !== index);
  if (duplicateAcceptedSeats.length > 0) {
    refusals.push(`acceptWidening contains duplicate seat ${[...new Set(duplicateAcceptedSeats)].join(", ")}`);
  }
  if (widenedSeats.length > 0 && acceptWidening === undefined) {
    refusals.push(`acceptWidening must name exactly the widened seats: ${widenedSeats.join(", ")}`);
    return refusals;
  }
  const acceptedSeats = acceptWidening === undefined ? undefined : [...acceptWidening].sort();
  if (acceptedSeats !== undefined && JSON.stringify(acceptedSeats) !== JSON.stringify(widenedSeats)) {
    refusals.push(`acceptWidening must name exactly the widened seats: ${widenedSeats.join(", ") || "none"}`);
  }
  return refusals;
}

function acceptedShortfallAnalysis(
  shortfalls: readonly {readonly seat: string; readonly before: LegacyMetricValues; readonly after: LegacyMetricValues}[],
  increasedShortfalls: readonly LegacyWidenedComponent[],
  acceptShortfall: readonly LegacyShortfallAcceptance[] | undefined,
): {
  increasedShortfallSeats: string[];
  acceptedShortfallSeats: string[];
  acceptShortfallCoversExactly: boolean;
  acceptedShortfalls: LegacyAcceptedShortfall[];
  refusals: string[];
} {
  const increasedShortfallSeats = [...new Set(increasedShortfalls.map((entry) => entry.seat))].sort();
  const acceptedShortfallSeats = (acceptShortfall ?? []).map((entry) => entry.seat).sort();
  const duplicateAcceptedSeats = acceptedShortfallSeats.filter(
    (seat, index) => acceptedShortfallSeats.indexOf(seat) !== index,
  );
  const emptyReasonSeats = (acceptShortfall ?? [])
    .filter((entry) => entry.reason.trim().length === 0)
    .map((entry) => entry.seat);
  const refusals: string[] = [];
  if (duplicateAcceptedSeats.length > 0) {
    refusals.push(`acceptShortfall contains duplicate seat ${[...new Set(duplicateAcceptedSeats)].join(", ")}`);
  }
  if (emptyReasonSeats.length > 0) {
    refusals.push(`acceptShortfall reason must be non-empty for seat ${[...new Set(emptyReasonSeats)].join(", ")}`);
  }
  const acceptedSeatSet = [...new Set(acceptedShortfallSeats)];
  const seatSetMatches = JSON.stringify(acceptedSeatSet) === JSON.stringify(increasedShortfallSeats);
  const acceptShortfallCoversExactly =
    seatSetMatches && duplicateAcceptedSeats.length === 0 && emptyReasonSeats.length === 0;
  if (!seatSetMatches) {
    const components = increasedShortfalls.map((entry) => `${entry.seat}.${entry.component}`).join(", ");
    const prefix = components.length === 0 ? "" : `replacement increases component shortfall for ${components}; `;
    refusals.push(
      `${prefix}acceptShortfall must name exactly the increased-shortfall seats: ${increasedShortfallSeats.join(", ") || "none"}, with a non-empty reason for each seat`,
    );
  }
  const shortfallBySeat = new Map(shortfalls.map((entry) => [entry.seat, entry]));
  const acceptanceBySeat = new Map(
    (acceptShortfall ?? []).map((entry) => [entry.seat, {...entry, reason: entry.reason.trim()}]),
  );
  const acceptedShortfalls = increasedShortfallSeats.flatMap((seat): LegacyAcceptedShortfall[] => {
    const shortfall = shortfallBySeat.get(seat);
    const acceptance = acceptanceBySeat.get(seat);
    return shortfall === undefined || acceptance === undefined
      ? []
      : [{seat, reason: acceptance.reason, before: shortfall.before, after: shortfall.after}];
  });
  return {
    increasedShortfallSeats,
    acceptedShortfallSeats,
    acceptShortfallCoversExactly,
    acceptedShortfalls,
    refusals,
  };
}

function acceptedDroppedSeatRefusals(
  droppedSeats: readonly string[],
  acceptDroppedSeats: readonly string[] | undefined,
): string[] {
  const refusals: string[] = [];
  const duplicateAcceptedSeats =
    acceptDroppedSeats === undefined
      ? []
      : acceptDroppedSeats.filter((seat, index) => acceptDroppedSeats.indexOf(seat) !== index);
  if (duplicateAcceptedSeats.length > 0) {
    refusals.push(`acceptDroppedSeats contains duplicate seat ${[...new Set(duplicateAcceptedSeats)].join(", ")}`);
  }
  if (droppedSeats.length > 0 && acceptDroppedSeats === undefined) {
    refusals.push(`acceptDroppedSeats must name exactly the dropped seats: ${droppedSeats.join(", ")}`);
    return refusals;
  }
  const acceptedSeats = acceptDroppedSeats === undefined ? undefined : [...acceptDroppedSeats].sort();
  if (acceptedSeats !== undefined && JSON.stringify(acceptedSeats) !== JSON.stringify(droppedSeats)) {
    refusals.push(`acceptDroppedSeats must name exactly the dropped seats: ${droppedSeats.join(", ") || "none"}`);
  }
  return refusals;
}

export function analyzeLegacySupersession(
  baseline: LegacyPreviewBaseline,
  batch: LegacyBackfillBatch,
  targetBatchId: number,
  acceptWidening: readonly string[] | undefined,
  acceptDroppedSeats: readonly string[] | undefined,
  acceptShortfall: readonly LegacyShortfallAcceptance[] | undefined,
): LegacySupersessionReport {
  const {activeBatchId, sources, reconciliation} = baseline;
  const refusals = batch.problems
    .filter((problem) => problem.severity === "error")
    .map((problem) => `${problem.code}: ${problem.message}`);
  if (activeBatchId === null) refusals.push("no active legacy batch exists");
  else if (activeBatchId !== targetBatchId) {
    refusals.push(`supersede target ${targetBatchId} is not active; the active batch is ${activeBatchId}`);
  }

  const sourceIdentityKey = (source: {readonly path: string; readonly volume: number | null}): string =>
    JSON.stringify([source.volume, source.path]);
  const incomingSourceIdentityKeys = new Set(batch.sources.map(sourceIdentityKey));
  const missingSourceIdentities = sources
    .filter((source) => !incomingSourceIdentityKeys.has(sourceIdentityKey(source)))
    .sort((left, right) => sourceIdentityKey(left).localeCompare(sourceIdentityKey(right)));
  const missingSourceVolumes = [...new Set(missingSourceIdentities.map((source) => source.volume).filter(isNumber))]
    .sort((left, right) => left - right);
  if (missingSourceIdentities.length > 0) {
    const identities = missingSourceIdentities
      .map((source) => `source volume ${source.volume ?? "unknown"} at ${source.path}`)
      .join(", ");
    refusals.push(`replacement is missing active source volume identity: ${identities}`);
  }

  const baselineBySeat = new Map(reconciliation.map((entry) => [entry.seat, entry]));
  const widenedComponents: LegacyWidenedComponent[] = [];
  const increasedShortfalls: LegacyWidenedComponent[] = [];
  const shortfalls: Array<{seat: string; before: LegacyMetricValues; after: LegacyMetricValues}> = [];
  const changedDeclaredTotals: Array<{
    seat: string;
    before: LegacyMetricValues;
    after: LegacyMetricValues;
  }> = [];
  const noBaselineSeats: string[] = [];
  const replacementSeats = new Set(batch.reconciliation.map((entry) => entry.seat));
  const droppedSeats = [...baselineBySeat.keys()].filter((seat) => !replacementSeats.has(seat)).sort();
  for (const replacement of batch.reconciliation) {
    const previous = baselineBySeat.get(replacement.seat);
    if (previous === undefined) {
      noBaselineSeats.push(replacement.seat);
      continue;
    }
    if (JSON.stringify(previous.declared) !== JSON.stringify(replacement.declared)) {
      changedDeclaredTotals.push({seat: replacement.seat, before: previous.declared, after: replacement.declared});
    }
    const comparison = compareLegacyReconciliation(previous, replacement);
    widenedComponents.push(...comparison.widened);
    increasedShortfalls.push(...comparison.increasedShortfalls);
    shortfalls.push({
      seat: replacement.seat,
      before: comparison.beforeShortfall,
      after: comparison.afterShortfall,
    });
  }
  const widenedSeats = [...new Set(widenedComponents.map((component) => component.seat))].sort();
  refusals.push(...acceptedWideningRefusals(widenedSeats, acceptWidening));
  refusals.push(...acceptedDroppedSeatRefusals(droppedSeats, acceptDroppedSeats));
  const shortfallAcceptance = acceptedShortfallAnalysis(shortfalls, increasedShortfalls, acceptShortfall);
  refusals.push(...shortfallAcceptance.refusals);
  return {
    targetBatchId,
    activeBatchId,
    missingSourceVolumes,
    missingSourceIdentities,
    droppedSeats,
    widenedSeats,
    widenedComponents,
    shortfalls,
    increasedShortfalls,
    increasedShortfallSeats: shortfallAcceptance.increasedShortfallSeats,
    acceptedShortfallSeats: shortfallAcceptance.acceptedShortfallSeats,
    acceptShortfallCoversExactly: shortfallAcceptance.acceptShortfallCoversExactly,
    acceptedShortfalls: shortfallAcceptance.acceptedShortfalls,
    changedDeclaredTotals,
    noBaselineSeats: noBaselineSeats.sort(),
    refusals,
  };
}
