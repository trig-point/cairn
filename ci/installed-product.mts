import { randomUUID } from "node:crypto";
import { appendFile } from "node:fs/promises";
import { join } from "node:path";
import { isEntry } from "../packages/journeys/support/driver-entry.mts";
import { otherChoice, withoutCodex } from "../packages/journeys/support/only-claude.mts";
import { isInstallMachine, parseReceiptJson, parseStageReceipt, readReceiptFile, sameInstallMachine, writeInstallJson, writeReceiptFile, type InstallMachine, type InstallPlatform } from "../packages/journeys/support/install-stage-receipts.mts";

export const productStages = ["access", "browser-claude", "browser-codex", "agent-start-stop", "cli-lifecycle"] as const;
const unwired = ["live-gateway", "adoption", "deployed-windows-host", "deployed-macos-host"];
const pairFixtures = [
  ["pair-windows-host", "member", "PAIR_WINDOWS_HOST"],
  ["pair-macos-host", "host", "PAIR_MACOS_HOST"],
] as const;
type PairStage = typeof pairFixtures[number][0];
type PairRole = typeof pairFixtures[number][1];
const pairStages = { host: ["member-join", "member-approval", "member-finished"], member: ["install", "uninstall", "verify"] };
type PairReceipt = InstallMachine & { stage: PairStage; role: PairRole } &
  ({ outcome: "passed" } | { outcome: "failed"; firstError: string; failedStage: string });
const fixtureUnavailable = "fixture identity unavailable";
export type ProductStage = typeof productStages[number];
type ProductReceipt = InstallMachine & { stage: ProductStage; outcome: "passed" | "failed"; injected?: true; errorCode?: string; withoutCodex?: true };

export type AdoptMode = "running" | "stopped";

export function adoptMode(value: string | undefined): AdoptMode | undefined {
  if (value === undefined || value === "" || value === "none") return undefined;
  if (value === "running" || value === "stopped") return value;
  throw new Error("CAIRN_MEMBER_ADOPT must be none, running or stopped");
}

function isAgentStartStopCode(value: unknown): value is string {
  return typeof value === "string" && /^(?:no-agents-selected|agent-report-unreadable|(?:claude|codex)-(?:not-started|not-stopped|check-failed))$/u.test(value);
}

export class ProductAgentCheckError extends Error {
  readonly code: string;

  constructor(code: string, message = code, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

export function requireProductDispatch(env = process.env): void {
  if (env.GITHUB_REF !== "refs/heads/main" || env.GITHUB_RUN_ATTEMPT !== "1"
    || !/^[a-f0-9]{40}$/u.test(env.REQUESTED_BUILD ?? "") || !["off", "claude"].includes(env.PRODUCT_BROWSER_FAILURE ?? "")) {
    throw new Error("Installed product requires main, a fresh dispatch and an exact build");
  }
}

function productMachine(value: unknown, platform: InstallPlatform, env = process.env): InstallMachine | undefined {
  return isInstallMachine(value) && Object.keys(value).length === 6 && value.platform === platform
    && value.build === env.CAIRN_INSTALL_BUILD && value.run === env.GITHUB_RUN_ID
    && value.attempt === env.GITHUB_RUN_ATTEMPT ? value : undefined;
}

export async function recordPairFixture(image: string, instance: string, env = process.env): Promise<void> {
  const machine = productMachine({ platform: "macos", run: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT,
    image, instance, build: env.CAIRN_INSTALL_BUILD }, "macos", env);
  if (!machine || !env.GITHUB_OUTPUT || env.GITHUB_RUN_ATTEMPT !== "1") throw new Error("Pair fixture identity unavailable");
  await appendFile(env.GITHUB_OUTPUT, `pair_machine=${JSON.stringify(machine)}\n`);
}

const memberError = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0 && value.length <= 320 && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(value);

export function windowsPairEvidence<TDetail extends string>(detail: TDetail, env = process.env) {
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, CAIRN_INSTALL_BUILD: build } = env;
  if (attempt !== "1" || !run || !/^[1-9][0-9]*$/u.test(run) || !build || !/^[a-f0-9]{40}$/u.test(build)) return undefined;
  return { run, attempt, build, detail };
}

export function isWindowsMemberError(value: unknown): value is string {
  return value === "Uninstall did not confirm completion" || value === "Member uninstall did not confirm host revocation";
}

export function readWindowsPairEvidence<TDetail extends string>(
  value: unknown, validDetail: (detail: unknown) => detail is TDetail, env = process.env,
) {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 4) return undefined;
  const evidence = value as Record<string, unknown>;
  if (!validDetail(evidence.detail)) return undefined;
  const expected = windowsPairEvidence(evidence.detail, env);
  if (expected && evidence.run === expected.run && evidence.attempt === expected.attempt && evidence.build === expected.build) return expected;
  return undefined;
}

