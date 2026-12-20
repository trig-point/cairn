export const EVIDENCE_CLASSES = [
  "run_trace",
  "panel_verdict",
  "seat_scorecard",
  "merge_outcome",
  "audit_result",
  "seed_adjudication",
  "fidelity_event",
  "forge_audit_event",
] as const;

export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

export const IDENTITY_ROLES = [
  "producerKind", "producerId", "invocationId", "panelRunId", "seatId",
] as const;

export type IdentityRole = (typeof IDENTITY_ROLES)[number];

export type PacketIdentities = Readonly<Partial<Record<IdentityRole, string>>>;

const BASE_IDENTITY_ROLES: readonly IdentityRole[] = Object.freeze([
  "producerKind", "producerId", "invocationId",
]);

const PANEL_IDENTITY_ROLES: readonly IdentityRole[] = Object.freeze([
  ...BASE_IDENTITY_ROLES, "panelRunId", "seatId",
]);

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

export interface EvidenceClassDeclaration {
  readonly evidenceClass: EvidenceClass;
  readonly freshnessWindowMs: number;
  readonly requiredIdentityRoles: readonly IdentityRole[];
}

function declare(
  evidenceClass: EvidenceClass,
  freshnessWindowMs: number,
  requiredIdentityRoles: readonly IdentityRole[],
): EvidenceClassDeclaration {
  return Object.freeze({evidenceClass, freshnessWindowMs, requiredIdentityRoles});
}

export const EVIDENCE_CLASS_DECLARATIONS: Readonly<
  Record<EvidenceClass, EvidenceClassDeclaration>
> = Object.freeze({
  run_trace: declare("run_trace", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  panel_verdict: declare("panel_verdict", 7 * DAY_MS, PANEL_IDENTITY_ROLES),
  seat_scorecard: declare("seat_scorecard", 7 * DAY_MS, PANEL_IDENTITY_ROLES),
  merge_outcome: declare("merge_outcome", 90 * DAY_MS, BASE_IDENTITY_ROLES),
  audit_result: declare("audit_result", 30 * DAY_MS, BASE_IDENTITY_ROLES),
  seed_adjudication: declare("seed_adjudication", 30 * DAY_MS, BASE_IDENTITY_ROLES),
  fidelity_event: declare("fidelity_event", 14 * DAY_MS, BASE_IDENTITY_ROLES),
  forge_audit_event: declare("forge_audit_event", 14 * DAY_MS, BASE_IDENTITY_ROLES),
});

function isMemberOf<Member extends string>(
  vocabulary: readonly Member[],
  candidate: unknown,
): candidate is Member {
  return typeof candidate === "string" && (vocabulary as readonly string[]).includes(candidate);
}

export function isEvidenceClass(candidate: unknown): candidate is EvidenceClass {
  return isMemberOf(EVIDENCE_CLASSES, candidate);
}

export function isIdentityRole(candidate: unknown): candidate is IdentityRole {
  return isMemberOf(IDENTITY_ROLES, candidate);
}

export function declarationFor(evidenceClass: EvidenceClass): EvidenceClassDeclaration {
  return EVIDENCE_CLASS_DECLARATIONS[evidenceClass];
}
