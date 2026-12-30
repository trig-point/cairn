import type { AgentCliResolver, RunLock } from "@cairn/host-service";
import { ConfigResolutionError, loadConfig, resolveConfigFilePath, type ConfigEnvironment } from "@cairn/contract/config";
import { hostStandingProblem, readFaultTaker, readHostStanding } from "@cairn/contract/host-record";
import { requireSetup, type SetupAnswers } from "./setup-answer-schema.ts";
import { showBrowserPage, type DashboardBrowser } from "./dashboard-browser.ts";
import { runSetupPlaneProbe, type SetupFinalOptions } from "./setup-final-check.ts";
import type { SetupCheckExpectation, SetupCheckMachines, SetupPlaneReport } from "./setup-final-types.ts";
import { missingPrerequisite, readSetupParts, recordCheckConfirmation, type PartStamp } from "./setup-parts.ts";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { missingMcpRegistrationWarning, missingMcpRegistrationWarnings } from "./setup-mcp.ts";
import { withOutsideCommands } from "./outside-command.ts";
import { SETUP_AGENTS } from "./setup-agent-types.ts";

export type SetupCheckOptions = Readonly<{
  /** --machine-only: the unattended form: the probe only, with no browser, question or confirmation. */
  machineOnly: boolean;
  /** Checks only this machine, unattended. */
  machine?: string;
  expect?: SetupCheckExpectation;
  interactive: boolean;
  answers: SetupAnswers | undefined;
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  repositoryRoot: string;
  print: (line: string) => void;
  confirm: (question: string) => Promise<boolean>;
  stamp: PartStamp;
  signal: AbortSignal;
  heldLock?: RunLock;
  browser?: DashboardBrowser;
  finalCheck?: Omit<SetupFinalOptions, "print">;
  resolveAgentCli?: AgentCliResolver;
}>;

/** For a host that `cairn setup` never set up: only a host's config has a fleet, and there this machine is the host. */
async function installedHostMachines(environment: ConfigEnvironment): Promise<SetupCheckMachines> {
  const config = await loadConfig({ environment }).catch((error: unknown) => {
    requireSetup(!(error instanceof ConfigResolutionError && error.failure === "missing"), `check: No installed host config at ${resolveConfigFilePath(environment)}. Run cairn setup install first.`);
    throw error;
  });
  requireSetup(config.sidecar.fleet !== undefined, "check: Run this on the host.");
  return { nodeId: config.daemon.nodeId, destination: { hostNodeId: config.daemon.nodeId } };
}

/** Whether this machine's record stops it as host, and whether the host took its report. */
async function stoppedHost(environment: ConfigEnvironment, print: (line: string) => void): Promise<boolean> {
  const standing = await readHostStanding(environment);
  if (standing.kind === "host" || standing.kind === "no-entry") return false;
  print(`check: ${hostStandingProblem(standing)}`);
  if (standing.kind === "fault") {
    const taker = await readFaultTaker(standing, environment).catch((error: unknown): undefined => { print(`check: ${error instanceof Error ? error.message : String(error)}`); });
    print(`Reported to ${taker ?? standing.machine}: ${taker === undefined ? "not yet" : "yes"}`);
  }
  return true;
}

function printPlaneFindings(report: SetupPlaneReport, local: string, print: SetupCheckOptions["print"]): void {
  for (const result of report.results) {
    if (result?.machine === local) continue;
    if (result?.tools === "not-registered" && Object.hasOwn(SETUP_AGENTS, result.kind) && typeof result.machine === "string") {
      print(missingMcpRegistrationWarning(result.kind, result.machine));
    } else if (result?.tools === "none-reported-yet" && Object.hasOwn(SETUP_AGENTS, result.kind) && typeof result.machine === "string") {
      print(`${SETUP_AGENTS[result.kind].name} on ${result.machine} has not reported its cairn-corpus registration yet.`);
    }
  }
}

