import { dispositionActions, dispositionSeverities } from "@cairn/contract/review-history-tools";
import type { DatabaseSync } from "node:sqlite";
import { AmbiguousRepoError, repoSpellingForWrite, resolveRepoSpellings } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { isISO8601DateTime } from "@cairn/contract/review-panel";
import { changeOneReviewRow } from "./write-round.ts";

type Action = (typeof dispositionActions)[number];
type SeverityClass = (typeof dispositionSeverities)[number];

export function isDispositionAction(value: unknown): value is Action {
  return dispositionActions.some((action) => action === value);
}

export function isDispositionSeverity(value: unknown): value is SeverityClass {
  return dispositionSeverities.some((severity) => severity === value);
}

export interface ClusterDispositionInput {
  readonly repo: string;
  readonly clusterKey: string;
  readonly action: Action;
  readonly appliedRemedy?: string | null | undefined;
  readonly failedFixHistory?: readonly string[] | null | undefined;
  readonly dismissalReason?: string | null | undefined;
  readonly dismissalExpiresAt?: string | null | undefined;
  readonly severityClass?: SeverityClass | null | undefined;
  readonly familyLabel?: string | null | undefined;
}

interface DispositionValues {
  readonly repo: string;
  readonly clusterKey: string;
  readonly identityKeyVersion: string;
  readonly action: Action;
  readonly appliedRemedy: string | null;
  readonly failedFixHistory: readonly string[] | null;
  readonly dismissalReason: string | null;
  readonly dismissalExpiresAt: string | null;
  readonly dismissedAt: string | null;
  readonly severityClass: SeverityClass | null;
  readonly familyLabel: string | null;
}

export interface StoredClusterDisposition extends DispositionValues {
  readonly identityKeyStatus: "current" | "version-mismatch";
  readonly dismissalStatus: "active" | "expired" | null;
  readonly recordedAt: string;
}

export type ClusterDispositionResult =
  | { readonly ok: true; readonly status: "recorded" | "updated" | "already_recorded";
      readonly repo: string; readonly clusterKey: string; readonly disposition: StoredClusterDisposition }
  | { readonly ok: false; readonly code: "INVALID_DISPOSITION" | "AMBIGUOUS_REPO"; readonly problems: readonly string[] };

interface DispositionRow {
  repo: string;
  cluster_key: string;
  identity_key_version: string;
  action: Action;
  applied_remedy: string | null;
  failed_fix_history_json: string | null;
  dismissal_reason: string | null;
  dismissal_expires_at: string | null;
  dismissed_at: string | null;
  severity_class: SeverityClass | null;
  family_label: string | null;
  recorded_at: string;
}

function exactIdentityKeyVersion(clusterKey: string): string {
  const versionMatch = /^(exact:v\d+):/u.exec(clusterKey);
  return versionMatch?.[1] ?? "unknown";
}

function invalid(...problems: string[]): ClusterDispositionResult {
  return { ok: false, code: "INVALID_DISPOSITION", problems };
}

export function dispositionProblems(patch: ClusterDispositionInput): string[] {
  const problems: string[] = [];
  if (patch.repo.length === 0) problems.push("repo must not be empty");
  if (patch.clusterKey.length === 0) problems.push("clusterKey must not be empty");
  if (!isDispositionAction(patch.action)) problems.push("unsupported disposition action");
  if (patch.severityClass != null && !isDispositionSeverity(patch.severityClass)) {
    problems.push("unsupported severityClass");
  }
  for (const field of ["appliedRemedy", "dismissalReason", "familyLabel"] as const) {
    if (patch[field] === "") problems.push(`${field} must not be empty when supplied`);
  }
  patch.failedFixHistory?.forEach((failedFix, index) => {
    if (failedFix === "") problems.push(`failedFixHistory[${index}] must not be empty`);
  });
  if (patch.dismissalExpiresAt != null && !isISO8601DateTime(patch.dismissalExpiresAt)) {
    problems.push("dismissalExpiresAt must be an ISO-8601 timestamp");
  }
  if (patch.action !== "dismiss" && (patch.dismissalReason != null || patch.dismissalExpiresAt != null)) {
    problems.push("dismissalReason and dismissalExpiresAt are only valid for the dismiss action");
  }
  return problems;
}

function fromRow(row: DispositionRow): DispositionValues {
  return {
    repo: row.repo,
    clusterKey: row.cluster_key,
    identityKeyVersion: row.identity_key_version,
    action: row.action,
    appliedRemedy: row.applied_remedy,
    failedFixHistory: row.failed_fix_history_json === null ? null : JSON.parse(row.failed_fix_history_json) as string[],
    dismissalReason: row.dismissal_reason,
    dismissalExpiresAt: row.dismissal_expires_at,
    dismissedAt: row.dismissed_at ?? (row.action === "dismiss" ? row.recorded_at : null),
    severityClass: row.severity_class,
    familyLabel: row.family_label,
  };
}

function patched<Value>(value: Value | null | undefined, stored: Value | null | undefined): Value | null {
  return value === undefined ? stored ?? null : value;
}