export function recordMacHostMemberError(report: { memberFailure?: string; stages: Record<string, number> }, stage: string, message: string): void {
  report.stages[stage] = 1;
  report.memberFailure ??= message === "Member revoke unconfirmed" || message === "The installed Mac host did not export its join address"
    || /^Windows member finished with (?:failure|timed_out|cancelled)$/u.test(message) ? message : `${stage} failed`;
}

export async function recordMacPairOutcome(
  identity: string | undefined, role: PairRole,
  report: { image: string; stages: Record<string, number>; uninstallFailure?: string; memberFailure?: string },
  checksPassed: boolean, env = process.env,
): Promise<void> {
  if (!identity) return;
  const machine = productMachine(parseReceiptJson(identity), "macos", env);
  if (!machine || machine.image !== report.image || env.GITHUB_RUN_ATTEMPT !== "1") return;
  const stages = role === "member" && adoptMode(env.CAIRN_MEMBER_ADOPT) !== undefined
    ? ["install", "adopt", "uninstall", "verify"] : pairStages[role];
  const failed = stages.find(stage => report.stages[stage] !== undefined && report.stages[stage] !== 0);
  if (!failed && stages.some(stage => report.stages[stage] === undefined)) return;
  if (!env.GITHUB_OUTPUT) throw new Error("Pair receipt output is missing");
  const stage = role === "host" ? "pair-macos-host" : "pair-windows-host";
  const detail = role === "host" ? report.memberFailure : failed === "uninstall" ? report.uninstallFailure : undefined;
  const firstError = memberError(detail) ? detail : failed
    ? `${failed} failed (exit ${report.stages[failed]})` : "Member lifecycle confirmation failed";
  const receipt: PairReceipt = failed || !checksPassed
    ? { ...machine, stage, role, outcome: "failed", firstError, failedStage: failed ?? "confirmation" }
    : { ...machine, stage, role, outcome: "passed" };
  await appendFile(env.GITHUB_OUTPUT, `pair_receipt=${JSON.stringify(receipt)}\n`);
}

export async function recordMacHostPairOutcome(report: Parameters<typeof recordMacPairOutcome>[2], passed: boolean, env = process.env): Promise<void> {
  const directory = env.CAIRN_INSTALL_CONTROLLER_RECEIPTS;
  if (!env.CAIRN_PRODUCT_BROWSER_FAILURE || !env.CAIRN_PAIR_STARTED || !directory) return;
  const machine = productMachine(await readReceiptFile(join(directory, "machine.json")), "macos", env);
  if (machine) await recordMacPairOutcome(JSON.stringify(machine), "host", report, passed, env);
}

export function pairRevokeConfirmed(text: string): boolean {
  const [scan, ...events] = text.trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
  return scan?.scan === "complete" && events.some((event, index) => event.action === "self-revoke" && event.outcome === "committed"
    && events.slice(0, index).some(prior => prior.action === "control-admit"));
}

function parsePairReceipt(value: unknown, stage: PairStage, role: PairRole, machine: InstallMachine): PairReceipt | undefined {
  if (!isInstallMachine(value) || !sameInstallMachine(value, machine) || value.stage !== stage || value.role !== role) return undefined;
  const fields = Object.keys(value).length;
  if (value.outcome === "passed" && fields === 9 || value.outcome === "failed" && fields === 11 && memberError(value.firstError)
    && (value.failedStage === "confirmation" || role === "member" && value.failedStage === "adopt" || pairStages[role].some(name => name === value.failedStage)))
    return value as PairReceipt;
  return undefined;
}

export function parseProductReceipt(value: unknown, stage: string, machine: InstallMachine): ProductReceipt | undefined {
  if (!productStages.some(name => name === stage) || !isInstallMachine(value) || !sameInstallMachine(value, machine) || value.stage !== stage
    || (value.outcome !== "passed" && value.outcome !== "failed") || ("withoutCodex" in value && value.withoutCodex !== true)) return undefined;
  const fields = Object.keys(value).length - Number("withoutCodex" in value);
  if ("injected" in value) {
    if (value.injected !== true || value.outcome !== "failed" || stage !== "browser-claude" || fields !== 9) return undefined;
  } else if ("errorCode" in value) {
    if (value.outcome !== "failed" || stage !== "agent-start-stop" || !isAgentStartStopCode(value.errorCode) || fields !== 9) return undefined;
  } else if (fields !== 8) return undefined;
  return value as ProductReceipt;
}

