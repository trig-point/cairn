import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isResumeSessionId, type AgentPermissionMode } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { CLAUDE_PROFILE_BLOCKING_HANDLER, sameAgentProfileIdentity, type AgentProfileIdentity } from "@cairn/contract/fleet";
import { systemClock } from "@cairn/model-relay";
import { profileDigest } from "./agent-profile.ts";
import { parseStoredProfileIdentity, readApprovedProfile, withVerifiedAgentProfile, type VerifiedAgentProfileRead } from "./agent-profile-store.ts";
import { FleetGatewayFollower, gatewayRouteRequired } from "./fleet-gateway-follower.ts";
import { askGatewaysMoving } from "./gateway-move.ts";
import { fleetModeRecordPath } from "./fleet-mode-record.ts";
import type { LaunchRouteOutcome } from "./actions/launch-flags.ts";
import { fingerprintNativeExecutable, verifyHistoricalClaudeProfile, verifyHistoricalSelection, verifyPreparedClaudeProfile, verifyStagedClaudeProfile } from "./claude-profile-install.ts";
import { claudeLaunchPolicy } from "./claude-profile-policy.ts";
import { CLAUDE_DISCOVERY_ENV, claudeBlockingSettings, claudeDiscoveryFlags, hookCommand, probeClaudeBlockingRegistration } from "./claude-profile-probe.ts";
import { readPrivateClaudeProfileFile, writeClaudeProfileFile } from "./claude-profile-selection.ts";
import { LaunchRouteTable } from "./launch-routes.ts";
import { launchArgsWith } from "./model-gateway/index.ts";
import { paidConversationsPath, paidStartAccount } from "./paid-conversations.ts";
import { claudeSettingsDirectory, ClaudeSettingsFiles } from "./model-gateway/claude-settings-files.ts";
import { readGatewayRefusal } from "./model-gateway/record-gate.ts";
import { gatewayRouteDirectories, GatewayLaunchRoute, PROFILE_LAUNCH_FOLDER } from "./model-gateway/launch-route.ts";
import { probeBalancerPort, probeRelayStream } from "./model-gateway/probe.ts";
import { SYSTEM_DURABLE_WRITE_OPERATIONS } from "./durable-write.ts";
import { directoryAliases } from "./sessions/aliases.ts";
import { findClaudeSession } from "./sessions/claude.ts";
import { resolveClaudeHome } from "./transcript/claude/mapping.ts";
import { canonicalClaudeDirectory } from "./trust/claude-trust.ts";

const run = promisify(execFile);
const LAUNCH_CHECK_MS = 30_000;
const ROUTE_CHECK_MS = 3000;
const GATEWAY_OVERRIDES = /^(?:ANTHROPIC_BASE_URL|ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|(?:HTTPS?|ALL|NO)_PROXY|NODE_EXTRA_CA_CERTS)$/iu;

type Route = (paneId: string, settings: Readonly<Record<string, unknown>>) => Promise<LaunchRouteOutcome> | LaunchRouteOutcome;
type SeedResumeTrust = (cwd: string, environment: NodeJS.ProcessEnv) => Promise<void>;
export type ClaudeInvocation = Readonly<{
  executable: string; sha256: string; flags: readonly string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
  verify(): void;
}>;
type LaunchTarget = Readonly<{
  stateRoot: string;
  nodeId: string;
  executable: string;
  signal: AbortSignal;
  verificationSignal?: AbortSignal;
  identity: AgentProfileIdentity;
  resume?: Readonly<{ sessionId: string; assertHeld: (signal: AbortSignal) => Promise<void>; readApproval: (signal: AbortSignal) => Promise<unknown>;
    seedTrust?: SeedResumeTrust }>;
  cwd: string;
  environment: NodeJS.ProcessEnv;
  permissionMode: AgentPermissionMode;
  ownedGateway?: boolean;
  invoke?: (invocation: ClaudeInvocation) => Promise<number>;
  additionalFlags?: readonly string[];
  skillOverrides?: Readonly<Record<string, "off">> | undefined;
  paneId?: string;
  route: Route;
}>;
type MemberLaunch = Omit<LaunchTarget, "stateRoot" | "nodeId" | "route"> & { route?: Route };
type StartClaude = (onStarting?: () => void) => Promise<number>;

