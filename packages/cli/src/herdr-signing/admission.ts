export interface SigningAdmission {
  readonly discovery: boolean;
  readonly adoption: boolean;
  readonly partialQuery: boolean;
  readonly transport: boolean;
  readonly import: boolean;
  readonly partition: boolean;
  readonly entitlements: boolean;
}

// Admission is reviewed code; runtime results files and environment values cannot change it.
export const PRODUCTION_SIGNING_ADMISSION: SigningAdmission = Object.freeze({
  // CAI-2270 M1: m1-locked.json and unlocked.json prove full-command refusal and enumeration.
  discovery: true,
  // CAI-2270 run 6 proves the captured ACL with apple: and validated codesign trust.
  adoption: true,
  // CAI-2270 run 5 proves this gate.
  partialQuery: true,
  // CAI-2270 run 5 proves this gate.
  transport: true,
  // CAI-2270 run 5 proves this gate.
  import: true,
  // CAI-2270 run 5 proves this narrow update.
  partition: true,
  // CAI-2062 retains the U9 real-tools proof.
  entitlements: true,
});

export function missingCreationProofs(admission: SigningAdmission): string[] {
  const missing: string[] = [];
  if (!admission.adoption) missing.push("U2 selected-key authorization");
  if (!admission.partialQuery) missing.push("U3 partial-certificate/empty-state");
  if (!admission.transport) missing.push("U4 stdin transport");
  if (!admission.import) missing.push("U6 openssl/import/read-back");
  if (!admission.partition) missing.push("U7 single-key update/unchanged decoy");
  return missing;
}
