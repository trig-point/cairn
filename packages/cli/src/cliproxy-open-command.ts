import { geminiUpdateRefusal } from "./model-gateway-record.ts";
import { BALANCER_PAGES } from "@cairn/contract";
import { readGatewayMoveRefusal } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { admissionClock } from "./admission-probe.ts";
import { tryTakeRunLock } from "./backup/run-lock.ts";
import { copyToClipboard } from "./clipboard.ts";
import { cliproxyDiagnostic } from "./cliproxy-install.ts";
import { verifyKeyOnly } from "@cairn/host-service/cliproxy-install";
import { relayFilterProof, turnOffGeminiPage, turnOnGeminiPage } from "./cliproxy-page.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";
import { MemberHandoffPending, requireNoMemberHandoff } from "./member-handoff-guard.ts";
import type { FilterProof, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

type Context = Readonly<{
  environment: NodeJS.ProcessEnv;
  platform: NodeJS.Platform;
  adapter: ModelGatewayDockerAdapter;
  signal?: AbortSignal;
  print: (line: string) => void;
  prove?: FilterProof;
  /** Ends a clipboard program that hangs. */
  clipboardLimit?: () => AbortSignal;
  /** A smoke run names its own container. */
  containerName?: string;
}>;

/** `open gemini` and `close gemini`. */
export async function runGeminiPageCommand(args: readonly string[], context: Context): Promise<number> {
  const [action, name] = args;
  if (args.length !== 2 || (action !== "open" && action !== "close") || name !== "gemini") {
    context.print(`Usage: cairn model-gateway ${action === "open" || action === "close" ? action : "<open|close>"} gemini`);
    return 2;
  }
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await run(action, context);
  } catch (error) {
    context.print(error instanceof MemberHandoffPending ? error.message : cliproxyDiagnostic(error, `The Gemini page could not be ${action === "open" ? "opened" : "turned off"}.`));
  } finally {
    await emitCommandRun("cliproxy-open-command.ts", started, exitCode, context.environment);
  }
  return exitCode;
}

async function run(action: "open" | "close", context: Context): Promise<number> {
  const paths = resolveHostInstallPaths(context.environment, "");
  const attempt = await tryTakeRunLock(paths.lockPath, `cairn model-gateway ${action}`);
  if (attempt.kind !== "held") {
    context.print(attempt.kind === "busy" ? "Model gateway is busy." : "Model gateway lock unavailable.");
    return 1;
  }
  try {
    const refusal = await readGatewayMoveRefusal(context.environment);
    if (refusal !== undefined) {
      context.print(refusal);
      return 1;
    }
    await requireNoMemberHandoff(context.environment);
    const problems: string[] = [];
    const { modelGateway } = await readInstallRecord(paths.recordPath, problems);
    if (problems.length > 0 || !modelGateway?.balancers?.includes("gemini")) {
      context.print(problems.length > 0 ? "Model gateway install record unavailable." : "Gemini gateway is not installed.");
      return 1;
    }
    const updateRefusal = geminiUpdateRefusal(modelGateway);
    if (updateRefusal !== undefined) {
      context.print(updateRefusal);
      return 1;
    }
    const { adapter, signal, containerName, prove = relayFilterProof(context.environment) } = context;
    const progress = bindInstallProgress();
    if (action === "close") {
      await installWait({ progress }, "turning the Gemini page off", admissionClock, () => turnOffGeminiPage(adapter, modelGateway, signal, containerName));
      context.print("Gemini page is off.");
      return 0;
    }
    const key = await installWait({ progress }, "checking the Gemini page", admissionClock,
      () => turnOnGeminiPage(adapter, modelGateway, prove, signal, containerName, verifyKeyOnly));
    const copy = await copyToClipboard(key, context.platform, context.environment, context.clipboardLimit);
    if (copy !== "copied") {
      context.print(copy === "unconfirmed" ? "Copy not confirmed. Clear your clipboard." : "Key not copied: no clipboard here.");
      return 1;
    }
    context.print(`Key copied. Open ${BALANCER_PAGES.gemini.url} and paste it.`);
    return 0;
  } finally {
    attempt.lock.release();
  }
}
