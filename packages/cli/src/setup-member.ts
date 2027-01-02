import { readFile } from "node:fs/promises";
import { resolveConfigFilePath } from "@cairn/contract/config";
import type { MemberInstallRequest } from "./member-install-types.ts";
import { parseEffectiveMemberConfigText } from "./member-config-render.ts";
import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupContext, SetupStep } from "./setup-runner.ts";
import { gatewayCeiling, hasLocalGateway, installCeiling } from "./setup-restart-ceiling.ts";
import { createSetupReadinessSteps, setupReadinessSelection } from "./setup-readiness.ts";
import { ADD_ACCOUNTS_WITH, ADD_GEMINI_KEY_WITH } from "./model-gateway-record.ts";
import { herdrResumeLines } from "./install-herdr-lanes.ts";
import { OLD_HERDR_NOT_RESTARTED } from "./member-install-services.ts";
import type { InstallOutcome } from "./install-types.ts";
import { createSetupMemberRuntime, type SetupMemberRuntime } from "./setup-member-runtime.ts";
import { createGatewayRefusals, type SetupRuntimeChoice } from "./setup-gateway-runtime.ts";
import { HumanStepRequired, type SetupHandoffs } from "./setup-handoffs.ts";
import { SetupStepFailed, setupCommandName, setupInstallFailure } from "./setup-types.ts";

// Old snapshot trees reach tens of gigabytes, so removal needs longer than the default step ceiling.
const LEGACY_SNAPSHOT_REMOVAL_MILLISECONDS = 30 * 60_000;

function setupMemberRequest(answers: SetupAnswers, adopted: boolean): MemberInstallRequest {
  if (answers.role !== "member") throw new Error("Member answers are required.");
  return { role: "member", nodeId: answers.nodeId, uplinkUrl: answers.destination.uplinkUrl,
    ...(answers.destination.browserOrigin === undefined ? {} : { browserOrigin: answers.destination.browserOrigin }),
    reviewResearchHost: answers.destination.reviewResearchHost, overwrite: false,
    // Member install never makes a member its own data host, and an adopted connector keeps the config its handoff wrote.
    ...(answers.destination.reviewDataHost === undefined || answers.destination.reviewDataHost === answers.nodeId || adopted ? {} : { reviewDataHost: answers.destination.reviewDataHost }),
    ...(answers.scheduledReviewRepository === undefined || adopted ? {} : { scheduledReviewRepository: answers.scheduledReviewRepository }),
    ...(answers.destination.modelGatewayMachine !== null && answers.destination.modelGatewayMachine !== answers.nodeId ? { gatewayClientExpected: true } : {}),
    ...(answers.gatewayClientPorts === undefined ? {} : { gatewayClientPorts: answers.gatewayClientPorts }),
    ...(answers.destination.modelGatewayMachine === answers.nodeId ? { modelGateway: true } : {}),
  };
}

/** The notices are advice only, so an unreadable config shows nothing rather than failing a check that already passed. */
async function installedReviewSettings(environment: SetupContext<SetupAnswers>["environment"]): Promise<{ reviewHistory: boolean; scheduledReviews: boolean }> {
  try {
    const path = resolveConfigFilePath(environment);
    const config = JSON.parse(parseEffectiveMemberConfigText(await readFile(path, "utf8"), path)) as { reviewHistory?: unknown; connector?: { scheduledReviewRepository?: unknown } };
    return { reviewHistory: Object.hasOwn(config, "reviewHistory"), scheduledReviews: config.connector?.scheduledReviewRepository !== undefined };
  } catch { return { reviewHistory: true, scheduledReviews: true }; }
}

