import { AsyncLocalStorage } from "node:async_hooks";
import type { ToolProcessOptions, ToolProcessResult } from "./setup-tool-process-types.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import type { SetupToolContext } from "./setup-tool-spec.ts";
import { OutsideCommandFailure, withOutsideCommandStepFallback } from "./outside-command.ts";

type UninstallCommandContext = SetupToolContext & { print?: (message: string) => void };
const contexts = new AsyncLocalStorage<UninstallCommandContext>();
const CREDENTIAL_PHASE_DEADLINE_MS = 600_000;

export function withUninstallCommandContext<Value>(context: Pick<UninstallCommandContext, "platform" | "environment" | "downloadDelay" | "print">, work: () => Promise<Value>): Promise<Value> {
  return contexts.run({ ...context, architecture: process.arch, signal: new AbortController().signal }, work);
}

export function reportUninstallCommandFailure(error: unknown): void {
  if (error instanceof OutsideCommandFailure) contexts.getStore()?.print?.(error.message);
}

export function uninstallCommandContext(environment?: NodeJS.ProcessEnv): SetupToolContext {
  const context = contexts.getStore() ?? { platform: process.platform, architecture: process.arch, environment: process.env, signal: new AbortController().signal };
  return environment === undefined ? context : { ...context, environment };
}

export async function runUninstallTool(program: string, argumentsList: readonly string[], environment?: NodeJS.ProcessEnv,
  options: ToolProcessOptions = {}, kind: "local" | "network" = "local", caller?: AbortSignal): Promise<ToolProcessResult> {
  const context = uninstallCommandContext(environment);
  const signal = caller === undefined ? context.signal : AbortSignal.any([context.signal, caller]);
  const run = async () => {
    return captureLoggedToolProcess({ ...context, signal }, program, argumentsList, context.environment, { ...options, kind,
      retry: (result) => /connection (?:reset|refused)|TLS handshake|temporary failure|temporarily unavailable|no such host|network is unreachable/iu.test(result.stderr) });
  };
  if (kind === "local") return run();
  return withOutsideCommandStepFallback(CREDENTIAL_PHASE_DEADLINE_MS, run);
}