function printNamedPass(report: SetupPlaneReport, machine: string | undefined, print: SetupCheckOptions["print"]): void {
  if (machine === undefined) return;
  const kinds = report.results.map(({ kind, tools }) => {
    if (tools === "answered" || tools === "answered-locally") return kind;
    return `${kind}: tools not tried${tools === "disabled" ? " (switched off)" : ""}`;
  });
  print(`check: ${machine} passed (${kinds.join(", ")}).`);
}

/** `cairn setup check`: refuses before starting any agent if it cannot finish, runs the plane probe, then asks the person. */
export async function runSetupCheck(options: SetupCheckOptions): Promise<number> {
  const { answers, print, signal } = options;
  if (await stoppedHost(options.environment, print)) return 1;
  const progress = options.finalCheck?.progress === false ? undefined : options.finalCheck?.progress ?? bindInstallProgress();
  const unattended = options.machineOnly || options.machine !== undefined;
  const wait = <Result>(label: string, operation: (endLine: () => void) => Promise<Result>) => installWait({ progress, signal, heartbeat: unattended }, label, options.finalCheck?.clock ?? admissionClock, operation);
  requireSetup(unattended || options.interactive, "check: Run this in a terminal, or add --machine-only.");
  requireSetup(answers?.role !== "member", "check: Run this on the host.");
  // The unattended forms record no confirmation, so they need neither setup's parts record nor its answers.
  const { checked, machines } = await wait("reading setup state", async () => ({
    checked: unattended ? {} : (await readSetupParts(options)).parts,
    machines: answers ?? (unattended ? await installedHostMachines(options.environment) : undefined),
  }));
  const missing = unattended ? undefined : missingPrerequisite("check", checked)
    ?? (answers === undefined ? "install" : answers.cloudflare === undefined ? "connect" : undefined);
  requireSetup(missing === undefined && machines !== undefined, `check: Run cairn setup ${missing ?? "install"} first.`);
  if ((options.machine ?? machines.nodeId) === machines.nodeId && (options.finalCheck?.runtime === undefined || options.resolveAgentCli !== undefined)) {
    const warnings = await wait("checking for missing MCP registrations", () => missingMcpRegistrationWarnings(options, signal, undefined, options.resolveAgentCli));
    for (const warning of warnings) print(warning);
  }
  const report = await withOutsideCommands(options, () => runSetupPlaneProbe({
    answers: machines, environment: options.environment, platform: options.platform, repositoryRoot: options.repositoryRoot,
  }, { ...options.finalCheck, ...(unattended ? { heartbeat: true } : {}), ...(options.machine === undefined ? {} : { machine: options.machine }),
    ...(options.expect === undefined ? {} : { expect: options.expect }), print,
    onReport: reading => printPlaneFindings(reading, machines.nodeId, print) }, signal), { recordReceipt: false });
  signal.throwIfAborted();
  if (report === undefined) return 1;
  printNamedPass(report, options.machine, print);
  if (unattended) return 0;
  const origin = `https://${answers!.cloudflare!.browserHostname}`;
  await withOutsideCommands(options, () => wait("opening Cairn", endLine => showBrowserPage({ name: "Cairn", address: origin, open: true }, options.browser,
    line => { endLine(); print(line); }, signal)), { recordReceipt: false });
  print("Sign in through Access.");
  print(`Check ${origin}/healthz: HTTP 200, status ok, accessVerification on.`);
  print(`Check live machines: ${report.machines.map(machine => machine.nodeId).join(", ")}.`);
  print("Check Corpus opens a document.");
  const confirmed = await options.confirm("Did each check pass?");
  signal.throwIfAborted();
  if (!confirmed) { print("check: not confirmed"); return 1; }
  if (!await wait("saving check confirmation", () => recordCheckConfirmation(options, options.stamp, checked, options.heldLock))) { print("check: Setup ran during the check; run it again."); return 1; }
  print("check: confirmed");
  return 0;
}
