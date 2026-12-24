import type { InstallOutcome } from "./install-types.ts";
import { GATEWAY_SIGN_IN_COMPLETE, isGatewayPartlyCheckedLine } from "./model-gateway-record.ts";
import { herdrResumeLines } from "./install-herdr-lanes.ts";
import { OLD_HERDR_NOT_RESTARTED } from "./member-install-services.ts";
import type { SetupCheck, SetupContext, SetupStep } from "./setup-runner.ts";
import { SETUP_RESTART_STEP_CEILING_MS } from "./setup-restart-ceiling.ts";
import { HumanStepRequired, type SetupHandoffs } from "./setup-handoffs.ts";
import { SetupStepFailed, setupCommandName, setupInstallFailure } from "./setup-types.ts";

export function createSetupGatewaySignIn<Answers>(options: {
  print: (line: string) => void;
  interactive: boolean;
  bootstrap?: boolean;
  restartHerdr?: boolean;
  suspendQuestions?: () => () => void;
  applies: (context: SetupContext<Answers>) => boolean;
  check: (context: SetupContext<Answers>, signal: AbortSignal) => Promise<SetupCheck>;
  /** Reads every recorded kind's accounts, for an install that left some unchecked. */
  accounts?: (context: SetupContext<Answers>, signal: AbortSignal) => Promise<SetupCheck>;
  install: (context: SetupContext<Answers>, signal: AbortSignal, print: (line: string) => void, handoffs?: SetupHandoffs) => Promise<InstallOutcome>;
}) {
  let completed = false;
  let partly = false;
  const run = async (context: SetupContext<Answers>, signal: AbortSignal, handoffs?: SetupHandoffs): Promise<InstallOutcome> => {
    completed = false;
    partly = false;
    signal.throwIfAborted();
    let observed = false;
    const restore = options.suspendQuestions?.();
    try {
      const install = () => options.install(context, signal, line => {
        if (isGatewayPartlyCheckedLine(line)) partly = true;
        if (line === GATEWAY_SIGN_IN_COMPLETE || isGatewayPartlyCheckedLine(line)) observed = true;
        options.print(line);
      }, handoffs);
      // The install asks the person to start and finish each sign-in.
      const result = await (options.interactive && handoffs?.waitOnPerson !== undefined ? handoffs.waitOnPerson(install) : install());
      herdrResumeLines(result.herdrResume).forEach(options.print);
      context.herdrResume?.push(...result.herdrResume ?? []);
      // A cancel hides the step's result, and this one says Herdr is down.
      if (signal.aborted && result.status === "refused" && result.reason.startsWith(OLD_HERDR_NOT_RESTARTED)) options.print(result.reason);
      signal.throwIfAborted();
      completed = observed && result.status === "written";
      return result;
    } finally { restore?.(); }
  };
  const step: SetupStep<Answers> = {
    id: "gateway-sign-in", applies: options.applies, ...(options.restartHerdr === true ? { actionCeilingMs: () => SETUP_RESTART_STEP_CEILING_MS } : {}),
    check: async (context, signal) => {
      const installed = await options.check(context, signal);
      if (installed.state !== "done-and-ours") return installed;
      // options.check need not read any account; without this run's final line from the installer nothing proves them.
      if (completed && partly) return await options.accounts?.(context, signal) ?? { state: "absent" };
      return { state: completed ? "done-and-ours" : "absent" };
    },
    action: async (context, handoffs, signal) => {
      if (!options.interactive) throw new HumanStepRequired("Sign in to the model gateway in a terminal.");
      const result = await run(context, signal, handoffs);
      if (result.status !== "written") throw setupInstallFailure(result, setupCommandName(context.platform, options.bootstrap));
      if (!completed) throw new SetupStepFailed("Gateway sign-in incomplete.");
    },
  };
  return { run, step };
}
