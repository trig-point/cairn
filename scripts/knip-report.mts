#!/usr/bin/env node

export type KnipRun = {
  error?: Error;
  signal: string | null;
  status: number | null;
  stderr: string;
  stdout: string;
};

export type KnipReport = {
  issues: readonly Record<string, unknown>[];
  files: readonly unknown[];
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNamedItem(value: unknown): value is string | { name: string } {
  if (typeof value === "string") {
    return value.length > 0;
  }
  return isRecord(value) && typeof value.name === "string" && value.name.length > 0;
}

function invalidReport(message: string): Error {
  return new Error(`knip returned an invalid JSON report: ${message}`);
}

function validateCategoryItems(
  categoryItems: unknown[],
  categoryName: string,
  issueFile: string,
): void {
  for (const [itemIndex, categoryItem] of categoryItems.entries()) {
    const itemMembers = Array.isArray(categoryItem) ? categoryItem : [categoryItem];
    for (const [memberIndex, itemMember] of itemMembers.entries()) {
      if (!isNamedItem(itemMember)) {
        throw invalidReport(
          `issue ${issueFile} category ${categoryName} item ${itemIndex}:${memberIndex} must have a non-empty name`,
        );
      }
    }
  }
}

function validateIssue(issueValue: unknown, issueIndex: number): Record<string, unknown> {
  if (!isRecord(issueValue) || typeof issueValue.file !== "string" || issueValue.file.length === 0) {
    throw invalidReport(`issue ${issueIndex} must have a non-empty file`);
  }

  for (const [categoryName, categoryValue] of Object.entries(issueValue)) {
    if (categoryName === "file") {
      continue;
    }
    if (!Array.isArray(categoryValue)) {
      throw new Error(
        `knip report issue ${issueValue.file} has non-array category ${categoryName}`,
      );
    }
    validateCategoryItems(categoryValue, categoryName, issueValue.file);
  }
  return issueValue;
}

function validateTopLevelFiles(fileValues: unknown[]): void {
  for (const [fileIndex, fileValue] of fileValues.entries()) {
    if (!isNamedItem(fileValue)) {
      throw invalidReport(`top-level files item ${fileIndex} must have a non-empty name`);
    }
  }
}

function parseReport(rawReport: string): KnipReport {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(rawReport) as unknown;
  } catch (error: unknown) {
    throw new Error("knip produced an unparseable JSON report", { cause: error });
  }

  if (!isRecord(parsedValue) || !Array.isArray(parsedValue.issues)) {
    throw new Error("knip report missing required issues array");
  }

  const issues = parsedValue.issues.map((issueValue, issueIndex) =>
    validateIssue(issueValue, issueIndex),
  );
  const files = "files" in parsedValue ? parsedValue.files : [];
  if (!Array.isArray(files)) {
    throw invalidReport("top-level files must be an array when present");
  }
  validateTopLevelFiles(files);
  return { issues, files };
}

function itemName(itemValue: unknown): string {
  if (typeof itemValue === "string") {
    return itemValue;
  }
  if (isRecord(itemValue) && typeof itemValue.name === "string") {
    return itemValue.name;
  }
  throw invalidReport("reported item must have a name");
}

function normalizedPath(pathValue: string): string {
  return pathValue.replaceAll("\\", "/");
}

function signatureForItem(categoryName: string, issueFile: string, itemValue: unknown): string {
  const reportedName = normalizedPath(itemName(itemValue));
  if (categoryName === "files") {
    return `${categoryName}:${reportedName}`;
  }
  return `${categoryName}:${normalizedPath(issueFile)}:${reportedName}`;
}

function addIssueSignatures(
  signatureSet: Set<string>,
  issueValue: Record<string, unknown>,
): void {
  const issueFile = issueValue.file;
  if (typeof issueFile !== "string") {
    throw invalidReport("issue file must be a string");
  }

  for (const [categoryName, categoryValue] of Object.entries(issueValue)) {
    if (categoryName === "file" || !Array.isArray(categoryValue)) {
      continue;
    }
    for (const categoryItem of categoryValue) {
      const itemMembers = Array.isArray(categoryItem) ? categoryItem : [categoryItem];
      for (const itemMember of itemMembers) {
        signatureSet.add(signatureForItem(categoryName, issueFile, itemMember));
      }
    }
  }
}

export function knipIssueSignatures(report: KnipReport): string[] {
  const signatureSet = new Set<string>();
  for (const issueValue of report.issues) {
    addIssueSignatures(signatureSet, issueValue);
  }
  for (const fileValue of report.files) {
    signatureSet.add(signatureForItem("files", "", fileValue));
  }
  return [...signatureSet].sort();
}

export function readKnipReport(knipRun: KnipRun): KnipReport {
  if (knipRun.error !== undefined) {
    throw knipRun.error;
  }
  if (knipRun.signal !== null) {
    throw new Error(`knip terminated by signal ${knipRun.signal}: ${knipRun.stderr.trim()}`);
  }
  if (knipRun.status === null) {
    throw new Error(`knip exited without a status: ${knipRun.stderr.trim()}`);
  }
  if (knipRun.stdout.trim().length === 0) {
    if (knipRun.status !== 0) {
      throw new Error(`knip exited ${knipRun.status} without a JSON report`);
    }
    throw new Error("knip produced no JSON output");
  }
  return parseReport(knipRun.stdout);
}
