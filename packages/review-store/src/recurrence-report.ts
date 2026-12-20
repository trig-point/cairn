import type { ReviewRecurrenceReport, WarnedRecurrenceEvent } from "./query-recurrence.ts";
import type { StoredClusterDisposition } from "./write-disposition.ts";

type RecurrenceCluster = Extract<ReviewRecurrenceReport, {status: "ok"}>["clusters"][number];

type ReviewRecurrenceAlertReason =
  | "threshold"
  | "severity-bypass"
  | "new-member"
  | "dismissal-expired";

interface ReviewRecurrenceAlertCluster extends RecurrenceCluster {
  readonly alert: boolean;
  readonly alertReason: ReviewRecurrenceAlertReason | null;
  readonly alertReasons: readonly ReviewRecurrenceAlertReason[];
}

interface ReviewRecurrenceAlert {
  readonly repo: string;
  readonly clusterKey: string;
  readonly reason: ReviewRecurrenceAlertReason;
  readonly reasons: readonly ReviewRecurrenceAlertReason[];
  readonly priorDismissal: StoredClusterDisposition | null;
  readonly appliedRemedy: string | null;
  readonly failedFixHistory: readonly string[] | null;
}

export type ReviewRecurrenceAlertReport =
  | Extract<ReviewRecurrenceReport, {status: "no-data"}> & {
      readonly alerts: readonly [];
      readonly warnedRecurrences: readonly WarnedRecurrenceEvent[];
    }
  | Omit<Extract<ReviewRecurrenceReport, {status: "ok"}>, "clusters"> & {
      readonly clusters: readonly ReviewRecurrenceAlertCluster[];
      readonly alerts: readonly ReviewRecurrenceAlert[];
      readonly warnedRecurrences: readonly WarnedRecurrenceEvent[];
    };

interface AlertDecision {
  readonly reason: ReviewRecurrenceAlertReason;
  readonly reasons: readonly ReviewRecurrenceAlertReason[];
}

function timestampAfter(candidateTimestamp: string, referenceTimestamp: string): boolean {
  return Date.parse(candidateTimestamp) > Date.parse(referenceTimestamp);
}

function dismissalExpired(disposition: StoredClusterDisposition, asOf: string): boolean {
  return disposition.action === "dismiss" &&
    disposition.dismissalExpiresAt !== null &&
    Date.parse(disposition.dismissalExpiresAt) <= Date.parse(asOf);
}

function hasNewMemberAfterDismissal(
  cluster: RecurrenceCluster,
  disposition: StoredClusterDisposition,
): boolean {
  const dismissalBaseline = disposition.dismissedAt ?? disposition.recordedAt;
  return cluster.membersByPr.some(
    (member) => timestampAfter(member.firstSeenAt, dismissalBaseline),
  );
}

function policyReasons(cluster: RecurrenceCluster): ReviewRecurrenceAlertReason[] {
  const reasons: ReviewRecurrenceAlertReason[] = [];
  if (cluster.allTime.memberCount >= 2 && cluster.allTime.prCount >= 2) reasons.push("threshold");
  if (cluster.disposition !== null && cluster.disposition.severityClass !== null && cluster.allTime.observationCount >= 2) {
    reasons.push("severity-bypass");
  }
  return reasons;
}

function alertDecision(cluster: RecurrenceCluster, asOf: string): AlertDecision | null {
  const reasons = policyReasons(cluster);
  if (reasons.length === 0) return null;

  const disposition = cluster.disposition;
  const dismissal = disposition?.action === "dismiss" ? disposition : null;
  const expired = dismissal !== null && dismissalExpired(dismissal, asOf);
  const newMember = dismissal !== null && hasNewMemberAfterDismissal(cluster, dismissal);
  const recentOccurrence = cluster.windowed.observationCount > 0;

  if (dismissal !== null) {
    if (!expired && !newMember) return null;
  } else if (!recentOccurrence) {
    return null;
  }

  const alertReasons = [...reasons];
  if (expired) alertReasons.push("dismissal-expired");
  else if (newMember) alertReasons.push("new-member");
  const reason = expired
    ? "dismissal-expired"
    : newMember
      ? "new-member"
      : reasons.includes("severity-bypass")
        ? "severity-bypass"
        : "threshold";
  return {reason, reasons: alertReasons};
}

export function buildReviewRecurrenceAlertReport(
  recurrence: ReviewRecurrenceReport,
): ReviewRecurrenceAlertReport {
  if (recurrence.status === "no-data") {
    return {...recurrence, alerts: [], warnedRecurrences: recurrence.warnedRecurrences};
  }

  const alerts: ReviewRecurrenceAlert[] = [];
  const clusters = recurrence.clusters.map((cluster) => {
    const decision = alertDecision(cluster, recurrence.window.to);
    const alertCluster: ReviewRecurrenceAlertCluster = {
      ...cluster,
      alert: decision !== null,
      alertReason: decision?.reason ?? null,
      alertReasons: decision?.reasons ?? [],
    };
    if (decision !== null) {
      const dismissal = cluster.disposition?.action === "dismiss" ? cluster.disposition : null;
      alerts.push({
        repo: cluster.repo,
        clusterKey: cluster.clusterKey,
        reason: decision.reason,
        reasons: decision.reasons,
        priorDismissal: dismissal,
        appliedRemedy: cluster.disposition?.appliedRemedy ?? null,
        failedFixHistory: cluster.disposition?.failedFixHistory ?? null,
      });
    }
    return alertCluster;
  });

  return {...recurrence, clusters, alerts, warnedRecurrences: recurrence.warnedRecurrences};
}
