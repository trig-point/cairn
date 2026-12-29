import { HERDR_MANUAL_RESUME_EXIT_CODE, HOST_STATE_CHANGED_EXIT_CODE } from "@cairn/contract/config-values";
import { describeInstallOutcome, type InstallOutcome } from "./install.ts";
import { codedReason } from "./herdr-consent-text.ts";
import { HOST_CHECK_PLAN_PREFIX, HOST_STATE_CHANGED_CODE, HOST_STATE_UNVERIFIED_CODE } from "./host-state-snapshot.ts";
import type { CheckedHostInstall } from "./install-shared-types.ts";
import { SETUP_AGENTS } from "./setup-agent-types.ts";
import { herdrManualResume, herdrResumeLines } from "./install-herdr-lanes.ts";

function checkedCommandResult(outcome: CheckedHostInstall, options?: Readonly<{ stdoutIsTerminal?: boolean }>): Readonly<{ exitCode: number; stdout: string; stderr: string }> {
  if (outcome.member === true) return { exitCode: 0, stdout: "Nothing was changed.\n", stderr: "" };
  const planLine = options?.stdoutIsTerminal === false && outcome.keepRunning !== undefined
    ? `${HOST_CHECK_PLAN_PREFIX}${JSON.stringify({ keepRunning: outcome.keepRunning })}\n` : "";
  return { exitCode: 0, stdout: `${planLine}Host install check passed\n`, stderr: "" };
}

function hostStateRefusalResult(outcome: Extract<InstallOutcome, { status: "refused" }>, suffix: string): Readonly<{ exitCode: number; stdout: string; stderr: string }> | undefined {
  if (outcome.hostStateChanged !== undefined) {
    return { exitCode: HOST_STATE_CHANGED_EXIT_CODE, stdout: "", stderr: `${HOST_STATE_CHANGED_CODE} (${outcome.hostStateChanged.join(",")}): cairn: ${outcome.reason}\n${suffix}` };
  }
  if (outcome.hostStateUnverified === true) {
    return { exitCode: HOST_STATE_CHANGED_EXIT_CODE, stdout: "", stderr: `${HOST_STATE_UNVERIFIED_CODE}: cairn: ${outcome.reason}\n${suffix}` };
  }
  return undefined;
}

export function installCommandResult(outcome: InstallOutcome | CheckedHostInstall, options?: Readonly<{ stdoutIsTerminal?: boolean }>): Readonly<{ exitCode: number; stdout: string; stderr: string }> {
  if (outcome.status === "checked") return checkedCommandResult(outcome, options);
  const retry = outcome.notificationRetry;
  const notice = retry === undefined ? "" : `Notifications unconfirmed.\nRetry record: ${retry.recordPath}\n`;
  const manual = herdrManualResume(outcome.herdrResume);
  const resumes = [...herdrResumeLines(outcome.herdrResume), ...(manual === undefined ? [] : [manual])].map(line => line + "\n").join("");
  if (outcome.status === "refused") {
    const hostState = hostStateRefusalResult(outcome, `${notice}${resumes}`);
    if (hostState !== undefined) return hostState;
    // A runner that shells out matches the code at the start of the line.
    const line = outcome.reasonCode === undefined ? `cairn: ${outcome.reason}` : codedReason(outcome.reasonCode, `cairn: ${outcome.reason}`);
    return { exitCode: outcome.usage === true ? 2 : 1, stdout: "", stderr: `${line}\n${notice}${resumes}` };
  }
  const failed = outcome.failedAgents?.map(agent => agent === "claude" ? "Claude" : SETUP_AGENTS[agent].name);
  const agents = failed === undefined ? "corpus" : new Intl.ListFormat("en-GB").format(failed);
  if (outcome.claudeRegistrationFailed === true) return { exitCode: retry === undefined ? 4 : 3, stdout: "",
    stderr: `Install written; ${agents} registration failed.\n${notice}${resumes}` };
  if (retry !== undefined) return { exitCode: 3, stdout: "", stderr: `Plane applied and ready. ${notice}${resumes}` };
  return { exitCode: resumes === "" ? 0 : HERDR_MANUAL_RESUME_EXIT_CODE, stdout: `${describeInstallOutcome(outcome)}\n`, stderr: resumes };
}
