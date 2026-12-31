import { dirname } from "node:path";
import { LOCAL_SIGN_IN_CODE_MS, LOCAL_SIGN_IN_CODE_PATH, LOCAL_SIGN_IN_COMMAND, LOCAL_SIGN_IN_PAGE_PATH, PERSON_CHECK_RECOVERY_FLAG, PERSON_CHECK_RECOVERY_FILE_NAME } from "@cairn/contract";
import { loadConfig, resolveFleetStatePath } from "@cairn/contract/config";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import type { DashboardBrowser } from "./dashboard-browser.ts";
import { bindInstallProgress, installWait } from "./install-progress.ts";

const REQUEST_LIMIT_MS = 10_000;

type Context = Readonly<{
  environment: NodeJS.ProcessEnv;
  /** Its own opener: it neither prints nor logs the address, which carries the code. */
  browser: DashboardBrowser;
  openOnly?: boolean;
  signal: AbortSignal;
  print: (line: string) => void;
  warn: (line: string) => void;
}>;

/** `cairn open`: asks this computer's host for a one-time code and opens the page with it. */
export async function runOpenCommand(args: readonly string[], context: Context): Promise<number> {
  const recovery = args[0] === PERSON_CHECK_RECOVERY_FLAG && args.length === 1;
  if (args.length > 0 && !recovery) {
    context.print(`Usage: ${LOCAL_SIGN_IN_COMMAND} [${PERSON_CHECK_RECOVERY_FLAG}]`);
    return 2;
  }
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    exitCode = await open(context, recovery);
  } finally {
    await emitCommandRun("open-command.ts", started, exitCode, context.environment);
  }
  return exitCode;
}

async function open(context: Context, recovery: boolean): Promise<number> {
  const { sidecar, tunnel } = await loadConfig({ environment: context.environment, onWarning: context.warn });
  if (recovery && (sidecar.hostMode !== "local" || tunnel.browserHostname !== undefined || sidecar.access !== undefined)) {
    context.print("Key recovery needs a local install.");
    return 1;
  }
  if (sidecar.access !== undefined) {
    if (context.openOnly === true) return 1;
    context.print(tunnel.browserHostname === undefined ? "This install signs in through Cloudflare." : `Open https://${tunnel.browserHostname}`);
    return 0;
  }
  if (sidecar.port === 0) {
    context.print("The host has no fixed port.");
    return 1;
  }
  if (!sidecar.authToken.isConfigured()) {
    context.print("Set sidecar.authToken in the config");
    return 1;
  }
  const token = sidecar.authToken.reveal();
  const host = sidecar.bindHost === "::1" ? "[::1]" : "127.0.0.1";
  let response: Response;
  try {
    response = await installWait({ progress: bindInstallProgress() }, "asking the host", admissionClock, () => fetch(`http://${host}:${sidecar.port}${LOCAL_SIGN_IN_CODE_PATH}`, {
      method: "POST", redirect: "error", signal: AbortSignal.any([context.signal, AbortSignal.timeout(REQUEST_LIMIT_MS)]),
      headers: { authorization: `Bearer ${token}` },
    }));
  } catch (error: unknown) {
    const code = (error as { cause?: { code?: unknown } }).cause?.code;
    context.print(`Cairn's host is not answering on this computer${typeof code === "string" ? ` (${code})` : ""}.`);
    return 1;
  }
  const reply = await response.json().catch((error: unknown) => ({ error: `The host's answer could not be read (${error instanceof Error ? error.name : "unknown"})` })) as { code?: unknown; origin?: unknown; error?: unknown };
  if (!response.ok || typeof reply.code !== "string" || typeof reply.origin !== "string") {
    context.print(typeof reply.error === "string" ? reply.error : `The host refused the sign-in (HTTP ${response.status}).`);
    return 1;
  }
  if (recovery && !await permitRecovery(context, reply.code)) return 1;
  if (await context.browser.open(`${reply.origin}${LOCAL_SIGN_IN_PAGE_PATH}#code=${reply.code}`, context.signal)) {
    context.print("Opened Cairn in your browser.");
    return 0;
  }
  if (context.openOnly === true) return 1;
  context.print(`Open ${reply.origin} on this computer and enter the code within ${LOCAL_SIGN_IN_CODE_MS / 1_000} seconds.`);
  context.print(context.browser.highlight(reply.code));
  return 0;
}

async function permitRecovery(context: Context, code: string): Promise<boolean> {
  try {
    const { savePersonRecoveryPermit } = await import("@cairn/sidecar");
    await savePersonRecoveryPermit(dirname(resolveFleetStatePath(undefined, context.environment)), code);
    return true;
  } catch (error) {
    context.warn(`Could not save ${PERSON_CHECK_RECOVERY_FILE_NAME}: ${error instanceof Error ? error.name : "unknown error"}`);
    return false;
  }
}