function applyPatch(patch: ClusterDispositionInput, repo: string, existing: DispositionValues | undefined, timestamp: string): DispositionValues {
  return {
    repo,
    clusterKey: patch.clusterKey,
    identityKeyVersion: existing?.identityKeyVersion ?? exactIdentityKeyVersion(patch.clusterKey),
    action: patch.action,
    appliedRemedy: patched(patch.appliedRemedy, existing?.appliedRemedy),
    failedFixHistory: patched(patch.failedFixHistory, existing?.failedFixHistory),
    dismissalReason: patched(patch.dismissalReason, existing?.dismissalReason),
    dismissalExpiresAt: patched(patch.dismissalExpiresAt, existing?.dismissalExpiresAt),
    dismissedAt: patch.action === "dismiss"
      ? (existing?.action === "dismiss" ? existing.dismissedAt : null) ?? timestamp
      : null,
    severityClass: patched(patch.severityClass, existing?.severityClass),
    familyLabel: patched(patch.familyLabel, existing?.familyLabel),
  };
}

function projectDisposition(values: DispositionValues, recordedAt: string, asOf: string): StoredClusterDisposition {
  const { clusterKey, identityKeyVersion, action, dismissalExpiresAt } = values;
  const dismissalStatus = action === "dismiss" && dismissalExpiresAt !== null
    ? Date.parse(dismissalExpiresAt) > Date.parse(asOf) ? "active" : "expired"
    : null;
  return {
    ...values, recordedAt, dismissalStatus,
    identityKeyStatus: identityKeyVersion === "exact:v1" && exactIdentityKeyVersion(clusterKey) === "exact:v1"
      ? "current" : "version-mismatch",
  };
}

export function readDisposition(row: DispositionRow, asOf: string): StoredClusterDisposition {
  const { recordedAt, dismissalStatus, identityKeyStatus, ...values } = projectDisposition(fromRow(row), row.recorded_at, asOf);
  return { ...values, identityKeyStatus, dismissalStatus, recordedAt };
}

function success(
  status: "recorded" | "updated" | "already_recorded",
  values: DispositionValues, recordedAt: string, asOf: string,
): ClusterDispositionResult {
  return { ok: true, status, repo: values.repo, clusterKey: values.clusterKey,
    disposition: projectDisposition(values, recordedAt, asOf) };
}

export function normalizeDispositionInput(input: ClusterDispositionInput): ClusterDispositionInput {
  return {
    ...input,
    repo: input.repo.trim(),
    clusterKey: input.clusterKey.trim(),
    appliedRemedy: input.appliedRemedy?.trim() ?? input.appliedRemedy,
    dismissalReason: input.dismissalReason?.trim() ?? input.dismissalReason,
    familyLabel: input.familyLabel?.trim() ?? input.familyLabel,
    failedFixHistory: input.failedFixHistory?.map((attempt) => attempt.trim()) ?? input.failedFixHistory,
  };
}

export function recordDispositionWithin(
  database: DatabaseSync, patch: ClusterDispositionInput, timestamp: string, counts: ReadonlyMap<string, number>,
): ClusterDispositionResult {
  const invalidPatch = dispositionProblems(patch);
  if (!isISO8601DateTime(timestamp)) invalidPatch.unshift("timestamp must be an ISO-8601 timestamp");
  if (invalidPatch.length > 0) return invalid(...invalidPatch);
  const repos = [...counts.keys()];
  const links = readRepoLinks(database);
  const resolution = resolveRepoSpellings(patch.repo, repos, links);
  const spellings = resolution.ok ? resolution.spellings :
    repos.filter((spelling) => spelling.trim().toLowerCase() === patch.repo.toLowerCase());
  const row = database.prepare(`SELECT * FROM review_cluster_disposition
    WHERE repo IN (${spellings.map(() => "?").join(", ")}) AND cluster_key = ?
    ORDER BY recorded_at DESC, repo DESC LIMIT 1`).get(...spellings, patch.clusterKey) as DispositionRow | undefined;
  const existing = row === undefined ? undefined : fromRow(row);

  let repo: string;
  try {
    repo = existing?.repo ?? repoSpellingForWrite(patch.repo, counts, links);
  } catch (cause) {
    if (!(cause instanceof AmbiguousRepoError)) throw cause;
    return { ok: false, code: "AMBIGUOUS_REPO", problems: [cause.message] };
  }
  const next = applyPatch(patch, repo, existing, timestamp);
  const problems = dispositionProblems(next);
  if (next.action === "dismiss") {
    if (!next.dismissalReason) problems.push("dismiss requires dismissalReason");
    if (!next.dismissalExpiresAt) problems.push("dismiss requires dismissalExpiresAt");
  }
  if (problems.length > 0) return invalid(...problems);
  if (row !== undefined && JSON.stringify(existing) === JSON.stringify(next)) {
    return success("already_recorded", next, row.recorded_at, timestamp);
  }
  const values = [
    next.action, next.appliedRemedy, next.failedFixHistory === null ? null : JSON.stringify(next.failedFixHistory),
    next.dismissalReason, next.dismissalExpiresAt, next.dismissedAt, next.severityClass, next.familyLabel, timestamp,
  ];
  if (row === undefined) {
    changeOneReviewRow(database.prepare(`INSERT INTO review_cluster_disposition
      (repo, cluster_key, identity_key_version, action, applied_remedy, failed_fix_history_json, dismissal_reason,
       dismissal_expires_at, dismissed_at, severity_class, family_label, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`), repo, next.clusterKey, next.identityKeyVersion, ...values);
  } else {
    changeOneReviewRow(database.prepare(`UPDATE review_cluster_disposition
      SET action = ?, applied_remedy = ?, failed_fix_history_json = ?, dismissal_reason = ?,
          dismissal_expires_at = ?, dismissed_at = ?, severity_class = ?, family_label = ?, recorded_at = ?
      WHERE repo = ? AND cluster_key = ?`), ...values, repo, next.clusterKey);
  }
  return success(row === undefined ? "recorded" : "updated", next, timestamp, timestamp);
}
