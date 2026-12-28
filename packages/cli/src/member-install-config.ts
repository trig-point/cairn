import { keptHerdrLine, recordedHerdr } from "./recorded-herdr.ts";
import { realpath, stat } from "node:fs/promises";
import { access, constants } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { CONNECTOR_UPLINK_PATH } from "@cairn/contract";
export { validInstallerNodeId as validMemberId } from "@cairn/contract/fleet";
import { validInstallerNodeId as validMemberId } from "@cairn/contract/fleet";
import { validMemberMetadata, validMemberApplication } from "./member-install-record.ts";
import { inspectAgentEnvironment } from "@cairn/agent-environment";
import { configSchema, RETIRED_AGENT_CREDENTIALS_KEY, type CairnConfigInput } from "@cairn/contract/config";
import { buildMemberInstallConfig, MEMBER_INSTALL_BUILT_FILES, resolveMemberInstallPaths, InstallInputError } from "@cairn/contract/install-config";
import { resolveAgentCliInLoginShell, resolveDarwinExecutable, serviceName, type AgentCliResolver } from "@cairn/host-service";
import { applyReleaseDecisions, decideReleaseFields, movedLines, pathRulesFor, previousReleaseRoot, unmatchedDetail, type ReleaseFieldDecision } from "./release-paths.ts";
import { readOptionalText } from "./host-install-config.ts";
import { decodeConfigBytes, readOptionalBytes } from "./member-config-copy.ts";
import { retiredMemberValueSpans } from "./member-config-legacy.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { setWindowsCodexPath } from "./windows-codex-config.ts";
import { windowsHostConfig } from "./windows-host-config.ts";
import { checkMemberPaths, checkMemberPathAncestors, contained, type MemberPaths } from "./member-install-materials.ts";
import type { MemberInstallRecord, MemberInstallRequest, ResolvedMemberContext } from "./member-install-types.ts";
import { installStep } from "./install-progress.ts";
import { setScheduledReviewRepository } from "./member-review-runtime.ts";
import { AGENT_COMMANDS, NO_AGENT_CLI } from "./installed-agent-commands.ts";

export class MemberEndpointError extends Error {}
export function canonicalMemberUplink(value: string): string {
  let parsed: URL;
  try { parsed = new URL(value); }
  catch { throw new MemberEndpointError("uplink-invalid: --uplink-url must be a valid ws or wss URL"); }
  if (!["ws:", "wss:"].includes(parsed.protocol)) throw new MemberEndpointError("uplink-invalid: --uplink-url must use ws or wss");
  if (parsed.pathname !== CONNECTOR_UPLINK_PATH) throw new MemberEndpointError("uplink-invalid: --uplink-url must use the exact /connector path");
  if (parsed.search !== "" || parsed.hash !== "") throw new MemberEndpointError("uplink-invalid: --uplink-url must carry no query string or fragment; the machine credential goes to the host as a WebSocket subprotocol, never in the URL");
  if (parsed.username !== "" || parsed.password !== "") throw new MemberEndpointError("uplink-invalid: --uplink-url must carry no credentials; the machine credential authenticates it");
  if (parsed.protocol === "ws:" && !["127.0.0.1", "[::1]"].includes(parsed.hostname)) throw new MemberEndpointError("uplink-invalid: plaintext requires literal loopback");
  return parsed.href;
}
export class MemberFirstRunUsageError extends InstallInputError {}

export type MemberConfigPlan = Readonly<{
  paths: MemberPaths; record: MemberInstallRecord; config: CairnConfigInput; priorText?: string;
  nodeId: string; uplinkUrl: string; reviewResearchHost: string;
  /** The release folder this run installs from, saved on the record once the config reads back. */
  releaseRoot: string;
  /** Printed only after the written config reads back as planned. */
  movedLines: readonly string[];
}>;

