type DependencySeverity = "error" | "warn" | "info" | "ignore";

export type DependencyViolation = {
  from: string;
  rule: { name: string; severity: DependencySeverity };
  to?: string;
  type?: string;
  cycle?: DependencyCycleEntry[];
};

type DependencyCycleEntry = {
  name: string;
};

type DependencyReportSummary = {
  violations: DependencyViolation[];
  error: number;
  warn: number;
  info: number;
  ignore: number;
};

export type DependencyReport = {
  modules: unknown[];
  summary: DependencyReportSummary;
};

export type DependencyCruiseRun = {
  error?: Error;
  signal: string | null;
  status: number | null;
  stderr: string;
  stdout: string;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isDependencySeverity(value: unknown): value is DependencySeverity {
  return value === "error" || value === "warn" || value === "info" || value === "ignore";
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function isDependencyCycleEntry(value: unknown): value is DependencyCycleEntry {
  return isRecord(value) && typeof value.name === "string";
}

function isDependencyViolation(value: unknown): value is DependencyViolation {
  return (
    isRecord(value) &&
    typeof value.from === "string" &&
    isRecord(value.rule) &&
    typeof value.rule.name === "string" &&
    isDependencySeverity(value.rule.severity) &&
    (value.to === undefined || typeof value.to === "string") &&
    (value.type === undefined || typeof value.type === "string") &&
    (value.cycle === undefined ||
      (Array.isArray(value.cycle) && value.cycle.every((cycleEntry) => isDependencyCycleEntry(cycleEntry))))
  );
}

function countViolationsBySeverity(
  violations: DependencyViolation[],
): Record<DependencySeverity, number> {
  const counts = { error: 0, warn: 0, info: 0, ignore: 0 };
  for (const violation of violations) {
    counts[violation.rule.severity] += 1;
  }
  return counts;
}

function parseReport(rawReport: string): DependencyReport {
  const parsedReport: unknown = JSON.parse(rawReport) as unknown;
  if (
    parsedReport === null ||
    typeof parsedReport !== "object" ||
    !("modules" in parsedReport) ||
    !Array.isArray(parsedReport.modules) ||
    !("summary" in parsedReport) ||
    !isRecord(parsedReport.summary) ||
    !("violations" in parsedReport.summary) ||
    !Array.isArray(parsedReport.summary.violations) ||
    !parsedReport.summary.violations.every((violation) => isDependencyViolation(violation)) ||
    !isNonNegativeInteger(parsedReport.summary.error) ||
    !isNonNegativeInteger(parsedReport.summary.warn) ||
    !isNonNegativeInteger(parsedReport.summary.info) ||
    !isNonNegativeInteger(parsedReport.summary.ignore)
  ) {
    throw new Error("dependency-cruiser returned an invalid JSON report");
  }
  if (parsedReport.modules.length === 0) {
    throw new Error("dependency-cruiser analyzed no modules; the gate cannot succeed empty");
  }

  const report = parsedReport as DependencyReport;
  const violationCounts = countViolationsBySeverity(report.summary.violations);
  if (
    report.summary.error !== violationCounts.error ||
    report.summary.warn !== violationCounts.warn ||
    report.summary.info !== violationCounts.info ||
    report.summary.ignore !== violationCounts.ignore
  ) {
    throw new Error(
      `dependency-cruiser report summary counts do not match violations: errors=${report.summary.error}, warnings=${report.summary.warn}, informational=${report.summary.info}, ignored=${report.summary.ignore}, violations=${report.summary.violations.length}`,
    );
  }
  return report;
}

export function dependencyViolationSignature(violation: DependencyViolation): string {
  const normalizedType = violation.type ?? "dependency";
  const cyclePath = violation.cycle?.map((cycleEntry) => cycleEntry.name) ?? [];
  return JSON.stringify([
    violation.rule.name,
    normalizedType,
    violation.from,
    violation.to ?? "",
    cyclePath,
  ]);
}

function dependencyCruiserToolFailure(depcruiseRun: DependencyCruiseRun): Error {
  const status = depcruiseRun.status ?? "without a status";
  const stderr = depcruiseRun.stderr.trim();
  const detail = stderr.length > 0 ? `: ${stderr}` : "";
  return new Error(`dependency-cruiser tool failure: exited ${status}${detail}`);
}

export function readDependencyReport(depcruiseRun: DependencyCruiseRun): DependencyReport {
  if (depcruiseRun.error !== undefined) {
    throw depcruiseRun.error;
  }
  if (depcruiseRun.signal !== null) {
    throw new Error(
      `dependency-cruiser terminated by signal ${depcruiseRun.signal}: ${depcruiseRun.stderr.trim()}`,
    );
  }
  if (depcruiseRun.status === null) {
    throw dependencyCruiserToolFailure(depcruiseRun);
  }
  if (depcruiseRun.stdout.trim().length === 0) {
    if (depcruiseRun.status !== 0) {
      throw dependencyCruiserToolFailure(depcruiseRun);
    }
    throw new Error(`dependency-cruiser produced no JSON output: ${depcruiseRun.stderr.trim()}`);
  }
  if (depcruiseRun.status !== 0) {
    try {
      return parseReport(depcruiseRun.stdout);
    } catch (error) {
      throw new Error(dependencyCruiserToolFailure(depcruiseRun).message, { cause: error });
    }
  }
  return parseReport(depcruiseRun.stdout);
}
