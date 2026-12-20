import { createHash } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { validCalibrationThresholds } from "@cairn/critic-harness";
import { calibrationPanelIdentity } from "./command.ts";

type Plan = {
  approval: string; node: string; repo: string; promptFile: string; head: string; base: string;
  baseRemote: string; targetBranch: string; include: string[]; toolCapability: string; billing: string; panels: number[];
  soloRuns: number; timeoutMs: number; durationMs: number; spacingMs: number; recoveryMs: number;
  minLoad: number; maxLoad: number; minFreeBytes: number; maxSwapBytes: number; maxMemoryPressure: number;
};

function numberField(value: unknown, min: number, max: number, integer = true): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max &&
    (!integer || Number.isInteger(value));
}

function textField(value: unknown): value is string {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 1024;
}

function workloadFields(plan: Partial<Plan>): boolean {
  return [plan.approval, plan.node, plan.repo, plan.promptFile, plan.baseRemote, plan.targetBranch].every(textField) &&
    [plan.head, plan.base].every(commit => typeof commit === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(commit)) &&
    Array.isArray(plan.include) && plan.include.length > 0 && plan.include.every(textField) &&
    ["full", "degraded", "undetermined"].includes(plan.toolCapability ?? "");
}

function stepFields(plan: Partial<Plan>): boolean {
  return Array.isArray(plan.panels) && plan.panels[0] === 1 &&
    plan.panels.every((count, index, levels) => numberField(count, 1, 8) && (index === 0 || count > levels[index - 1]!)) &&
    numberField(plan.soloRuns, 1, 20) && numberField(plan.timeoutMs, 1, 1_200_000) &&
    numberField(plan.durationMs, 1, 7_200_000) && numberField(plan.spacingMs, 0, 300_000) &&
    numberField(plan.recoveryMs, 1, 600_000);
}

function smallText(file: string, limit: number): string {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > limit) throw new Error("Calibration input is too large");
  const data = readFileSync(file, "utf8");
  if (!data.trim() || Buffer.byteLength(data) > limit) throw new Error("Calibration input is empty or too large");
  return data;
}

export function panelArgs(plan: Plan, prompt: string, run: string): string[] {
  return ["--repo", plan.repo, "--prompt-file", prompt, "--request-id", run, "--target-branch", plan.targetBranch,
    "--base-remote", plan.baseRemote, "--timeout-ms", String(plan.timeoutMs), "--tool-capability", plan.toolCapability,
    ...plan.include.flatMap(id => ["--include", id])];
}

export function loadCalibrationPlan(file: string) {
  const plan = JSON.parse(smallText(file, 16_384)) as Partial<Plan> | null;
  if (!plan || !workloadFields(plan) || !stepFields(plan) || !validCalibrationThresholds(plan)) throw new Error("Invalid calibration plan");
  const validated = plan as Plan;
  if (!isAbsolute(validated.repo)) throw new Error("Calibration checkout path must be absolute");
  validated.repo = realpathSync.native(validated.repo);
  const promptFile = resolve(dirname(file), validated.promptFile);
  const prompt = smallText(promptFile, 256 * 1024);
  const panel = calibrationPanelIdentity(panelArgs(validated, promptFile, "calibration-identity"));
  if (validated.billing !== panel.billing) throw new Error("Calibration billing does not match the approved plan");
  const fingerprint = createHash("sha256").update(JSON.stringify(["review-calibration-v1", validated, prompt, panel.identity])).digest("hex");
  // Unknown input fields can expand past the recovery reader's limit when written as evidence.
  const { approval, node, repo, head, base, baseRemote, targetBranch, include, toolCapability, billing, panels, soloRuns, timeoutMs,
    durationMs, spacingMs, recoveryMs, minLoad, maxLoad, minFreeBytes, maxSwapBytes, maxMemoryPressure } = validated;
  const artifactPlan: Plan = { approval, node, repo, promptFile: validated.promptFile, head, base, baseRemote, targetBranch, include,
    toolCapability, billing, panels, soloRuns, timeoutMs, durationMs, spacingMs, recoveryMs, minLoad, maxLoad, minFreeBytes,
    maxSwapBytes, maxMemoryPressure };
  return { plan: artifactPlan, prompt, panel, fingerprint };
}
