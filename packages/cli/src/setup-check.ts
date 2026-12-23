import type { RunLock } from "@cairn/host-service";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { requireSetup, type SetupAnswers } from "./setup-answer-schema.ts";
import { showBrowserPage, type DashboardBrowser } from "./dashboard-browser.ts";
import { runSetupPlaneProbe, type SetupFinalOptions } from "./setup-final-check.ts";
import { missingPrerequisite, readSetupParts, recordCheckConfirmation, type PartStamp } from "./setup-parts.ts";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";

export type SetupCheckOptions = Readonly<{
  /** --machine-only: the unattended form with no progress: the probe only, with no browser, question or confirmation. */
  machineOnly: boolean;
  /** Checks only this machine, unattended, and still shows progress unless machineOnly. */
  machine?: string;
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
}>;

/** `cairn setup check`: refuses before starting any agent if it cannot finish, runs the plane probe, then asks the person. */
export async function runSetupCheck(options: SetupCheckOptions): Promise<number> {
  const { answers, print, signal } = options;
  const progress = options.machineOnly || options.finalCheck?.progress === false ? undefined : options.finalCheck?.progress ?? bindInstallProgress();
  const unattended = options.machineOnly || options.machine !== undefined;
  const wait = <Result>(label: string, operation: (endLine: () => void) => Promise<Result>) => installWait({ progress, signal, heartbeat: options.machine !== undefined }, label, options.finalCheck?.clock ?? admissionClock, operation);
  requireSetup(unattended || options.interactive, "check: Run this in a terminal, or add --machine-only.");
  requireSetup(answers?.role !== "member", "check: Run this on the host.");
  const checked = (await wait("reading setup state", () => readSetupParts(options))).parts;
  let missing = missingPrerequisite(unattended ? "machine-check" : "check", checked);
  if (missing === undefined && answers === undefined) missing = "install";
  if (missing === undefined && !unattended && answers?.cloudflare === undefined) missing = "connect";
  requireSetup(missing === undefined && answers !== undefined, `check: Run cairn setup ${missing ?? "install"} first.`);
  const report = await runSetupPlaneProbe({ answers, environment: options.environment, platform: options.platform, repositoryRoot: options.repositoryRoot },
    { ...options.finalCheck, ...(options.machineOnly ? { progress: false as const } : {}), ...(options.machine === undefined ? {} : { machine: options.machine }), print }, signal);
  signal.throwIfAborted();
  if (report === undefined) return 1;
  if (options.machine !== undefined) print(`check: ${options.machine} passed (${report.machines.flatMap(machine => machine.kinds).join(", ")}).`);
  if (unattended) return 0;
  const origin = `https://${answers.cloudflare!.browserHostname}`;
  await wait("opening Cairn", endLine => showBrowserPage({ name: "Cairn", address: origin, open: true }, options.browser,
    line => { endLine(); print(line); }, signal));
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