export async function prepareMemberClaudeResume(
  connector: NonNullable<CairnConfig["connector"]>, credential: { secret: string; nodeId: string },
  target: Omit<MemberLaunch, "identity" | "resume"> & {
    sessionId: string;
    readApproval: (identity: AgentProfileIdentity, signal: AbortSignal) => Promise<unknown>;
    seedTrust?: SeedResumeTrust;
  },
): Promise<{ profile: "pinned" | "unpinned"; start: StartClaude }> {
  const { sessionId, executable, environment, permissionMode } = target;
  if (!isResumeSessionId(sessionId) || !isAbsolute(executable)) throw new Error("Use a Claude session UUID and absolute executable path.");
  if (permissionMode === "bypass" && connector.allowBypass !== true) throw new Error("Claude bypass is disabled.");
  const identity = readClaudeProfileSession(connector.paths.stateRoot, credential.nodeId, sessionId);
  const follower = memberGatewayFollower(connector, credential.nodeId);
  if (identity === undefined && !follower.usesOwnSignIn()) throw new Error(gatewayRouteRequired("claude"));
  const cwd = await canonicalClaudeDirectory(target.cwd);
  const claudeHome = memberClaudeHome(connector, environment);
  const signal = target.verificationSignal ?? target.signal;
  const assertHeld = async (resumeSignal: AbortSignal) => {
    if (!await findClaudeSession({
      claudeHome, sessionId, aliases: directoryAliases(target.cwd, cwd, process.platform),
      resolvedDirectory: cwd, platform: process.platform, signal: resumeSignal, verifyResumeDirectory: identity !== undefined,
    })) throw new Error("Claude session was not found in this directory.");
  };
  await assertHeld(signal);
  if (identity === undefined) {
    return { profile: "unpinned", start: (onStarting) => {
      if (!follower.usesOwnSignIn()) throw new Error(gatewayRouteRequired("claude"));
      if (readClaudeProfileSession(connector.paths.stateRoot, credential.nodeId, sessionId) !== undefined) {
        throw new Error("Claude session pin changed.");
      }
      paidStartAccount(paidConversationsPath(connector.paths.stateRoot), sessionId, undefined);
      signal.throwIfAborted();
      onStarting?.();
      return startInteractive(executable, ["--resume", sessionId,
        ...(permissionMode === "bypass" ? ["--dangerously-skip-permissions"] : [])], cwd, environment, target.signal);
    } };
  }
  const { seedTrust } = target;
  const start = await prepareMemberClaudeProfile(connector, credential, {
    ...target, cwd, identity, resume: { sessionId, assertHeld, readApproval: resumeSignal => target.readApproval(identity, resumeSignal),
      ...(seedTrust === undefined ? {} : { seedTrust }) },
  });
  return { profile: "pinned", start };
}

export async function verifyMemberClaudeResume(
  connector: NonNullable<CairnConfig["connector"]>, nodeId: string, sessionId: string, cwd: string,
  target: {
    executable: string | undefined;
    signal: AbortSignal;
    environment: NodeJS.ProcessEnv;
    readApproval(identity: AgentProfileIdentity, signal: AbortSignal): Promise<unknown>;
  },
): Promise<AgentProfileIdentity | undefined> {
  const stateRoot = connector.paths.stateRoot;
  const identity = readClaudeProfileSession(stateRoot, nodeId, sessionId);
  const resolvedDirectory = await canonicalClaudeDirectory(cwd);
  if (!await findClaudeSession({
    claudeHome: identity === undefined ? resolveClaudeHome(connector.transcript.claudeHome, target.environment, homedir()).path
      : memberClaudeHome(connector, target.environment),
    sessionId,
    aliases: directoryAliases(cwd, resolvedDirectory, process.platform), resolvedDirectory, platform: process.platform,
    signal: target.signal, verifyResumeDirectory: identity !== undefined,
  })) throw new Error("Claude session was not found in this directory.");
  if (identity === undefined) return undefined;
  if (target.executable === undefined) throw new Error("Qualified Claude executable is unavailable.");
  const approved = readApprovedProfile(await target.readApproval(identity, target.signal));
  if (!sameAgentProfileIdentity(approved.identity, identity)) throw new Error("Claude profile approval changed.");
  await verifyHistoricalClaudeProfile({ ...target, executable: target.executable, stateRoot, nodeId }, approved);
  return identity;
}

