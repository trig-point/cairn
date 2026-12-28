import { ReviewAdmission } from "@cairn/critic-harness";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { installHome } from "./install-receipt-writes.ts";
import { activateReviewAdmission, activationInputs } from "./review-panel/activate.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";

type ReviewContext = Pick<SetupContext<SetupAnswers>, "answers" | "environment" | "platform">;

const inputs = ({ answers, environment, platform }: ReviewContext) =>
  activationInputs(installHome(environment, platform), environment, () => answers.nodeId);
const isActive = (context: ReviewContext) => ReviewAdmission.isActive(context.answers.nodeId, inputs(context).directory);

const ACTIVATE = "Run cairn review-panel activate.";

/** The reason keeps its first line only, so the line names the command that prints all of it. */
function refusalLine(error: unknown): string {
  const reason = (error instanceof Error ? error.message : String(error)).split("\n")[0]!.replace(/[:.]$/u, "");
  return `Reviews are not active: ${reason}. ${ACTIVATE}`;
}

/** What setup's end says about reviews: nothing when they are on. */
export async function reviewsNotActiveLine(context: ReviewContext, progress = bindInstallProgress()): Promise<string | undefined> {
  try { return await installWait({ progress }, "checking reviews", admissionClock, () => isActive(context)) ? undefined : `Reviews are not active. ${ACTIVATE}`; }
  catch (error) { return refusalLine(error); }
}

/** Activates reviews as `cairn review-panel activate` does. A machine where they can't run still finishes setup, with one line that says why. */
export function setupReviewStep(print: (line: string) => void, progress = bindInstallProgress()): SetupStep<SetupAnswers> {
  let refused = false;
  const attempt = async (label: string, work: () => Promise<unknown>): Promise<void> => {
    try { await installWait({ progress }, label, admissionClock, work); }
    catch (error) {
      refused = true;
      print(refusalLine(error));
    }
  };
  return {
    id: "review-activation",
    applies: () => true,
    check: async context => {
      let active = false;
      if (!refused) await attempt("checking reviews", async () => { active = await isActive(context); });
      return { state: active || refused ? "done-and-ours" : "absent" };
    },
    action: async context => {
      await attempt("turning on reviews", () => activateReviewAdmission([], () => undefined, inputs(context)));
      if (!refused) print("Reviews are now on.");
    },
  };
}
