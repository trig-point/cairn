import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { agentCliExecutableFor } from "@cairn/contract";
import { readReleaseBuild, type CairnConfig } from "@cairn/contract/config";
import { AGY_PATH_KEY } from "@cairn/host-service";
import { childEnvironment } from "./child-environment.ts";
import type { GeminiGatewayLaunchRoute } from "./actions/launch-flags.ts";
import { GeminiGatewayAcpRefusal } from "./gemini-launch-env.ts";
import { nativeLaunchTarget } from "./managed-pane-launch.ts";
import { codexAppServerFromConfig, type CodexAppServer } from "./transcript/codex/app-server.ts";
import { MuseServeClient } from "./transcript/muse/serve-client.ts";
import type { UplinkTimer } from "./uplink/socket.ts";

/**
 * The connector's one Codex app-server (task 13.4). It spawns nothing until a thread operation or
 * transcript read needs it, and runs in the user's home, never inside the install tree.
 */
export function createCodexAppServer(
  transcript: NonNullable<CairnConfig["connector"]>["transcript"],
  onDiagnostic: (message: string, error?: unknown) => void,
  timer: UplinkTimer = {
    setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
    clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
  },
  configArgs: readonly string[] = [],
  invocation?: Parameters<typeof codexAppServerFromConfig>[0]["invocation"],
  environment = process.env,
): CodexAppServer {
  return codexAppServerFromConfig({
    transcript,
    clientVersion: readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic),
    timer,
    onDiagnostic,
    configArgs,
    environment,
    ...(invocation === undefined ? {} : { invocation }),
  });
}

/** One short-lived `muse serve` client for a session create or find, in that session's directory. */
export function createMuseServeClient(
  cwd: string,
  onDiagnostic: (message: string, error?: unknown) => void,
): MuseServeClient {
  return new MuseServeClient({
    cwd,
    clientVersion: readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic),
    onDiagnostic,
  });
}

/** One short-lived `agy acp` client for a conversation create or find, in that session's directory. */
export async function createGeminiAcpClient(
  cwd: string,
  onDiagnostic: (message: string, error?: unknown) => void,
  environment: NodeJS.ProcessEnv,
  route: GeminiGatewayLaunchRoute | undefined,
): Promise<MuseServeClient> {
  const configured = environment[AGY_PATH_KEY];
  let executablePath = typeof configured === "string" && configured.length > 0 ? configured : agentCliExecutableFor("gemini");
  if (route !== undefined) {
    if ((process.platform !== "darwin" && process.platform !== "linux") || configured === undefined) {
      throw new GeminiGatewayAcpRefusal();
    }
    const target = await nativeLaunchTarget(configured);
    if (target?.kind !== "native") throw new GeminiGatewayAcpRefusal();
    const refusal = await route.verify();
    if (refusal !== undefined) throw new GeminiGatewayAcpRefusal(refusal);
    executablePath = target.executable;
  }
  const env = route === undefined ? environment : childEnvironment(environment, route.childEnv.set, route.childEnv.unset);
  const clientVersion = readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic);
  return new MuseServeClient({
    executablePath,
    // agy takes these only ahead of the subcommand.
    commandArgs: [...route?.flags ?? [], "acp"],
    initializeParams: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "cairn_connector", version: clientVersion } },
    sendInitialized: false,
    label: "agy acp",
    cwd,
    clientVersion,
    env,
    onDiagnostic,
  });
}