export async function planMemberConfig(request: MemberInstallRequest, context: ResolvedMemberContext, problems: string[],
  options: { resolvePrograms?: boolean } = {}): Promise<MemberConfigPlan | undefined> {
  const provisional = resolveMemberInstallPaths(context.environment, request.nodeId ?? "pending");
  await checkMemberPaths(provisional, context.platform, problems);
  if (problems.length > 0) return undefined;
  const saved = await readMemberState(provisional, problems);
  if (problems.length > 0) return undefined;
  requireMemberFirstRunInputs(request, saved);
  const identity = resolveMemberIdentity(request, saved.record, saved.existing, problems);
  if (identity === undefined || problems.length > 0) return undefined;
  const paths = resolveMemberInstallPaths(context.environment, identity.nodeId);
  await checkMemberPaths(paths, context.platform, problems);
  const external = saved.record.member?.externalHerdr;
  const externalSockets = external?.sockets.map(socket => socket.url);
  checkMemberIdentityPaths(paths, saved, context.platform, problems, externalSockets);
  if (saved.existing !== undefined) await inspectSocketAncestors(saved.existing, paths, context.platform, problems);
  const session = request.session ?? saved.existing?.daemon.session;
  if (context.platform === "win32" && session !== undefined && session !== "default") { problems.push("Windows member install supports only herdr's default session"); return undefined; }
  const built = buildMemberInstallConfig({ ...identity, environment: context.environment, repositoryRoot: context.repositoryRoot,
    nodeProgram: context.nodeProgram ?? process.execPath, connectorLabel: `${context.servicePrefix}connector`,
    browserOrigin: request.browserOrigin,
    ...(session === undefined ? {} : { session }),
  });
  const desired = context.platform === "win32" ? windowsHostConfig(built, paths.herdr, `${context.servicePrefix}connector`.toLowerCase())
    : context.platform === "linux" ? withSystemdSupervisor(built, `${context.servicePrefix}connector`) : built;
  if (external !== undefined && saved.existing !== undefined) {
    if (request.session !== undefined && request.session !== saved.existing.daemon.session
      || request.takeOverHerdr !== true && request.herdr !== undefined && await resolveDarwinExecutable(request.herdr) !== external.programPath) problems.push("External Herdr settings cannot change.");
    desired.daemon = { ...desired.daemon, ...saved.existing.daemon };
    desired.connector!.daemon.clientSocketUrl = saved.existing.connector!.daemon.clientSocketUrl;
  }
  const rules = pathRulesFor(context.platform);
  const releaseRoot = rules.resolve(context.repositoryRoot);
  const supervisor = desired.connector?.supervisor;
  const previousRoot = supervisor === undefined || supervisor === null ? undefined : previousReleaseRoot(saved.record, serviceName(supervisor), rules);
  const releaseDecisions = saved.existing === undefined ? [] : decideReleaseFields(saved.existing, releaseRoot, previousRoot, request.overwrite, rules);
  const config = mergeMemberConfig(saved.existing, desired, request.overwrite, releaseDecisions, problems);
  // Allowing bypass exposes the option without selecting it for an agent.
  config.connector!.allowBypass = request.allowBypass ?? saved.existing?.connector?.allowBypass ?? (saved.existing === undefined);
  setScheduledReviewRepository(config.connector!, request.scheduledReviewRepository, request.overwrite, problems);
  setReviewDataHost(config, identity.nodeId, request.reviewDataHost, request.overwrite, problems);
  if (options.resolvePrograms !== false) {
    const codexProblems = await setWindowsCodexPath(config, context.platform, context.resolveCli, problems);
    codexProblems.forEach(context.warn ?? context.print ?? console.warn);
  }
  inspectMemberConfigPaths(config, paths, context.platform, problems, externalSockets);
  await inspectSocketAncestors(config, paths, context.platform, problems);
  return { paths, record: saved.record, config, ...(saved.priorText === undefined ? {} : { priorText: saved.priorText }), ...identity,
    releaseRoot, movedLines: movedLines(releaseDecisions) };
}