function memberClaudeHome(connector: NonNullable<CairnConfig["connector"]>, environment: NodeJS.ProcessEnv): string {
  const home = environment.CLAUDE_CONFIG_DIR ?? join(environment.HOME ?? environment.USERPROFILE ?? homedir(), ".claude");
  if (connector.transcript.claudeHome !== undefined && connector.transcript.claudeHome !== home) {
    throw new Error("Claude configured home differs from the launch home.");
  }
  return home;
}


export async function prepareMemberClaudeProfile(
  connector: NonNullable<CairnConfig["connector"]>, credential: { secret: string; nodeId: string },
  target: MemberLaunch,
): Promise<StartClaude> {
  const stateRoot = connector.paths.stateRoot;
  const launchRoot = join(stateRoot, PROFILE_LAUNCH_FOLDER);
  const claudeHome = memberClaudeHome(connector, target.environment);
  if (target.permissionMode === "bypass" && connector.allowBypass !== true) throw new Error("Claude bypass is disabled.");
  const table = new LaunchRouteTable(connector.agentRoutes);
  const files = new ClaudeSettingsFiles({ routeDirectory: claudeSettingsDirectory(launchRoot) });
  const config = connector.modelGateway;
  if (config !== undefined && Object.keys(target.environment).some(name => GATEWAY_OVERRIDES.test(name))) {
    throw new Error("Claude environment overrides the gateway route.");
  }
  if (target.route !== undefined) {
    return await prepareClaudeProfileLaunch({ ...target, stateRoot, nodeId: credential.nodeId, route: target.route });
  }
  const follower = memberGatewayFollower(connector, credential.nodeId);
  follower.hostMove(await askGatewaysMoving(connector) === "moving");
  if (config === undefined && !follower.usesOwnSignIn()) throw new Error(gatewayRouteRequired("claude"));
  const claude = config?.claude;
  if (config !== undefined && claude === undefined) throw new Error("Gateway lacks Claude.");
  const held = config?.mode === "gateway" ? await readGatewayRefusal(target.environment) : undefined;
  if (held !== undefined) throw new Error(held);
  const gateway = config === undefined || claude === undefined ? undefined : {
    route: new GatewayLaunchRoute({
      ports: { claude: claude.port }, clientKeyPath: config.clientKeyPath, claudeCaCertPath: claude.caCertPath,
      claudeHome, routeDirectory: gatewayRouteDirectories(stateRoot).profile,
      ...(config.mode !== "gateway" ? {} : { held: () => readGatewayRefusal(target.environment) }),
    }),
    probe: () => config.mode === "gateway" ? probeBalancerPort("claude", claude.port, systemClock, ROUTE_CHECK_MS)
      : probeRelayStream({ relayUrl: config.relayUrl, secret: credential.secret, balancer: "claude", clock: systemClock, waitMs: ROUTE_CHECK_MS }),
  };
  return await prepareClaudeProfileLaunch({
    ...target, stateRoot, nodeId: credential.nodeId,
    ownedGateway: gateway !== undefined,
    route: (paneId, settings) => follower.launchRoute((account, kind, pane, wait, cwd) =>
      launchArgsWith(account, table, gateway, kind, pane, wait, files, claudeHome, cwd, undefined, settings)
    // Nobody names a key for a pinned resume, so a paid conversation is refused.
    )(paidStartAccount(paidConversationsPath(stateRoot), target.resume?.sessionId, undefined),
      "claude", paneId, ROUTE_CHECK_MS, target.cwd),
  });
}

