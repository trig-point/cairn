import type { SetupAnswers } from "./setup-answer-schema.ts";
import type { SetupToolCheck, SetupToolContext } from "./setup-tool-spec.ts";
import { createSetupReadinessRuntime, WSL_HOLDER_TASK } from "./setup-readiness-runtime.ts";
import { receiptSite, recordInstallWrite } from "./install-receipt-writes.ts";
import type { SetupHandoffs } from "./setup-handoffs.ts";
import type { SetupStep } from "./setup-runner.ts";
import { SetupStepFailed, publicSetupFailureReason } from "./setup-types.ts";
import { admissionClock } from "./admission-probe.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";

import type { ReadinessRuntime, SetupReadiness } from "./setup-readiness-spec.ts";

type ReadinessSelection = Readonly<{ gateway: boolean }>;
type StepContext<Answers> = Readonly<{ answers: Answers; platform: NodeJS.Platform; environment: NodeJS.ProcessEnv }>;
type ReadinessHandoffs = Pick<SetupHandoffs, "human">;

export function setupReadinessSelection(answers: SetupAnswers): ReadinessSelection {
  return { gateway: answers.nodeId === answers.destination.modelGatewayMachine };
}

export async function checkSetupReadiness(kind: SetupReadiness, context: SetupToolContext, runtime: ReadinessRuntime = createSetupReadinessRuntime(context)): Promise<SetupToolCheck> {
  return installWait({ progress: context.progress ?? bindInstallProgress(), signal: context.signal }, `checking ${kind}`, admissionClock, () => checkReadiness(kind, context, runtime));
}

async function checkReadiness(kind: SetupReadiness, context: SetupToolContext, runtime: ReadinessRuntime): Promise<SetupToolCheck> {
  try {
    context.signal.throwIfAborted();
    if (kind === "openssh") return context.platform === "win32" ? await runtime.openSsh() : { state: "done-and-ours", reason: "OpenSSH check skipped" };
    const docker = await runtime.docker();
    if (kind === "docker") return docker;
    if (docker.state !== "done-and-ours") return { state: docker.state === "unknown" ? "unknown" : "conflicting", reason: "Check Docker before the WSL holder" };
    return context.platform === "win32" && docker.backend === "wsl" ? await runtime.holder() : { state: "done-and-ours", reason: "WSL holder skipped" };
  } catch (error) { return { state: "unknown", reason: publicSetupFailureReason(error, `Cannot check ${kind}`) }; }
}

export function createSetupReadinessSteps<Answers>(select: (answers: Answers) => ReadinessSelection, architecture = process.arch, runtimeFactory = createSetupReadinessRuntime) {
  const toolContext = (context: StepContext<Answers>, signal: AbortSignal): SetupToolContext => ({ ...context, architecture, signal });
  return (["openssh", "docker", "wsl-holder"] as const).map((kind) => ({
    id: `readiness-${kind}`,
    applies: (context: StepContext<Answers>) => kind === "openssh" ? context.platform === "win32"
      : select(context.answers).gateway && (kind === "docker" || context.platform === "win32"),
    check: (context: StepContext<Answers>, signal: AbortSignal) => checkSetupReadiness(kind, toolContext(context, signal), runtimeFactory(toolContext(context, signal))),
    action: async (context: StepContext<Answers>, handoffs: ReadinessHandoffs, signal: AbortSignal): Promise<void> => {
      const local = toolContext(context, signal);
      const runtime = runtimeFactory(local);
      const check = () => checkSetupReadiness(kind, local, runtime);
      const before = await check();
      signal.throwIfAborted();
      if (before.state === "done-and-ours") return;
      if (before.state !== "absent") throw new SetupStepFailed(before.reason);
      if (kind === "wsl-holder") {
        await installWait({ progress: local.progress ?? bindInstallProgress(), signal }, "installing WSL holder", admissionClock, async () => {
          await recordInstallWrite(receiptSite(local.environment, local.platform, "setup"), { kind: "windows-task", taskName: WSL_HOLDER_TASK }, "created");
          await runtime.installHolder();
        });
      }
      else await handoffs.human(kind === "openssh" ? "Install Windows OpenSSH Client" : "Start Docker with a running server", check);
      signal.throwIfAborted();
      const after = await check();
      if (after.state !== "done-and-ours") throw new SetupStepFailed(after.reason);
    },
  })) satisfies SetupStep<Answers>[];
}
