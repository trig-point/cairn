import { GEMINI_GATEWAY_REFUSALS } from "@cairn/contract/fleet";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { agentCliExecutableFor } from "@cairn/contract";
import { readReleaseBuild, type CairnConfig } from "@cairn/contract/config";
import { AGY_PATH_KEY } from "@cairn/host-service";
import { childEnvironment, withoutMuseKeys } from "./child-environment.ts";
import type { GeminiGatewayLaunchRoute } from "./actions/launch-flags.ts";
import { GEMINI_ACP_FOLDER_ARGUMENT, GEMINI_ACP_FOLDER_OPTION, prepareGeminiAcpFolder, readAgyAcpHelp, type AcpFolderPrivacy } from "./gemini-acp-folder.ts";
import { windowsAgyExecutable, type WindowsAgyResolver } from "./gemini-windows-agy.ts";
import { GeminiGatewayAcpRefusal, geminiChildEnvironment } from "./gemini-launch-env.ts";
import { nativeLaunchTarget } from "./managed-pane-launch.ts";
import { codexAppServerFromConfig, type CodexAppServer } from "./transcript/codex/app-server.ts";
import { MuseServeClient, type MuseServeChild } from "./transcript/muse/serve-client.ts";
import type { MuseLaunch } from "./muse-launch-env.ts";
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
  muse: MuseLaunch,
  seams: Readonly<{ startChild?: (args: readonly string[], env: NodeJS.ProcessEnv) => MuseServeChild }> = {},
): MuseServeClient {
  const env = childEnvironment(process.env, muse.env, []);
  return new MuseServeClient({
    cwd,
    commandArgs: muse.serveArgs,
    env,
    ...(seams.startChild === undefined ? {} : { startChild: () => seams.startChild!(muse.serveArgs, env) }),
    clientVersion: readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic),
    onDiagnostic,
    env: withoutMuseKeys(process.env),
  });
}

/** The agy a gateway call may run: a native file, and on Windows the installed one. */
async function gatewayAgyExecutable(platform: NodeJS.Platform, configured: string | undefined,
  resolveAgy: WindowsAgyResolver | undefined): Promise<string> {
  if (platform === "win32") {
    const found = await windowsAgyExecutable(configured, resolveAgy);
    if (found === "elsewhere") throw new GeminiGatewayAcpRefusal(GEMINI_GATEWAY_REFUSALS["agy-location-unsupported"]);
    if (found === "unavailable") throw new GeminiGatewayAcpRefusal();
    return found.executable;
  }
  if ((platform !== "darwin" && platform !== "linux") || configured === undefined) throw new GeminiGatewayAcpRefusal();
  const target = await nativeLaunchTarget(configured);
  if (target?.kind !== "native") throw new GeminiGatewayAcpRefusal();
  return target.executable;
}

/** Signed out, a gateway call works only from Cairn's own settings folder, so it is refused by name without one. */
async function requireGatewayFolder(executable: string, env: NodeJS.ProcessEnv, onDiagnostic: (message: string, error?: unknown) => void,
  readHelp: typeof readAgyAcpHelp, windowsPrivacy: AcpFolderPrivacy | undefined, signal: AbortSignal | undefined): Promise<void> {
  let help: string;
  try {
    help = await readHelp(executable, env, signal);
  } catch (error: unknown) {
    onDiagnostic("Gemini gateway: agy's options could not be read", error);
    throw new GeminiGatewayAcpRefusal(GEMINI_GATEWAY_REFUSALS["start-refused"]);
  }
  if (!help.includes(GEMINI_ACP_FOLDER_OPTION)) throw new GeminiGatewayAcpRefusal(GEMINI_GATEWAY_REFUSALS["agy-option-unsupported"]);
  if (!await prepareGeminiAcpFolder(env, onDiagnostic, windowsPrivacy)) throw new GeminiGatewayAcpRefusal(GEMINI_GATEWAY_REFUSALS["agy-settings-unwritten"]);
}

// Nothing listens here, so an agy that did try a request could not reach Google.
const UNANSWERED_GEMINI_ADDRESS = "http://127.0.0.1:9";

/** One short-lived `agy acp` client for a conversation create, find or list, in that session's directory. */
export async function createGeminiAcpClient(
  cwd: string,
  onDiagnostic: (message: string, error?: unknown) => void,
  environment: NodeJS.ProcessEnv,
  route: GeminiGatewayLaunchRoute | undefined,
  seams: Readonly<{ platform?: NodeJS.Platform; readHelp?: typeof readAgyAcpHelp; resolveAgy?: WindowsAgyResolver | undefined; windowsPrivacy?: AcpFolderPrivacy;
    listing?: boolean;
    signal?: AbortSignal;
    startChild?: (args: readonly string[], env: NodeJS.ProcessEnv, executable: string) => MuseServeChild }> = {},
): Promise<MuseServeClient> {
  const platform = seams.platform ?? process.platform;
  const configured = environment[AGY_PATH_KEY];
  let executablePath = typeof configured === "string" && configured.length > 0 ? configured : agentCliExecutableFor("gemini");
  if (route !== undefined) {
    const gatewayAgy = await gatewayAgyExecutable(platform, configured, seams.resolveAgy);
    // Both Windows callers (openServeSession and checkResume in actions/executor.ts) just verified; a check starts PowerShell.
    const refusal = platform === "win32" ? undefined : await route.verify();
    if (refusal !== undefined) throw new GeminiGatewayAcpRefusal(refusal);
    executablePath = gatewayAgy;
  } else if (seams.listing === true && platform === "win32") {
    // The installed agy a gateway call runs, which a connector's PATH can lack.
    executablePath = await gatewayAgyExecutable(platform, configured, seams.resolveAgy);
  }
  // agy lists nothing without a key or a sign-in, so a list gets a route's variables and reaches no route.
  const childEnv = route?.childEnv ?? (seams.listing === true ? geminiChildEnvironment(UNANSWERED_GEMINI_ADDRESS) : undefined);
  const env = childEnv === undefined ? environment : childEnvironment(environment, childEnv.set, childEnv.unset);
  const ownFolder = route !== undefined || seams.listing === true;
  if (ownFolder) await requireGatewayFolder(executablePath, env, onDiagnostic, seams.readHelp ?? readAgyAcpHelp, seams.windowsPrivacy, seams.signal);
  // agy takes the route's flags only ahead of the subcommand, and the folder only after it.
  const commandArgs = ownFolder ? [...(route?.flags ?? []), "acp", GEMINI_ACP_FOLDER_ARGUMENT] : ["acp"];
  const clientVersion = readReleaseBuild(dirname(fileURLToPath(import.meta.url)), onDiagnostic);
  return new MuseServeClient({
    executablePath,
    commandArgs,
    ...(seams.startChild === undefined ? {} : { startChild: () => seams.startChild!(commandArgs, env, executablePath) }),
    initializeParams: { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "cairn_connector", version: clientVersion } },
    sendInitialized: false,
    label: "agy acp",
    cwd,
    clientVersion,
    env,
    onDiagnostic,
  });
}