function memberGatewayFollower(connector: NonNullable<CairnConfig["connector"]>, nodeId: string): FleetGatewayFollower {
  return new FleetGatewayFollower({
    route: connector.modelGateway, nodeId, recordPath: fleetModeRecordPath(connector.paths.stateRoot),
    onDiagnostic: () => undefined,
  });
}

export function claudeProfileLaunchSettings(
  denyTools: readonly string[],
  hooks: readonly { tool: string; command: string }[],
  skillOverrides?: Readonly<Record<string, "off">>,
): Readonly<Record<string, unknown>> {
  const blocking = claudeBlockingSettings(denyTools, hooks);
  return skillOverrides === undefined ? blocking : { ...blocking, skillOverrides };
}

export async function prepareClaudeProfileLaunch(target: LaunchTarget, readPolicy = claudeLaunchPolicy): Promise<StartClaude> {
  if (target.permissionMode !== "default" && target.permissionMode !== "bypass") {
    throw new Error("Claude permission mode is unqualified.");
  }
  if (process.platform !== "darwin") throw new Error("Claude profile launch is unqualified on this platform.");
  const signal = AbortSignal.any([target.signal, target.verificationSignal ?? target.signal, AbortSignal.timeout(LAUNCH_CHECK_MS)]);
  const cwd = target.cwd;
  const identity = Object.freeze({ ...target.identity });
  const lifetime = target.signal;
  const env = Object.freeze({ ...target.environment });
  const request = { ...target, signal };
  const resume = target.resume;
  const approval = async () => {
    if (resume === undefined) return undefined;
    const approved = readApprovedProfile(await resume.readApproval(signal));
    if (!sameAgentProfileIdentity(approved.identity, identity)) throw new Error("Claude profile approval changed.");
    return approved;
  };
  const approved = await approval();
  const pin = approved === undefined
    ? await verifyStagedClaudeProfile(request, identity) : await verifyHistoricalClaudeProfile(request, approved);
  // Seed after checking the historical pin, before launch policy reads the trust file.
  await resume?.seedTrust?.(cwd, env);
  const policy = await readPolicy(cwd, env, pin.namespace, pin.rulesDirectory, signal);
  const node = await fingerprintNativeExecutable(process.execPath, signal);
  if (pin.dispatcherPath === undefined || pin.policies.length !== 1 || pin.policies[0]?.handler !== CLAUDE_PROFILE_BLOCKING_HANDLER) {
    throw new Error("Claude blocking hook policy is unqualified.");
  }
  const descriptor = pin.policies[0];
  const command = hookCommand(node.path, pin.dispatcherPath, descriptor.path, descriptor.digest, descriptor.handler, "WebFetch");
  const sessionId = resume?.sessionId ?? randomUUID();
  const blocking = claudeBlockingSettings(["WebFetch"], [{ tool: "WebFetch", command }]);
  const settings = claudeProfileLaunchSettings(["WebFetch"], [{ tool: "WebFetch", command }], target.skillOverrides);
  const route = await target.route(target.paneId ?? sessionId, settings);
  if (!route.accepted) throw new Error(route.reason);
  try {
    const verifySettings = route.verifySettings;
    if (verifySettings === undefined || route.flags.length !== 2 || route.flags[0] !== "--settings" ||
      route.flags[1] === undefined || !isAbsolute(route.flags[1])) throw new Error("Claude route settings cannot be composed.");
    // Auto memory from an earlier turn could otherwise load rules outside the pinned profile.
    const launchEnv = Object.freeze({ ...env, [CLAUDE_DISCOVERY_ENV]: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", DISABLE_AUTOUPDATER: "1" });
    const flags = Object.freeze([
      ...route.flags, ...claudeDiscoveryFlags(pin), resume === undefined ? "--session-id" : "--resume", sessionId,
      ...(target.permissionMode === "bypass" ? ["--dangerously-skip-permissions"] : ["--permission-mode", "default"]),
      ...(target.additionalFlags ?? []),
    ]);
    await probeClaudeBlockingRegistration(pin, pin.executable, pin.version, signal, command, blocking.permissions.deny, target.permissionMode);
    const version = await run(pin.executable, ["--version"], { cwd, env: launchEnv, signal, windowsHide: true });
    if (version.stdout.trim() !== `${pin.version} (Claude Code)`) throw new Error("Claude executable version changed.");
    verifySettings();
    await checkAuthPolicy(pin.executable, cwd, launchEnv, route.flags, target.ownedGateway === true, signal);
    return async (onStarting) => {
      let paneVerified = false;
      try {
        const latestApproval = await approval();
        const rechecked = latestApproval === undefined
          ? await verifyStagedClaudeProfile(request, identity) : await verifyHistoricalClaudeProfile(request, latestApproval);
        const runtime = await fingerprintNativeExecutable(node.path, signal);
        const latestPolicy = await readPolicy(cwd, env, pin.namespace, pin.rulesDirectory, signal);
        if (rechecked.rulesDirectory !== pin.rulesDirectory || rechecked.executable !== pin.executable ||
          rechecked.executableDigest !== pin.executableDigest ||
          runtime.sha256 !== node.sha256 || JSON.stringify(latestPolicy) !== JSON.stringify(policy)) {
          throw new Error("Claude launch policy changed during verification.");
        }
        if (resume !== undefined) {
          await resume.assertHeld(signal);
          await assertClaudeSessionInactive(pin.executable, resume.sessionId, cwd, launchEnv, route.flags, signal);
        }
        const verifyResume = (current: VerifiedAgentProfileRead) => {
          verifySettings();
          if (latestApproval === undefined) throw new Error("Claude resume approval is unavailable.");
          const saved = readClaudeProfileSession(request.stateRoot, request.nodeId, sessionId);
          if (saved === undefined || !sameAgentProfileIdentity(saved, identity)) throw new Error("Claude session pin changed.");
          verifyHistoricalSelection(request, current, latestApproval, { path: pin.executable, sha256: pin.executableDigest }, pin.rulesDirectory);
          signal.throwIfAborted();
        };
        const result = await withVerifiedAgentProfile(request.stateRoot, request.nodeId, current => {
          if (latestApproval === undefined) {
            verifySettings();
            if (current.status !== "verified" || !sameAgentProfileIdentity(current.profile.identity, identity)) {
              throw new Error("Claude profile changed before launch.");
            }
            verifyPreparedClaudeProfile(request, current.profile, pin);
            recordProfileSession(request.stateRoot, request.nodeId, sessionId, identity);
          } else {
            verifyResume(current);
            recordManagedSession(request.stateRoot, request.nodeId, sessionId);
          }
          signal.throwIfAborted();
          onStarting?.();
          if (target.invoke !== undefined) {
            return target.invoke({ executable: pin.executable, sha256: pin.executableDigest, flags, cwd, env: launchEnv, signal,
              verify: () => withVerifiedAgentProfile(request.stateRoot, request.nodeId, verifyResume, 25) });
          }
          return startInteractive(pin.executable, flags, cwd, launchEnv, lifetime);
        });
        paneVerified = target.invoke !== undefined && result === 0;
        return result;
      } finally {
        if (paneVerified) route.settle?.();
        else route.release?.();
      }
    };
  } catch (error) {
    route.release?.();
    throw error;
  }
}

async function assertClaudeSessionInactive(
  executable: string, sessionId: string, cwd: string, env: NodeJS.ProcessEnv, flags: readonly string[], signal: AbortSignal,
): Promise<void> {
  const { stdout } = await run(executable, [...flags, "agents", "--json"], { cwd, env, signal, windowsHide: true });
  const sessions: unknown = JSON.parse(stdout);
  if (!Array.isArray(sessions) || sessions.some((active: { sessionId?: unknown } | null) =>
    typeof active?.sessionId !== "string" || active.sessionId === sessionId)) {
    throw new Error("Claude session is open or could not be checked.");
  }
}

async function checkAuthPolicy(
  executable: string, cwd: string, env: NodeJS.ProcessEnv, settingsFlags: readonly string[], ownedGateway: boolean, signal: AbortSignal,
): Promise<void> {
  try {
    const { stdout } = await run(executable, [...settingsFlags, "auth", "status"], { cwd, env, signal, windowsHide: true });
    const auth = JSON.parse(stdout) as Record<string, unknown>;
    const personal = auth["storedClaudeAiLogin"] === true &&
      (auth["subscriptionType"] === "pro" || auth["subscriptionType"] === "max" || auth["subscriptionType"] === "free");
    const key = auth["authMethod"] === "api_key" && auth["apiKeySource"] === "ANTHROPIC_API_KEY";
    const gateway = ownedGateway && auth["authMethod"] === "oauth_token";
    if (auth["loggedIn"] === true && auth["apiProvider"] === "firstParty" && (personal || key || gateway)) return;
  } catch (error) {
    throw new Error("Claude account policy could not be qualified.", { cause: error });
  }
  throw new Error("Claude account policy is unqualified.");
}

function startInteractive(executable: string, flags: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, flags, { cwd, env, stdio: "inherit", signal, windowsHide: true });
    child.once("error", reject);
    child.once("close", (code, exitSignal) => {
      if (code === null) reject(new Error(`Claude exited on ${exitSignal ?? "unknown signal"}.`));
      else resolve(code);
    });
  });
}

