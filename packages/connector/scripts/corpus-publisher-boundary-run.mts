#!/usr/bin/env node
// Evidence run, not a unit test: drives the real McpStdioCorpusPublisher against the installed
// publisher bundle and temporary authoring roots, one write per kind plus a snapshot-marked root.
// Usage: node scripts/corpus-publisher-boundary-run.mts <path-to-installed-publisher-server.mjs>
import { existsSync } from "node:fs";
import { join } from "node:path";
import type { CorpusWriteActionPayload, CorpusWriteActionResult } from "@cairn/contract/fleet";
import { McpStdioCorpusPublisher } from "../src/corpus/publisher.ts";
import {
  SANDBOX_PAYLOADS,
  createPublisherSandbox,
  publisherCommandFrom,
  type SandboxOptions,
} from "./corpus-publisher-sandbox.mts";

const CALL_DEADLINE_MS = 60_000;

type Expectation = Readonly<{
  label: string;
  payload: CorpusWriteActionPayload;
  outcome: CorpusWriteActionResult["outcome"];
  refusal?: string;
}>;

const command = publisherCommandFrom(process.argv);
let failures = 0;

function summarizeDocumentResult(result: CorpusWriteActionResult, landed: boolean | undefined): string {
  if (result.outcome === "written") return `${result.written.stagedRelativePath} bytes=${String(result.written.bytesWritten)} sha256=${result.written.contentSha256} on-disk=${String(landed)}`;
  if (result.outcome === "guard-refused") return result.refusal;
  if (result.outcome === "publisher-rejected") return `${result.code}: ${result.message.split("\n")[0] ?? ""}`;
  return "detail" in result ? result.detail.slice(0, 200) : "unexpected knowledge result";
}

async function run(sandboxOptions: SandboxOptions, expectations: readonly Expectation[]): Promise<void> {
  const sandbox = createPublisherSandbox(sandboxOptions);
  const publisher = new McpStdioCorpusPublisher(command, sandbox.environment);
  try {
    for (const expectation of expectations) {
      const result = await publisher.publish(expectation.payload, AbortSignal.timeout(CALL_DEADLINE_MS), CALL_DEADLINE_MS);
      const landed = result.outcome === "written"
        ? existsSync(join(sandbox.authoringRoot, result.written.stagedRelativePath))
        : undefined;
      const refusal = result.outcome === "guard-refused" ? result.refusal : undefined;
      const passed = result.outcome === expectation.outcome
        && (expectation.refusal === undefined || expectation.refusal === refusal)
        && landed !== false;
      failures += passed ? 0 : 1;
      const summary = summarizeDocumentResult(result, landed);
      process.stdout.write(`${passed ? "PASS" : "FAIL"} ${expectation.label}: ${result.outcome} ${summary}\n`);
    }
  } finally {
    sandbox.remove();
  }
}

process.stdout.write(`publisher bundle ${command.serverPath}\n`);
await run({}, [
  { label: "write", payload: SANDBOX_PAYLOADS.write, outcome: "written" },
  { label: "update in place", payload: SANDBOX_PAYLOADS.updateInPlace, outcome: "written" },
  { label: "update of a live note", payload: SANDBOX_PAYLOADS.updateStaged, outcome: "written" },
  { label: "topic proposal", payload: SANDBOX_PAYLOADS.topicProposal, outcome: "written" },
  { label: "handoff", payload: SANDBOX_PAYLOADS.handoffCreate, outcome: "written" },
  { label: "unknown topic", payload: SANDBOX_PAYLOADS.unknownTopic, outcome: "publisher-rejected" },
]);
await run({ snapshotMarker: true }, [
  {
    label: "write into a root carrying .snapshot.json",
    payload: SANDBOX_PAYLOADS.write,
    outcome: "guard-refused",
    refusal: "snapshot-marker-present",
  },
]);
process.stdout.write(failures === 0 ? "boundary run: all expectations held\n" : `boundary run: ${String(failures)} FAILED\n`);
process.exitCode = failures === 0 ? 0 : 1;