/** A member names the review data host only; the database and judge-write fields belong to the data host's own install. */
function setReviewDataHost(config: CairnConfigInput, nodeId: string, declared: string | undefined, overwrite: boolean, problems: string[]): void {
  if (declared === undefined) return;
  if (!validMemberId(declared)) { problems.push("invalid --review-data-host: expected a fleet node ID"); return; }
  const saved = config.reviewHistory;
  // An existing section naming this node as its own data host is left as is; the schema allows a member to be its own data host.
  if (saved?.dataHostNodeId === declared) return;
  if (declared === nodeId) { problems.push("--review-data-host must name another machine; a member install does not create the review database"); return; }
  if (saved !== undefined && !overwrite) { problems.push("reviewHistory.dataHostNodeId requires --overwrite"); return; }
  const kept = { ...(saved?.subscriptionJudge !== undefined && { subscriptionJudge: saved.subscriptionJudge }),
    ...(saved?.codexJudge !== undefined && { codexJudge: saved.codexJudge }),
    ...(saved?.claudeJudge !== undefined && { claudeJudge: saved.claudeJudge }) };
  config.reviewHistory = { dataHostNodeId: declared, ...kept };
}

type SavedMemberState = Readonly<{ record: MemberInstallRecord; existing: CairnConfigInput | undefined; priorText: string | undefined; hasRecord: boolean }>;
async function readMemberState(paths: MemberPaths, problems: string[]): Promise<SavedMemberState> {
  const record = await readInstallRecord(paths.recordPath, problems) as MemberInstallRecord;
  const recordText = await readOptionalText(paths.recordPath);
  const priorBytes = await readOptionalBytes(paths.configPath);
  const priorText = priorBytes === undefined ? undefined : decodeConfigBytes(priorBytes);
  if (priorBytes !== undefined && priorText === undefined) problems.push("member-config-invalid: config is not valid UTF-8");
  const existing = parseExistingMember(priorText, problems);
  if (record.member !== undefined && !validMemberMetadata(record.member)) problems.push("member-record-invalid: protected review host and identity cannot be guessed");
  if (record.member !== undefined && record.memberApplication === undefined) problems.push("member-application-missing: recorded application state cannot be guessed");
  if (record.memberApplication !== undefined && !validMemberApplication(record.memberApplication)) problems.push("member-application-invalid: pending state needs manual recovery");
  if (record.memberApplication !== undefined && record.member === undefined) problems.push("member-record-missing: application cannot run without protected member metadata");
  if (validMemberApplication(record.memberApplication) && record.memberApplication.pendingCleanup.some((name) => !Object.hasOwn(record.services, name))) problems.push("member-cleanup-invalid: pending removal target is not recorded");
  if (recordText !== undefined && record.member === undefined) problems.push("member-record-missing: reinstall cannot guess protected member metadata");
  if (record.member !== undefined && priorBytes === undefined && record.memberApplication?.pending !== true) problems.push("member-config-missing: recorded configuration needs manual recovery");
  return { record, existing, priorText, hasRecord: recordText !== undefined };
}

function requireMemberFirstRunInputs(request: MemberInstallRequest, saved: SavedMemberState): void {
  if (saved.hasRecord) return;
  const missing: string[] = [];
  if (request.nodeId === undefined) missing.push("--node-id");
  if (request.reviewResearchHost === undefined) missing.push("--review-research-host");
  if (request.uplinkUrl === undefined && saved.existing?.connector?.uplink.url === undefined) missing.push("--uplink-url");
  if (missing.length > 0) throw new MemberFirstRunUsageError(`first member install requires ${missing.join(", ")}`);
}

