#!/usr/bin/env node
// Captures corpus-publisher-live-handoff-update.json: a real publisher creates a handoff in a
// temporary root, then aidb_update rewrites it live.
// Usage: node capture-live-handoff-update-reply.mts <path-to-publisher-server.mjs>
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { CorpusWriteActionPayload } from "@cairn/contract/fleet";
import { callPublisherTool } from "../../src/corpus/mcp-stdio.ts";
import { publisherToolCall } from "../../src/corpus/publisher-reply.ts";
import {
  SANDBOX_PAYLOADS,
  SANDBOX_SOURCE,
  createPublisherSandbox,
  publisherCommandFrom,
} from "../../scripts/corpus-publisher-sandbox.mts";

const CALL_DEADLINE_MS = 60_000;
const READY_LINE_PATTERN = /^\[cairn-mcp\] aidb server ready - (.*?) \(stdio\)/mu;
const KEPT_STDERR_PATTERN = /^\[cairn-mcp (audit\]|\] aidb server ready)/u;

const LIVE_HANDOFF_UPDATE = {
  kind: "update",
  relativePath: SANDBOX_PAYLOADS.handoffCreate.relativePath,
  mode: "replace",
  content: "# Sandbox handoff\n\nThe handoff, rewritten live by the sandbox run.\n",
  source: SANDBOX_SOURCE,
} as const satisfies CorpusWriteActionPayload;

function keptStderr(stderr: string): string {
  return stderr.split("\n").filter((line) => KEPT_STDERR_PATTERN.test(line)).join("\n");
}

const command = publisherCommandFrom(process.argv);
const sandbox = createPublisherSandbox();
try {
  const call = async (payload: CorpusWriteActionPayload) => {
    const { toolName, toolArguments } = publisherToolCall(payload);
    return callPublisherTool(command, toolName, toolArguments, AbortSignal.timeout(CALL_DEADLINE_MS), sandbox.environment);
  };
  const created = await call(SANDBOX_PAYLOADS.handoffCreate);
  if (created.isError) {
    throw new Error(`the handoff to update was not created: ${created.text}`);
  }
  const updated = await call(LIVE_HANDOFF_UPDATE);
  const outputPath = fileURLToPath(new URL("./corpus-publisher-live-handoff-update.json", import.meta.url));
  writeFileSync(outputPath, `${JSON.stringify({
    bundleRevision: `${updated.serverVersion}; ${READY_LINE_PATTERN.exec(updated.stderr)?.[1] ?? "no ready line"}`,
    capturedAt: new Date().toISOString(),
    cases: [{
      name: "update-live-handoff",
      payload: LIVE_HANDOFF_UPDATE,
      reply: { isError: updated.isError, text: updated.text, stderr: keptStderr(updated.stderr) },
    }],
  }, null, 2)}\n`);
  process.stdout.write(`captured the live handoff update reply into ${outputPath}\n`);
} finally {
  sandbox.remove();
}