function sessionPinPath(stateRoot: string, nodeId: string, sessionId: string): string {
  return join(stateRoot, "claude-profile-sessions", profileDigest(nodeId), sessionId);
}

function recordProfileSession(stateRoot: string, nodeId: string, sessionId: string, identity: AgentProfileIdentity): void {
  recordManagedSession(stateRoot, nodeId, sessionId);
  writeClaudeProfileFile(sessionPinPath(stateRoot, nodeId, sessionId), JSON.stringify(identity) + "\n");
}

function recordManagedSession(stateRoot: string, nodeId: string, sessionId: string): void {
  const path = sessionPinPath(stateRoot, nodeId, sessionId);
  if (lstatSync(`${path}.managed`, { throwIfNoEntry: false }) === undefined) {
    writeClaudeProfileFile(`${path}.managed`, `${sessionId}\n`);
  }
  SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(dirname(dirname(path)));
  SYSTEM_DURABLE_WRITE_OPERATIONS.syncDirectory(stateRoot);
}

export function readClaudeProfileSession(stateRoot: string, nodeId: string, sessionId: string): AgentProfileIdentity | undefined {
  if (!isResumeSessionId(sessionId)) throw new Error("Invalid Claude session UUID.");
  try {
    const path = sessionPinPath(stateRoot, nodeId, sessionId);
    for (const directory of [dirname(dirname(path)), dirname(path)]) {
      const info = lstatSync(directory, { throwIfNoEntry: false });
      if (info !== undefined && (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) !== 0)) {
        throw new Error("Claude session pin directory is not private.");
      }
    }
    const text = readPrivateClaudeProfileFile(path);
    if (text !== undefined) return parseStoredProfileIdentity(JSON.parse(text));
    if (lstatSync(`${path}.managed`, { throwIfNoEntry: false }) === undefined) return undefined;
    throw new Error("Managed Claude session pin is missing.");
  } catch (error) {
    throw new Error("Claude session pin could not be verified.", { cause: error });
  }
}

export async function refuseClaudeProfileResume(stateRoot: string, nodeId: string, sessionId: string): Promise<void> {
  if (await hasClaudeProfileSession(stateRoot, nodeId, sessionId)) {
    throw new Error("Claude profile relaunch needs a verified invocation.");
  }
}

export function hasClaudeProfileSession(stateRoot: string, nodeId: string, sessionId: string): Promise<boolean> {
  if (!isResumeSessionId(sessionId)) return Promise.resolve(false);
  try {
    return Promise.resolve(readClaudeProfileSession(stateRoot, nodeId, sessionId) !== undefined);
  } catch {
    return Promise.resolve(true);
  }
}