function resolveMemberIdentity(request: MemberInstallRequest, record: MemberInstallRecord, existing: CairnConfigInput | undefined, problems: string[]) {
  const metadata = record.member;
  const nodeId = request.nodeId ?? metadata?.nodeId;
  const uplinkInput = request.uplinkUrl ?? metadata?.uplinkUrl ?? existing?.connector?.uplink.url;
  const reviewResearchHost = request.reviewResearchHost ?? metadata?.reviewResearchHostNodeId;
  if (nodeId === undefined || !validMemberId(nodeId)) problems.push("missing or invalid --node-id: first-run member identity must be supplied");
  if (reviewResearchHost === undefined || !validMemberId(reviewResearchHost)) problems.push("missing or invalid --review-research-host: no default is inferred");
  if (uplinkInput === undefined) problems.push("missing --uplink-url");
  if (nodeId === undefined || reviewResearchHost === undefined || uplinkInput === undefined || problems.length > 0) return undefined;
  const uplinkUrl = canonicalMemberUplink(uplinkInput);
  compareMemberIdentity(request, metadata, existing, nodeId, uplinkUrl, reviewResearchHost, problems);
  return { nodeId, uplinkUrl, reviewResearchHost };
}

function compareMemberIdentity(request: MemberInstallRequest, metadata: MemberInstallRecord["member"], existing: CairnConfigInput | undefined, nodeId: string, uplinkUrl: string, reviewResearchHost: string, problems: string[]): void {
  if (existing !== undefined && existing.daemon.nodeId !== nodeId) problems.push("member-identity-immutable: daemon.nodeId cannot change");
  if (metadata !== undefined && metadata.nodeId !== nodeId) problems.push("member-identity-immutable: recorded node cannot change");
  for (const previous of [metadata?.uplinkUrl, existing?.connector?.uplink.url]) {
    if (previous !== undefined && canonicalMemberUplink(previous) !== uplinkUrl) problems.push("uplink-immutable: original host destination cannot change, including with --overwrite");
  }
  if (metadata !== undefined && metadata.reviewResearchHostNodeId !== reviewResearchHost && !request.overwrite) problems.push("review-research-host requires --overwrite");
  if (existing !== undefined && metadata === undefined && !request.overwrite) problems.push("member-config-not-owned: adoption requires --overwrite and an explicit review host");
}
function checkMemberIdentityPaths(paths: MemberPaths, saved: SavedMemberState, platform: NodeJS.Platform, problems: string[], externalSockets?: readonly string[]): void {
  if (saved.existing !== undefined && saved.existing.connector?.uplink.credentialPath !== paths.credentialPath) problems.push("member-credential-path-immutable: configured credential path differs from contained installer path");
  if (saved.record.member !== undefined && saved.record.member.credentialPath !== paths.credentialPath) problems.push("member-record-path-immutable: protected credential path differs");
  if (saved.existing !== undefined) inspectMemberConfigPaths(saved.existing, paths, platform, problems, externalSockets);
}

function parseExistingMember(text: string | undefined, problems: string[]): CairnConfigInput | undefined {
  if (text === undefined) return undefined;
  try {
    let raw: unknown = JSON.parse(text);
    if (typeof raw === "object" && raw !== null && !Array.isArray(raw) && Object.hasOwn(raw, RETIRED_AGENT_CREDENTIALS_KEY)) {
      if (retiredMemberValueSpans(text).length > 1) { problems.push("member-config-invalid: retired key appears twice"); return undefined; }
      const effective = { ...raw } as Record<string, unknown>;
      delete effective[RETIRED_AGENT_CREDENTIALS_KEY];
      raw = effective;
    }
    const checked = configSchema.safeParse(raw);
    if (!checked.success) { problems.push("member-config-invalid: malformed or schema-invalid config refuses even with --overwrite"); return undefined; }
    if (checked.data.sidecar.fleet !== undefined || checked.data.connector === undefined) { problems.push("member-role-conflict: host or nonmember configuration cannot be adopted"); return undefined; }
    return raw as CairnConfigInput;
  } catch { problems.push("member-config-invalid: config is not valid JSON"); return undefined; }
}

