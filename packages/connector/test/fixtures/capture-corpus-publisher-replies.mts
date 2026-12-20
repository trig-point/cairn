#!/usr/bin/env node
// Recaptures corpus-publisher-replies.json from a real publisher bundle against temporary roots.
// Usage: node capture-corpus-publisher-replies.mts <path-to-installed-publisher-server.mjs>
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CorpusWriteActionPayload } from "@cairn/contract/fleet";
import { callPublisherTool, type PublisherCommand } from "../../src/corpus/mcp-stdio.ts";
import { publisherToolCall } from "../../src/corpus/publisher-reply.ts";
import {
  SANDBOX_PAYLOADS,
  createPublisherSandbox,
  publisherCommandFrom,
  type SandboxOptions,
} from "../../scripts/corpus-publisher-sandbox.mts";

const CALL_DEADLINE_MS = 60_000;
const READY_LINE_PATTERN = /^\[cairn-mcp\] aidb server ready - (.*?) \(stdio\)/mu;
// Only the ready line and the audit lines are kept: the interpreter reads nothing else, and the
// bundle's other startup output names paths on the capturing machine.
const KEPT_STDERR_PATTERN = /^\[cairn-mcp (audit\]|\] aidb server ready)/u;

function keptStderr(stderr: string): string {
  return stderr.split("\n").filter((line) => KEPT_STDERR_PATTERN.test(line)).join("\n");
}

type CapturedCase = Readonly<{
  name: string;
  payload: CorpusWriteActionPayload;
  reply: Readonly<{ isError: boolean; text: string; stderr: string }>;
}>;

async function capture(
  command: PublisherCommand,
  sandboxOptions: SandboxOptions,
  named: ReadonlyArray<readonly [string, CorpusWriteActionPayload]>,
  serverVersions: Set<string>,
): Promise<CapturedCase[]> {
  const sandbox = createPublisherSandbox(sandboxOptions);
  const captured: CapturedCase[] = [];
  try {
    for (const [name, payload] of named) {
      const { toolName, toolArguments } = publisherToolCall(payload);
      const call = await callPublisherTool(
        command,
        toolName,
        toolArguments,
        AbortSignal.timeout(CALL_DEADLINE_MS),
        sandbox.environment,
      );
      serverVersions.add(`${call.serverVersion}; ${READY_LINE_PATTERN.exec(call.stderr)?.[1] ?? "no ready line"}`);
      captured.push({ name, payload, reply: { isError: call.isError, text: call.text, stderr: keptStderr(call.stderr) } });
    }
  } finally {
    sandbox.remove();
  }
  return captured;
}

const command = publisherCommandFrom(process.argv);
const serverVersions = new Set<string>();
const cases = [
  ...await capture(command, {}, [
    ["write", SANDBOX_PAYLOADS.write],
    ["update-in-place", SANDBOX_PAYLOADS.updateInPlace],
    ["update-staged", SANDBOX_PAYLOADS.updateStaged],
    ["topic-proposal", SANDBOX_PAYLOADS.topicProposal],
    ["handoff-create", SANDBOX_PAYLOADS.handoffCreate],
    ["unknown-topic", SANDBOX_PAYLOADS.unknownTopic],
    ["section-not-found", SANDBOX_PAYLOADS.missingSection],
  ], serverVersions),
  ...await capture(command, { snapshotMarker: true }, [
    ["snapshot-marker-present", SANDBOX_PAYLOADS.write],
  ], serverVersions),
  ...await capture(command, { canonicalHost: "not-this-machine" }, [
    ["not-canonical-host", SANDBOX_PAYLOADS.write],
  ], serverVersions),
];
if (serverVersions.size !== 1) {
  throw new Error(`expected one bundle revision across the capture, saw ${[...serverVersions].join(" | ")}`);
}
const outputPath = fileURLToPath(new URL("./corpus-publisher-replies.json", import.meta.url));
writeFileSync(outputPath, `${JSON.stringify({
  bundleRevision: [...serverVersions][0],
  capturedAt: new Date().toISOString(),
  cases,
}, null, 2)}\n`);
process.stdout.write(`captured ${String(cases.length)} replies from ${[...serverVersions][0] ?? ""} into ${outputPath}\n`);