export async function writeMacProductReceiptBundle(directory: string, machine: InstallMachine, rows: { stage: string; json: string }[], output: string) {
  const paths = [join(directory, "machine.json")];
  const readyPath = join(directory, "machine-ready.json"), ready = parseStageReceipt(await readReceiptFile(readyPath));
  if (ready?.stage === "machine-ready" && sameInstallMachine(ready, machine)) paths.push(readyPath);
  for (const row of rows) {
    const receipt = parseProductReceipt(parseReceiptJson(row.json), row.stage, machine);
    if (!receipt) continue;
    const filename = `${receipt.stage}.json`;
    await writeReceiptFile(directory, filename, receipt);
    paths.push(join(directory, filename));
  }
  const delimiter = randomUUID();
  await appendFile(output, `receipt_paths<<${delimiter}\n${paths.join("\n")}\n${delimiter}\n`);
}

async function recordProduct(stage: ProductStage, outcome: ProductReceipt["outcome"], detail?: Pick<ProductReceipt, "injected" | "errorCode">): Promise<void> {
  const env = process.env;
  if (!env.CAIRN_PRODUCT_BROWSER_FAILURE) return;
  const directory = env.CAIRN_INSTALL_RECEIPT_DIR;
  if (!directory) throw new Error("Product receipt directory is missing");
  const machine = productMachine(parseReceiptJson(env.CAIRN_INSTALL_RECEIPT_MACHINE ?? ""), "macos");
  if (!machine) throw new Error("Product fixture identity is missing");
  const receipt: ProductReceipt = { ...machine, stage, outcome, ...(withoutCodex(env) ? { withoutCodex: true } : {}), ...detail };
  await writeReceiptFile(directory, `${stage}.json`, receipt);
}

export async function recordProductStep(step: string, failed: boolean, error?: unknown): Promise<void> {
  const stage = step === "machine-check" ? "agent-start-stop" : step === "journey" ? "cli-lifecycle" : step === "access" ? "access" : undefined;
  const errorCode = stage === "agent-start-stop" && failed && error instanceof ProductAgentCheckError && isAgentStartStopCode(error.code) ? error.code : undefined;
  if (stage) await recordProduct(stage, failed ? "failed" : "passed", errorCode ? { errorCode } : undefined);
}

export async function recordProductBrowser(results: ReadonlyMap<string, string>, verificationFailed: boolean): Promise<void> {
  for (const kind of ["claude", "codex"] as const) {
    const result = results.get(kind);
    if (result === "passed") await recordProduct(`browser-${kind}`, verificationFailed ? "failed" : "passed");
    else if (result?.startsWith("failed at ")) await recordProduct(`browser-${kind}`, "failed", result.endsWith(" (forced)") ? { injected: true } : undefined);
  }
}

type MemberRow = { label: string; outcome: "passed" | "failed" | "not tested"; detail?: string; cleanup: "confirmed" | "unconfirmed" };

export function memberResults(env = process.env) {
  const fresh = env.GITHUB_RUN_ATTEMPT === "1";
  const adopting = adoptMode(env.CAIRN_MEMBER_ADOPT);
  const expectedAdmission = adopting === undefined ? "passed" : `retained-${adopting}` as const;
  const windowsHostRevoke = readWindowsPairEvidence(parseReceiptJson(env.PAIR_WINDOWS_HOST_REVOKE ?? ""),
    (detail): detail is typeof expectedAdmission | "failed" => detail === expectedAdmission || detail === "failed", env);
  const admissionProblem = adopting === undefined
    ? { failed: "Member revoke unconfirmed", missing: "host revoke receipt unavailable" }
    : { failed: "Retained admission unconfirmed", missing: "retained admission receipt unavailable" };
  const windowsHostFailure = windowsHostRevoke?.detail === "failed" ? admissionProblem.failed : undefined;
  const windowsMemberError = readWindowsPairEvidence(parseReceiptJson(env.PAIR_MACOS_HOST_MEMBER_ERROR ?? ""), isWindowsMemberError, env);
  const pairReceipts: PairReceipt[] = [];
  const pairs: MemberRow[] = pairFixtures.map(([label, role, key]) => {
    const prefix = `${key}_${role.toUpperCase()}`;
    const machine = fresh ? productMachine(parseReceiptJson(env[`${prefix}_MACHINE`] ?? ""), "macos", env) : undefined;
    const receipt = machine && parsePairReceipt(parseReceiptJson(env[`${prefix}_RECEIPT`] ?? ""), label, role, machine);
    const cleanup = fresh && env[`${key}_CLEANUP`] === "true" ? "confirmed" : "unconfirmed";
    if (receipt) pairReceipts.push(receipt);
    const windowsFailure = label === "pair-macos-host" ? windowsMemberError?.detail : windowsHostFailure;
    const failure = receipt?.outcome === "failed" && (label === "pair-windows-host" || !["member-finished", "confirmation"].includes(receipt.failedStage))
      ? receipt.firstError : windowsFailure ?? (receipt?.outcome === "failed" ? receipt.firstError : undefined);
    if (failure) return { label, outcome: "failed", detail: failure, cleanup };
    if (!receipt) return { label, outcome: "not tested", detail: "member receipt unavailable", cleanup };
    if (label === "pair-windows-host" && windowsHostRevoke?.detail !== expectedAdmission)
      return { label, outcome: "not tested", detail: admissionProblem.missing, cleanup };
    if (env[`${key}_PRODUCERS_PASSED`] !== "true" || cleanup !== "confirmed")
      return { label, outcome: "not tested", detail: "producer or cleanup unconfirmed", cleanup };
    return { label, outcome: "passed", cleanup, ...(label === "pair-windows-host" && adopting !== undefined
      ? { detail: `admission retained with external Herdr ${adopting}` } : {}) };
  });
  const firstFailure = pairs.find(pair => pair.outcome === "failed");
  const outcome = firstFailure ? "failed" : pairs.every(pair => pair.outcome === "passed") ? "passed" : "not tested";
  return {
    outcome, pairs, pairReceipts, windowsHostRevoke, windowsMemberError,
    summary: [
      `Member lifecycle: ${outcome}`,
      ...(fresh ? [] : ["Partial rerun refused"]),
      ...pairs.flatMap(({ label, outcome, detail, cleanup }) => [
        `${label}: ${outcome}${detail ? ` (${detail})` : ""}`,
        `${label} cleanup: ${cleanup}`,
      ]),
    ].join("\n"),
  };
}