function mergeMemberConfig(saved: CairnConfigInput | undefined, desired: CairnConfigInput, overwrite: boolean, releaseDecisions: readonly ReleaseFieldDecision[], problems: string[]): CairnConfigInput {
  if (saved === undefined) return desired;
  // Moves go into the compared copy as well as the result, so a moved path is not a conflict.
  const existing = structuredClone(saved);
  problems.push(...applyReleaseDecisions(existing, releaseDecisions));
  const details = new Map([["connector.corpusMcpHost", unmatchedDetail(releaseDecisions, "connector.corpusMcpHost.serverPath")]]);
  const result = structuredClone(existing);
  const owned = [
    ["daemon", "session"], ["daemon", "stateFeedUrl"],
    ["connector", "supervisor"], ["connector", "corpusMcpHost"],
    ["connector", "daemon", "clientSocketUrl"],
  ] as const;
  for (const path of owned) {
    const before = fieldAt(existing, path);
    const after = fieldAt(desired, path);
    if (JSON.stringify(before) !== JSON.stringify(after) && !overwrite) problems.push(`${path.join(".")} requires --overwrite${details.get(path.join(".")) ?? ""}`);
    setField(result, path, after);
  }
  const browserOrigin = desired.connector?.uplink.browserOrigin;
  if (browserOrigin !== undefined && result.connector !== undefined) result.connector.uplink.browserOrigin = browserOrigin;
  return result;
}
function fieldAt(input: unknown, path: readonly string[]): unknown {
  let value = input;
  for (const key of path) { if (typeof value !== "object" || value === null) return undefined; value = (value as Record<string, unknown>)[key]; }
  return value;
}
function setField(input: unknown, path: readonly string[], value: unknown): void {
  let target = input as Record<string, unknown>;
  for (const key of path.slice(0, -1)) target = target[key] as Record<string, unknown>;
  const last = path.at(-1)!;
  if (value === undefined) delete target[last]; else target[last] = value;
}
function inspectMemberConfigPaths(config: CairnConfigInput, paths: MemberPaths, platform: NodeJS.Platform, problems: string[], external?: readonly string[]): void {
  for (const value of [config.daemon.stateFeedUrl, config.connector?.daemon.clientSocketUrl]) {
    try {
      const socket = value === undefined || new URL(value).protocol !== "unix:" ? undefined : socketPath(value, platform);
      if (external === undefined) {
        if (socket === undefined || !contained(paths.herdr, socket)) problems.push("member-socket-external: herdr sockets must be contained in the member config home");
      } else if (value === undefined || socket === undefined || platform !== "darwin" || !external.includes(value)) {
        problems.push("External Herdr sockets changed.");
      }
    } catch { problems.push("member-socket-invalid"); }
  }
  const stateRoot = config.connector?.paths.stateRoot;
  if (stateRoot === undefined || !contained(paths.cairnState, stateRoot)) problems.push("member-state-path-external");
}

const WINDOWS_PIPE_PREFIX = "//./pipe/";
/** A Windows named pipe carries the member's herdr directory after the pipe prefix. */
function socketPath(url: string, platform: NodeJS.Platform): string | undefined {
  const path = decodeURIComponent(new URL(url).pathname);
  if (platform !== "win32") return path;
  return path.startsWith(WINDOWS_PIPE_PREFIX) ? path.slice(WINDOWS_PIPE_PREFIX.length) : undefined;
}

async function inspectSocketAncestors(config: CairnConfigInput, paths: MemberPaths, platform: NodeJS.Platform, problems: string[]): Promise<void> {
  if (platform === "win32") return;
  for (const value of [config.daemon.stateFeedUrl, config.connector?.daemon.clientSocketUrl]) {
    if (value === undefined || !URL.canParse(value)) continue;
    const socket = decodeURIComponent(new URL(value).pathname);
    if (contained(paths.herdr, socket)) await checkMemberPathAncestors(paths.home, dirname(socket), problems);
  }
}

