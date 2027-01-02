import { existsSync } from "node:fs";
import { ASK_COMMAND_DEADLINE_MILLISECONDS } from "@cairn/contract/connect-retry";
import { resolveConfigFilePath, type CairnConfigInput } from "@cairn/contract/config";
import { enabledReviewSeats, fallbackReviewRoster, ReviewAdmission } from "@cairn/critic-harness";
import { createReviewHistory } from "@cairn/review-store";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { installHome } from "./install-receipt-writes.ts";
import { readOptionalText } from "./optional-text.ts";
import { withOutsideCommandStepFallback } from "./outside-command.ts";
import { REVIEWER_REPORT_MILLISECONDS } from "./outside-command-limits.ts";
import { readReviewRosterSettings } from "./review-panel/settings.ts";
import { activateReviewAdmission, activationInputs } from "./review-panel/activate.ts";
import { readReviewConfig, reviewersSetUp } from "@cairn/connector/review-seat-login";
import { companiesLine, recordSetUp, type SetUpRecord } from "./review-request.ts";
import { hostReviewHistoryPath, reviewHistoryProblem } from "./review-history-setting.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";

type Context = SetupContext<SetupAnswers>;
type ReviewContext = Pick<Context, "answers" | "environment" | "platform">;
type ReviewStep = Readonly<{ id: string; checking: string; making: string; made: string; refused: (reason: string) => string;
  applies?: (context: Context) => boolean; ready: (context: Context) => Promise<boolean>; make: (context: Context) => Promise<unknown> }>;

const inputs = ({ answers, environment, platform }: ReviewContext) =>
  activationInputs(installHome(environment, platform), environment, () => answers.nodeId);
const isActive = (context: ReviewContext) => ReviewAdmission.isActive(context.answers.nodeId, inputs(context).directory);

const ACTIVATE = "Run cairn review-panel activate.";
const firstLine = (error: unknown) => (error instanceof Error ? error.message : String(error)).split("\n")[0]!.replace(/[:.]$/u, "");
/** The reason keeps its first line only, so the line names the command that prints all of it. */
const notActive = (reason: string) => `Reviews are not active: ${reason}. ${ACTIVATE}`;

/** What setup's end says about reviews: nothing when they are on. */
export async function reviewsNotActiveLine(context: ReviewContext, progress = bindInstallProgress()): Promise<string | undefined> {
  try { return await installWait({ progress }, "checking reviews", admissionClock, () => isActive(context)) ? undefined : `Reviews are not active. ${ACTIVATE}`; }
  catch (error) { return notActive(firstLine(error)); }
}

/** Tells the host what is set up here; the line only when one company reviews, and nothing when the host can't be asked. */
export async function oneCompanyAtSetupEnd({ environment, platform }: Pick<Context, "environment" | "platform">,
  signal: AbortSignal, record: SetUpRecord = recordSetUp, progress = bindInstallProgress(), readSettings?: Parameters<typeof readReviewRosterSettings>[1]): Promise<string | undefined> {
  try {
    const companies = await installWait({ progress, elapsed: true }, "checking reviewers", admissionClock,
      () => withOutsideCommandStepFallback(ASK_COMMAND_DEADLINE_MILLISECONDS + REVIEWER_REPORT_MILLISECONDS, limit => {
        const ended = AbortSignal.any([signal, limit]);
        const stopped = new Promise<never>((_resolve, reject) => {
          const stop = () => { reject(ended.reason as Error); };
          ended.addEventListener("abort", stop, { once: true });
          if (ended.aborted) stop();
        });
        const report = async () => {
          const roster = await readReviewRosterSettings(environment, readSettings, () => undefined).then(settings => settings.roster, (error: unknown) => {
            ended.throwIfAborted();
            console.error(`${firstLine(error)}. Reporting built-in reviewers.`);
            return fallbackReviewRoster;
          });
          ended.throwIfAborted();
          return record(reviewersSetUp(enabledReviewSeats(roster), readReviewConfig(environment), undefined, environment, installHome(environment, platform)),
            AbortSignal.any([ended, AbortSignal.timeout(REVIEWER_REPORT_MILLISECONDS)]), environment);
        };
        return Promise.race([stopped, report()]);
      }));
    return signal.aborted || companies.state === "not-read" ? undefined : companiesLine(companies);
  } catch (error) {
    if (signal.aborted) return undefined;
    // Setup has finished; a notice never fails it.
    console.error(`Reviewers could not be checked: ${firstLine(error)}`);
    return undefined;
  }
}

/** A step that may refuse: setup still finishes, with one line that says why. */
function reviewStep({ id, checking, making, made, refused, applies = () => true, ready, make }: ReviewStep,
  print: (line: string) => void, progress: ReturnType<typeof bindInstallProgress>): SetupStep<SetupAnswers> {
  let gaveUp = false;
  const attempt = async (label: string, work: () => Promise<unknown>): Promise<void> => {
    try { await installWait({ progress }, label, admissionClock, work); }
    catch (error) {
      gaveUp = true;
      print(refused(firstLine(error)));
    }
  };
  return {
    id, applies,
    check: async context => {
      let done = false;
      if (!gaveUp) await attempt(checking, async () => { done = await ready(context); });
      return { state: done || gaveUp ? "done-and-ours" : "absent" };
    },
    action: async context => {
      await attempt(making, () => make(context));
      if (!gaveUp) print(made);
    },
  };
}

/** Activates reviews as `cairn review-panel activate` does. */
export function setupReviewStep(print: (line: string) => void, progress = bindInstallProgress()): SetupStep<SetupAnswers> {
  return reviewStep({ id: "review-activation", checking: "checking reviews", making: "turning on reviews", made: "Reviews are now on.", refused: notActive,
    ready: isActive, make: context => activateReviewAdmission([], () => undefined, inputs(context)) }, print, progress);
}

/** Creates the host's review database. The host config names it afterwards, so this step comes first. */
export function setupReviewHistoryStep(print: (line: string) => void, progress = bindInstallProgress()): SetupStep<SetupAnswers> {
  const path = ({ environment, platform }: Context) => hostReviewHistoryPath(installHome(environment, platform));
  return reviewStep({ id: "review-history", checking: "checking the review database", making: "creating the review database", made: "This host now stores review results.",
    refused: reason => `Review results are not stored: ${reason}`, applies: ({ answers }) => answers.role === "host",
    ready: async context => {
      const text = await readOptionalText(resolveConfigFilePath(context.environment));
      const saved = text === undefined ? undefined : (JSON.parse(text) as CairnConfigInput).reviewHistory;
      // This host's own setting is checked too: after a restore its file can be missing.
      const own = saved?.dataHostNodeId === context.answers.nodeId ? saved.databasePath : undefined;
      if (saved !== undefined && own === undefined) return true;
      const database = own ?? path(context);
      if (own === undefined && !existsSync(database)) return false;
      const problem = reviewHistoryProblem(database);
      if (problem !== undefined) throw new Error(problem);
      return true;
    },
    make: context => Promise.resolve(createReviewHistory(path(context))) }, print, progress);
}