export async function writeMemberResults(directory: string, env = process.env) {
  const { outcome, pairs, summary, pairReceipts, windowsHostRevoke, windowsMemberError } = memberResults(env);
  for (const receipt of pairReceipts) await writeInstallJson(directory, `${receipt.stage}-${receipt.role}.json`, receipt);
  const { GITHUB_RUN_ID: run, GITHUB_RUN_ATTEMPT: attempt, CAIRN_INSTALL_BUILD: build } = env;
  await writeInstallJson(directory, "member-result.json", { run, attempt, build, outcome, pairs, windowsHostRevoke, windowsMemberError });
  return { outcome, summary };
}

export async function installedProductResults(directory: string, env = process.env) {
  const read = await Promise.all((["macos", "windows"] as const).flatMap(platform => {
    const machine = platform === "macos" ? productMachine(parseReceiptJson(env.MACOS_MACHINE ?? ""), platform, env) : undefined;
    const artifact = join(directory, `product-receipts-${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}-${platform}`);
    return productStages.map(async stage => {
      const receipt = machine && env.RECEIPT_DOWNLOAD === "success"
        ? parseProductReceipt(await readReceiptFile(join(artifact, `${stage}.json`)), stage, machine) : undefined;
      const detail = platform === "windows" ? fixtureUnavailable : receipt?.injected ? "forced" : receipt?.errorCode ?? "";
      return { stage, receipt, label: `${platform} ${stage}`, outcome: receipt?.outcome ?? "not tested", detail };
    });
  }));
  const selected = read.filter(({ stage, receipt }) => stage !== "browser-codex" || receipt !== undefined || !withoutCodex(env));
  const problem = read.flatMap(({ receipt }) => receipt ? [otherChoice(receipt.withoutCodex === true, "The results job", env)] : []).find(text => text !== undefined);
  const fresh = env.GITHUB_RUN_ATTEMPT === "1";
  return {
    passed: fresh && problem === undefined && selected.every(row => row.outcome === "passed"),
    summary: [
      ...(fresh ? [] : ["Partial rerun refused"]),
      ...(problem === undefined ? [] : [problem]),
      ...[...selected, ...unwired.map(label => ({ label, outcome: "not tested", detail: "" }))]
        .map(({ label, outcome, detail }) => `${label}: ${outcome}${detail ? ` (${detail})` : ""}`),
    ].join("\n"),
  };
}

if (isEntry(import.meta.url, "installed-product")) {
  const started = process.hrtime.bigint();
  process.exitCode = 1;
  try {
    const [input, directory] = process.argv.slice(2);
    if (input === "member-result" && directory) {
      const { outcome, summary } = await writeMemberResults(directory);
      console.log(summary);
      await appendFile(process.env.GITHUB_STEP_SUMMARY!, `${summary}\n`);
      process.exitCode = outcome === "passed" ? 0 : 1;
    } else if (input && input !== "member-result") {
      const { passed, summary } = await installedProductResults(input);
      console.log(summary);
      await appendFile(process.env.GITHUB_STEP_SUMMARY!, `${summary}\n`);
      process.exitCode = passed ? 0 : 1;
    }
  } finally {
    const { emitHelperRun } = await import("../packages/cli/src/command-telemetry.ts");
    await emitHelperRun("installed-product", started, process.exitCode, process.env);
  }
}