export function setupMemberSteps(options: {
  print: (line: string) => void;
  bootstrap?: boolean;
  printAdmitLine?: boolean;
  /** Consent to restart Herdr; setup sets the install request's field from it. */
  restartHerdr?: boolean;
  /** Set only by --take-over-herdr. */
  takeOverHerdr?: boolean;
  /** Set right after a connector handoff: the member must already be whole, so setup never installs or mints over it. */
  adopted?: boolean;
} & SetupRuntimeChoice<SetupMemberRuntime>): SetupStep<SetupAnswers>[] {
  const runtime = options.runtime ?? (context => createSetupMemberRuntime({ ...context, docker: options.docker }, options.bootstrap, {}, options.print));
  const requestFor = (answers: SetupAnswers): MemberInstallRequest => ({ ...setupMemberRequest(answers, options.adopted === true),
    ...(options.printAdmitLine === true ? { printAdmitLine: true } : {}),
    ...(options.restartHerdr === true ? { restartHerdr: true } : {}),
    ...(options.takeOverHerdr === true ? { takeOverHerdr: true } : {}),
  });
  const applies = ({ answers }: SetupContext<SetupAnswers>) => answers.role === "member";
  const print = (line: string) => {
    // Setup names its own next step for accounts.
    if (!line.includes(ADD_ACCOUNTS_WITH) && !line.startsWith(ADD_GEMINI_KEY_WITH)) options.print(line);
    if (line.startsWith("cairn admit ")) options.print("Run the admit line on the host.");
  };
  const runInstall = async (context: SetupContext<SetupAnswers>, handoffs: SetupHandoffs, signal: AbortSignal): Promise<InstallOutcome> => {
    signal.throwIfAborted();
    const result = await runtime(context).install(requestFor(context.answers), signal, print, handoffs.waitOnPerson?.bind(handoffs));
    herdrResumeLines(result.herdrResume).forEach(options.print);
    context.herdrResume?.push(...result.herdrResume ?? []);
    // A cancel hides the step's result, and this one says Herdr is down.
    if (signal.aborted && result.status === "refused" && result.reason.includes(OLD_HERDR_NOT_RESTARTED)) options.print(result.reason);
    signal.throwIfAborted();
    return result;
  };
  const restarts = options.restartHerdr === true || options.takeOverHerdr === true;
  const refusals = createGatewayRefusals();
  const gateway: SetupStep<SetupAnswers> = {
    id: "member-gateway", applies: context => applies(context) && hasLocalGateway(context), actionCeilingMs: context => gatewayCeiling(context, restarts),
    check: async (context, signal) => {
      refusals.requireNone(context);
      return await runtime(context).gateway?.check(signal) ?? { state: "unknown", reason: "Cannot check gateway readiness." };
    },
    action: async (context, handoffs, signal) => {
      const local = runtime(context).gateway;
      if (local === undefined) throw new SetupStepFailed("Cannot check gateway readiness.");
      await local.finish(async () => {
        try {
          const outcome = await runInstall(context, handoffs, signal);
          if (outcome.status !== "written") throw setupInstallFailure(outcome, setupCommandName(context.platform, options.bootstrap));
        } catch (error) { throw refusals.keep(context, error, "Member install did not finish."); }
      }, signal);
    },
  };
  const readiness = createSetupReadinessSteps<SetupAnswers>(setupReadinessSelection)
    .map(step => ({ ...step, applies: (context: SetupContext<SetupAnswers>) => applies(context) && step.applies(context) }));
  // A check runs again after the action, so each named line prints once per setup run.
  const printed = new Set<string>();
  const once = (line: string) => { if (!printed.has(line)) { printed.add(line); options.print(line); } };
  const install: SetupStep<SetupAnswers> = {
    id: "member-install", applies, ...(options.takeOverHerdr === true ? { finishesAfterCancel: true as const } : {}), actionCeilingMs: context => installCeiling(context, restarts),
    check: async (context, signal) => {
      const result = await runtime(context).check(requestFor(context.answers), signal);
      if (result.state !== "done-and-ours") return result;
      const { answers } = context;
      if (answers.role !== "member") throw new Error("Member answers are required.");
      const historyAsked = answers.destination.reviewDataHost !== answers.nodeId;
      const installed = await installedReviewSettings(context.environment);
      if (historyAsked && !installed.reviewHistory) {
        once(answers.destination.reviewDataHost === undefined ? "Review history not set up."
          : `Review history not set up; rerun ${setupCommandName(context.platform, options.bootstrap)} --join ${new URL(answers.destination.uplinkUrl).host} to add it.`);
      }
      // An adopted connector skips the answer, so the installed config applies.
      if (!installed.scheduledReviews) {
        once(options.adopted === true ? `Scheduled reviews not set up; rerun ${setupCommandName(context.platform, options.bootstrap)} to add it.` : "Scheduled reviews not set up.");
      }
      return result;
    },
    action: async (context, handoffs, signal) => {
      const member = runtime(context);
      const request = requestFor(context.answers);
      const before = await member.check(request, signal);
      if (before.state === "done-and-ours") return;
      if (before.state === "conflicting" || before.state === "unknown") throw new Error(before.reason);
      if (options.adopted === true) throw new SetupStepFailed("Adopted connector is not ready.");
      const instruction = `Run the admit line on ${context.answers.destination.hostNodeId}.`;
      let outcome = await runInstall(context, handoffs, signal);
      const command = setupCommandName(context.platform, options.bootstrap);
      if (outcome.status === "refused" && outcome.admissionKind === "join-stopped") {
        throw new HumanStepRequired(`Rerun ${command}${options.bootstrap ? " with" : ""} --print-admit-line.`);
      }
      if (outcome.status === "refused" && outcome.admissionKind === "approval-pending" && options.printAdmitLine !== true) {
        throw new HumanStepRequired(`Approval timed out. Rerun ${setupCommandName(context.platform, options.bootstrap, "setup")} and approve the new request.`);
      }
      if (outcome.status === "refused" && (outcome.admissionKind === "approval-pending" || outcome.admissionKind === "denied" || outcome.admissionKind === "unconfirmed" || outcome.admissionKind === "unavailable")) {
        if (options.printAdmitLine !== true) throw new HumanStepRequired(`Approve this machine in the web app, then rerun ${command}.`);
        const wait = () => handoffs.human(instruction, () => member.admission(request, signal));
        await (member.withAdmissionWait?.(request, signal, wait) ?? wait());
        outcome = await runInstall(context, handoffs, signal);
      }
      if (outcome.status !== "written") throw setupInstallFailure(outcome, command);
    },
  };
  const corpus: SetupStep<SetupAnswers> = {
    id: "member-corpus-read", applies,
    check: (context, signal) => runtime(context).readCorpus(signal),
    action: ({ platform }) => Promise.reject(new SetupStepFailed(`Verify the corpus host connection, then rerun ${setupCommandName(platform, options.bootstrap, "setup")}.`)),
  };
  const legacy: SetupStep<SetupAnswers> = {
    id: "member-legacy-snapshots", applies, actionCeilingMs: () => LEGACY_SNAPSHOT_REMOVAL_MILLISECONDS,
    check: context => runtime(context).legacySnapshots(once),
    action: (context, _handoffs, signal) => runtime(context).removeLegacySnapshots(signal, options.print),
  };
  return [...readiness, install, gateway, corpus, legacy];
}
