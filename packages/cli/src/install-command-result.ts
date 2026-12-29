import { HERDR_MANUAL_RESUME_EXIT_CODE } from "@cairn/contract/config-values";
import { describeInstallOutcome, type InstallOutcome } from "./install.ts";
import { codedReason } from "./herdr-consent-text.ts";
import type { CheckedHostInstall } from "./install-shared-types.ts";
import { SETUP_AGENTS } from "./setup-agent-types.ts";
import { herdrManualResume, herdrResumeLines } from "./install-herdr-lanes.ts";

export function installCommandResult(outcome: InstallOutcome | CheckedHostInstall): Readonly<{ exitCode: number; stdout: string; stderr: string }> {
  if (outcome.status === "checked") return { exitCode: 0, stdout: outcome.member === true ? "Nothing was changed.\n" : "Host install check passed\n", stderr: "" };
  const retry = outcome.notificationRetry;
  const notice = retry === undefined ? "" : `Notifications unconfirmed.\nRetry record: ${retry.recordPath}\n`;
  const manual = herdrManualResume(outcome.herdrResume);
  const resumes = [...herdrResumeLines(outcome.herdrResume), ...(manual === undefined ? [] : [manual])].map(line => line + "\n").join("");
  if (outcome.status === "refused") {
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
