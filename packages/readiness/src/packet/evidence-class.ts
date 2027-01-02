export const VERIFICATION_STEP_KINDS = [
  "review_round",
  "test_step",
  "risk_check",
  "repair_check",
  "design_decision_check",
  "adapter_verification",
  "operator_acknowledgement",
  "repo_recon_receipt",
  "research_fanout_receipt",
  "real_run",
] as const;

export const EVIDENCE_CLASSES = [
  "run_trace",
  "panel_verdict",
  "seat_scorecard",
  "merge_outcome",
  "audit_result",
  "seed_adjudication",
  "fidelity_event",
  "forge_audit_event",
  ...VERIFICATION_STEP_KINDS,
] as const;

export type EvidenceClass = (typeof EVIDENCE_CLASSES)[number];

export const IDENTITY_ROLES = [
  "producerKind", "producerId", "invocationId", "panelRunId", "seatId", "operatorId",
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
  review_round: declare("review_round", 90 * DAY_MS, BASE_IDENTITY_ROLES),
  test_step: declare("test_step", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  risk_check: declare("risk_check", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  repair_check: declare("repair_check", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  design_decision_check: declare("design_decision_check", 30 * DAY_MS, BASE_IDENTITY_ROLES),
  adapter_verification: declare("adapter_verification", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  operator_acknowledgement: declare("operator_acknowledgement", 90 * DAY_MS, Object.freeze([...BASE_IDENTITY_ROLES, "operatorId"])),
  repo_recon_receipt: declare("repo_recon_receipt", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  research_fanout_receipt: declare("research_fanout_receipt", 7 * DAY_MS, BASE_IDENTITY_ROLES),
  real_run: declare("real_run", 30 * DAY_MS, BASE_IDENTITY_ROLES),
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
