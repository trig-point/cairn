import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join, relative, sep } from "node:path";

export const ESLINT_BASELINE_PATH = "scripts/eslint-baseline.json";

export const repositoryPath = (root: string, filePath: string) => relative(root, filePath).split(sep).join("/");

/** A warning's row in the ESLint baseline. */
export function warningSignature(root: string, filePath: string, message: { ruleId: string | null; message: string }): string {
  return `${repositoryPath(root, filePath)} :: ${message.ruleId ?? "unclassified"} :: ${message.message.replace(/\s+/gu, " ").trim()}`;
}

export type BaseSignatures =
  | { kind: "present"; signatures: string[] }
  | { kind: "absent" }
  | { kind: "unresolved" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseSignatures(rawContent: string, source: string): string[] {
  const parsedValue: unknown = JSON.parse(rawContent) as unknown;
  if (!isRecord(parsedValue) || !Array.isArray(parsedValue.signatures)) {
    throw new Error(`${source} must contain a signatures array`);
  }

  const signatures = parsedValue.signatures;
  if (signatures.some((signature) => typeof signature !== "string" || signature.length === 0)) {
    throw new Error(`${source} signatures must be non-empty strings`);
  }

  const typedSignatures = signatures as string[];
  const uniqueSignatures = new Set(typedSignatures);
  if (uniqueSignatures.size !== typedSignatures.length) {
    throw new Error(`${source} contains duplicate signatures`);
  }

  const sortedSignatures = [...typedSignatures].sort();
  if (sortedSignatures.some((signature, signatureIndex) => signature !== typedSignatures[signatureIndex])) {
    throw new Error(`${source} signatures must be sorted`);
  }

  return typedSignatures;
}

export function readCommittedSignatures(repositoryRoot: string, repositoryPath: string): string[] {
  return parseSignatures(
    readFileSync(join(repositoryRoot, repositoryPath), "utf8"),
    repositoryPath,
  );
}

function runGit(repositoryRoot: string, argumentsList: string[]) {
  const gitRun = spawnSync("git", argumentsList, {
    cwd: repositoryRoot,
    encoding: "utf8",
    windowsHide: true,
  });
  if (gitRun.error) {
    throw gitRun.error;
  }
  return gitRun;
}

export function readBaseSignatures(
  repositoryRoot: string,
  repositoryPath: string,
  baseReference: string,
): BaseSignatures {
  const referenceCheck = runGit(repositoryRoot, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${baseReference}^{commit}`,
  ]);
  if (referenceCheck.status !== 0) {
    return { kind: "unresolved" };
  }

  const pathCheck = runGit(repositoryRoot, [
    "ls-tree",
    "--name-only",
    baseReference,
    "--",
    repositoryPath,
  ]);
  if (pathCheck.status !== 0) {
    throw new Error(`git ls-tree failed for ${baseReference}:${repositoryPath}`);
  }
  if (pathCheck.stdout.trim().length === 0) {
    return { kind: "absent" };
  }

  const fileRead = runGit(repositoryRoot, ["show", `${baseReference}:${repositoryPath}`]);
  if (fileRead.status !== 0) {
    throw new Error(`git show failed for ${baseReference}:${repositoryPath}`);
  }
  return {
    kind: "present",
    signatures: parseSignatures(fileRead.stdout, `${repositoryPath} on ${baseReference}`),
  };
}

function toUniqueSet(signatures: string[], source: string): Set<string> {
  const signatureSet = new Set(signatures);
  if (signatureSet.size !== signatures.length) {
    throw new Error(`${source} contains duplicate signatures`);
  }
  return signatureSet;
}

export function baselineProblems(
  currentSignatures: string[],
  committedSignatures: string[],
  baseSignatures: BaseSignatures,
  files?: Set<string>,
): string[] {
  const currentSet = toUniqueSet(currentSignatures, "current findings");
  const committedSet = toUniqueSet(committedSignatures, "committed baseline");
  const problems: string[] = [];

  for (const signature of currentSet) {
    if (!committedSet.has(signature)) {
      problems.push(`NEW finding: ${signature}`);
    }
  }
  for (const signature of committedSet) {
    if ((!files || files.has(signature.split(" :: ")[0] ?? "")) && !currentSet.has(signature)) {
      problems.push(`stale baseline entry: ${signature}`);
    }
  }

  if (baseSignatures.kind === "unresolved") {
    problems.push("base reference does not resolve; shrink-only comparison cannot run");
  } else if (baseSignatures.kind === "absent") {
    if (committedSet.size > 0) {
      problems.push("bootstrap baseline must be empty");
    }
  } else {
    const baseSet = toUniqueSet(baseSignatures.signatures, "base baseline");
    for (const signature of committedSet) {
      if (!baseSet.has(signature)) {
        problems.push(`baseline entry added against base: ${signature}`);
      }
    }
  }

  return problems;
}
