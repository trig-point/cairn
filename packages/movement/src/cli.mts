#!/usr/bin/env node

import {
  commitSession,
  exportSession,
  getSessionMoveStatus,
  importSession,
  InvalidArgumentError,
  type CommitResult,
  type ExportResult,
  type ImportResult,
  type ReceiptObserver,
} from "./movement.ts";
import { bundleSessionId, refusePaidMove, statusResumeLine } from "./paid-refusal.ts";

function requiredFlag(argumentsList: readonly string[], flagName: string): string {
  const matchingIndexes = argumentsList
    .map((argumentValue, argumentIndex) => (argumentValue === flagName ? argumentIndex : -1))
    .filter((argumentIndex) => argumentIndex >= 0);
  if (matchingIndexes.length !== 1) {
    throw new InvalidArgumentError(`expected exactly one ${flagName} flag`);
  }
  const flagIndex = matchingIndexes[0]!;
  const flagValue = argumentsList[flagIndex + 1];
  if (flagValue === undefined || flagValue.startsWith("--")) {
    throw new InvalidArgumentError(`missing ${flagName} value`);
  }
  return flagValue;
}

function printUsage(): void {
  console.log("Usage:");
  console.log("  cairn-move export <session-id> --claude-home <dir> --project-cwd <path> --out <bundle-dir>");
  console.log("  cairn-move import <bundle-dir> --claude-home <dir> --project-cwd <path>");
  console.log("  cairn-move commit <bundle-dir> --claude-home <source-dir>");
  console.log("  cairn-move status <session-id> --claude-home <dir>");
}

function printExportResult(result: ExportResult): void {
  console.log(`Exported session ${result.manifest.sessionId}`);
  console.log(`Rewrites: ${result.rewriteCount} path references rewritten`);
  console.log(`Model stamp: ${result.manifest.model}`);
  console.log(`Bundle size: ${result.bundleBytes} bytes`);
  const excludedFiles = result.manifest.excludedPaths;
  console.log(
    `Excluded machine-specific files: ${excludedFiles.length === 0 ? "none" : excludedFiles.join(", ")}`,
  );
}

function printImportResult(result: ImportResult): void {
  console.log(`Imported session ${result.manifest.sessionId}`);
  console.log(
    `Hash verification: passed (${result.filesChecked} files, SHA-256 after deterministic rewriting)`,
  );
  console.log(`Bundle size: ${result.bundleBytes} bytes`);
  if (result.headlessResumeExpected) {
    console.log("Headless resume expected to work: yes, bundle is within the configured size ceiling");
  } else {
    console.log(
      `Headless resume expected to work: no, bundle exceeds the ${result.manifest.headlessResumeMaxBytes}-byte ceiling; use an interactive resume`,
    );
  }
  console.log(`Resume command: ${result.resumeCommand}`);
  console.log(`Transfer receipt: ${result.receiptPath}`);
  if (result.claimReleaseDeferred) {
    console.log("Staging claim mutex release: deferred");
  }
}

function printCommitResult(result: CommitResult): void {
  console.log(`Committed session ${result.sessionId}`);
  console.log(`Tombstoned: ${result.tombstonedPaths.length} source locations`);
  console.log(`Marker: ${result.markerPath}`);
  console.log(
    `Registry repointing: ${result.repointedRegistryPaths.length === 0 ? "none" : result.repointedRegistryPaths.join(", ")}`,
  );
  if (result.claimReleaseDeferred) {
    console.log("Journal claim release: deferred");
  }
  for (const failure of result.journalCleanupFailures) {
    console.warn(`Journal cleanup deferred for ${failure}`);
  }
}

function printCommitReceipt(receipt: Parameters<ReceiptObserver>[0]): void {
  console.log(`Receipt target home: ${receipt.targetClaudeHome}`);
  console.log(`Receipt target cwd: ${receipt.targetProjectCwd}`);
  console.log(`Receipt timestamp: ${receipt.timestamp}`);
}

function printStatus(
  status: Awaited<ReturnType<typeof getSessionMoveStatus>>,
  resumeLine: string | undefined,
): void {
  if (status === undefined) {
    console.log("not moved");
    return;
  }
  console.log(`Target home: ${status.targetClaudeHome}`);
  console.log(`Target cwd: ${status.targetProjectCwd}`);
  if (resumeLine !== undefined) console.log(resumeLine);
  console.log(`Verification digest: ${status.verificationDigest}`);
  console.log(`Timestamp: ${status.timestamp}`);
}

async function run(argumentsList: readonly string[]): Promise<number> {
  const command = argumentsList[0];
  if (command === "--help" || command === undefined) {
    printUsage();
    return command === undefined ? 1 : 0;
  }
  if (command === "export") {
    const sessionId = argumentsList[1];
    if (sessionId === undefined) {
      throw new InvalidArgumentError("export requires a session id");
    }
    await refusePaidMove(sessionId, process.env);
    const result = await exportSession({
      sessionId,
      claudeHome: requiredFlag(argumentsList.slice(2), "--claude-home"),
      projectCwd: requiredFlag(argumentsList.slice(2), "--project-cwd"),
      out: requiredFlag(argumentsList.slice(2), "--out"),
    });
    printExportResult(result);
    return 0;
  }
  if (command === "import") {
    const bundle = argumentsList[1];
    if (bundle === undefined) {
      throw new InvalidArgumentError("import requires a bundle directory");
    }
    await refusePaidMove(await bundleSessionId(bundle), process.env);
    const result = await importSession({
      bundle,
      claudeHome: requiredFlag(argumentsList.slice(2), "--claude-home"),
      projectCwd: requiredFlag(argumentsList.slice(2), "--project-cwd"),
    });
    printImportResult(result);
    return 0;
  }
  if (command === "commit") {
    const bundle = argumentsList[1];
    if (bundle === undefined) {
      throw new InvalidArgumentError("commit requires a bundle directory");
    }
    await refusePaidMove(await bundleSessionId(bundle), process.env);
    const result = await commitSession({
      bundle,
      claudeHome: requiredFlag(argumentsList.slice(2), "--claude-home"),
      onReceiptVerified: printCommitReceipt,
    });
    printCommitResult(result);
    return 0;
  }
  if (command === "status") {
    const sessionId = argumentsList[1];
    if (sessionId === undefined) {
      throw new InvalidArgumentError("status requires a session id");
    }
    const status = await getSessionMoveStatus({
      sessionId,
      claudeHome: requiredFlag(argumentsList.slice(2), "--claude-home"),
    });
    printStatus(status, status === undefined ? undefined : await statusResumeLine(sessionId, status.resumeCommand, process.env));
    return 0;
  }
  throw new InvalidArgumentError(`unknown command: ${command}`);
}

try {
  process.exitCode = await run(process.argv.slice(2));
} catch (error: unknown) {
  console.error(`ABORT: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
