import { readFile } from "node:fs/promises";
import { parseSetupPlaneReport } from "../packages/cli/src/setup-final-types.ts";
import { ProductAgentCheckError } from "./installed-product.mts";
import { outside, record } from "./outside-read.mts";

// The build selector and summary run before the CLI parser's dependencies exist.
export async function requireProductAgents(saved: string | undefined, selected: readonly string[]): Promise<void> {
  if (selected.length === 0 || selected.some(kind => kind !== "claude" && kind !== "codex")) {
    throw new ProductAgentCheckError("no-agents-selected");
  }
  if (!saved) throw new ProductAgentCheckError("agent-report-unreadable");
  const read = await outside(async (): Promise<unknown> => JSON.parse(await readFile(saved, "utf8")));
  const verification = read.kind === "found" && record(read.value) ? read.value.verification : undefined;
  const report = record(verification) ? verification.plane : undefined;
  if (!record(report) || report.version !== 1 || typeof report.ok !== "boolean"
    || !Array.isArray(report.machines) || !Array.isArray(report.results)) {
    throw new ProductAgentCheckError("agent-report-unreadable");
  }
  const results = report.results.filter(record);
  for (const kind of selected) {
    const result = results.find(row => row.kind === kind);
    if (!result || (result.cleanup !== "gone" && result.stage === "start")) {
      throw new ProductAgentCheckError(`${kind}-not-started`);
    }
    // Cleanup can finish after a failure at an earlier stage.
    if (result.cleanup !== "gone") throw new ProductAgentCheckError(`${kind}-not-stopped`);
    if (result.ok === false) throw new ProductAgentCheckError(`${kind}-check-failed`);
  }
  try {
    if (parseSetupPlaneReport(report, []).ok) return;
  } catch (error) {
    throw new ProductAgentCheckError("agent-report-unreadable", undefined, { cause: error });
  }
  throw new ProductAgentCheckError("agent-report-unreadable");
}