// With consent to restart, or during a take-over, Herdr is looked up as before.
async function keptMemberHerdr(request: MemberInstallRequest, context: ResolvedMemberContext, problems: string[]) {
  if (request.herdr !== undefined || request.restartHerdr === true || request.takeOverHerdr === true) return undefined;
  const recorded = await recordedHerdr(context, () => context.manager);
  if (recorded?.state === "broken") problems.push(recorded.reason);
  if (recorded?.state !== "kept") return recorded;
  const line = keptHerdrLine(recorded.version);
  if (line !== undefined && context.guidedSetup !== true) context.print?.(line);
  return recorded;
}

export async function preflightMemberPrograms(request: MemberInstallRequest, context: ResolvedMemberContext, problems: string[]): Promise<string | undefined> {
  const pin = inspectAgentEnvironment({ repositoryRoot: context.repositoryRoot, runningNodeVersion: context.runningNodeVersion, environment: context.environment }).node;
  if (pin.status !== "matches") problems.push("member-node-pin: installer must run under the repository pinned Node");
  const node = context.nodeProgram ?? process.execPath;
  if (!isAbsolute(node) || !(await executable(node))) problems.push("member-node-program-invalid");
  await checkMemberBuiltFiles(context.repositoryRoot, problems);
  let herdr: string | undefined;
  const resolver = context.resolveCli ?? resolveAgentCliInLoginShell;
  const recorded = await keptMemberHerdr(request, context, problems);
  herdr = recorded?.state === "kept" ? recorded.program : undefined;
  if (recorded === undefined && request.herdr !== undefined) {
    if (!isAbsolute(request.herdr) || !(await executable(request.herdr))) problems.push("member-herdr-program-invalid"); else herdr = request.herdr;
  } else if (recorded === undefined) {
    installStep(context, "checking herdr");
    const reading = await resolver("herdr");
    if (!reading.found) problems.push("member-program-unresolved: herdr; this is a presence check, not sign-in");
    else herdr = await resolvedHerdr(reading.directory, context.platform, problems);
  }
  if (!await anyAgentPresent(context, resolver)) problems.push(NO_AGENT_CLI);
  return herdr;
}

async function anyAgentPresent(context: ResolvedMemberContext, resolver: AgentCliResolver): Promise<boolean> {
  for (const command of AGENT_COMMANDS) {
    installStep(context, `checking ${command}`);
    if ((await resolver(command)).found) return true;
  }
  return false;
}
async function checkMemberBuiltFiles(repositoryRoot: string, problems: string[]): Promise<void> {
  for (const entry of MEMBER_INSTALL_BUILT_FILES) {
    try {
      const target = await realpath(join(repositoryRoot, entry));
      if (!contained(await realpath(repositoryRoot), target) || !(await stat(target)).isFile()) problems.push("member-release-file-invalid");
    } catch { problems.push("member-release-file-missing"); }
  }
}
async function resolvedHerdr(directory: string, platform: NodeJS.Platform, problems: string[]): Promise<string | undefined> {
  if (platform !== "win32") return join(directory, "herdr");
  const path = join(directory, "herdr.exe");
  if (await executable(path)) return path;
  problems.push(`member-program-unresolved: herdr.exe at ${path}`);
  return undefined;
}
async function executable(path: string): Promise<boolean> {
  try { await new Promise<void>((settle, reject) => access(path, constants.X_OK, (error) => error === null ? settle() : reject(error))); return (await stat(path)).isFile(); }
  catch { return false; }
}

/** The connector restarts through the same unit the install registers for it. */
function withSystemdSupervisor(config: CairnConfigInput, unitName: string): CairnConfigInput {
  if (config.connector === undefined) throw new InstallInputError("missing member connector template");
  return { ...config, connector: { ...config.connector, supervisor: { kind: "systemd-user", unitName } } };
}
