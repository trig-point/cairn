import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { MINIMUM_CLAUDE_VERSION } from "@cairn/contract/fleet";
import { requireSubscriptionJudgeRegistry } from "./judge-config.ts";
import { subscriptionJudgeIdentity } from "./judge-identity-node.ts";
import { captureOutput, captureProbe, childFailed, complete, isObject, nativeFile, parseUniqueObject, refused, requireNativeBinary,
  resolveNativeCommand, runSeatRound, ScoreRefusal, unavailable, type QualifiedRound, type SubscriptionWork } from "./judge-seat-launch.ts";
import { JudgeSeatFailure, requireSubscriptionTime } from "./judge-seat-supervisor.ts";
import { reviewLauncherFingerprint, verifyReviewLauncher } from "./review-launcher.ts";
import { claudeSettings, permittedClaudePlugins, qualifyingLogin, reviewCliQualification, reviewMachinePolicy,
  type ClaudeGatewayRoute } from "./seat-cli-profile.ts";
import { verifyCredentialAncestors } from "./seat-credential.ts";
import { type CliSeatCapture } from "./seat-cli-process.ts";

/** This seat launches, claims and stamps judgments as this one identity. */
export const nativeJudgeIdentity = subscriptionJudgeIdentity;
const { model, effort, role } = nativeJudgeIdentity;
const isolatedClaudeArgs = [
  "--restricted", "--safe-mode", "--tools", "", "--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}',
  "--setting-sources", "", "--disable-slash-commands", "--settings", claudeSettings,
];
const argumentsForScore = [
  "-p", "--model", model, "--effort", effort, "--permission-mode", "plan", ...isolatedClaudeArgs,
  "--no-session-persistence", "--output-format", "stream-json", "--verbose",
];

interface SubscriptionFixture {
  readonly kind: "controlled-fixture";
  readonly role: typeof role;
  readonly script: string;
  readonly fingerprint: string;
  readonly scriptFingerprint: string;
  readonly uid: number;
}

const usageLimit = "Claude usage limit reached";

function empty(value: unknown): boolean {
  return Array.isArray(value) && value.length === 0;
}

function scoredBlock(block: unknown): boolean {
  if (!isObject(block)) return false;
  return block.type === "text" ? typeof block.text === "string" : block.type === "thinking" && typeof block.thinking === "string";
}

function requireAssistant(event: Record<string, unknown>): void {
  const message = event.message;
  if (!isObject(message) || message.model !== model || !Array.isArray(message.content) || message.content.length === 0 ||
    !message.content.every(scoredBlock)) throw new ScoreRefusal("bad assistant event");
}

function resultText(event: Record<string, unknown>, assistant: boolean): string {
  const usage = event.modelUsage;
  const models = isObject(usage) ? Object.keys(usage) : [];
  if (!assistant || event.subtype !== "success" || event.is_error !== false ||
    models.length !== 1 || models[0] !== model || typeof event.result !== "string") throw new ScoreRefusal("bad result");
  return event.result;
}

function requireStart(event: Record<string, unknown>): void {
  if (event.model !== model) throw new ScoreRefusal("wrong model at start");
  for (const list of ["tools", "mcp_servers", "plugins", "skills"] as const) {
    const permitted = list === "plugins" ? permittedClaudePlugins(event[list]) : empty(event[list]);
    if (!permitted) throw new ScoreRefusal(`${list} not empty at start`);
  }
}

function eventName(event: Record<string, unknown>): string {
  const [type, subtype] = [event.type, event.subtype].map(part =>
    typeof part === "string" && /^[a-z0-9_]+$/u.test(part) ? part : "unknown");
  const name = `${type}/${subtype}`;
  return name.length > 64 ? "unknown" : name;
}

function requireWithinLimit(event: Record<string, unknown>): void {
  const limit = event.rate_limit_info;
  if (!isObject(limit)) throw new ScoreRefusal("malformed rate limit data");
  if (limit.isUsingOverage === true) throw new ScoreRefusal("overage is in use");
  if ((limit.status !== "allowed" && limit.status !== "allowed_warning") ||
    (limit.isUsingOverage !== undefined && limit.isUsingOverage !== false)) throw new ScoreRefusal("malformed rate limit data");
}

const reachedLimit = (event: Record<string, unknown>) => event.type === "rate_limit_event" &&
  (event.rate_limit_info as { status?: unknown } | null | undefined)?.status === "rejected";

// The pool refuses with a 429 that Claude Code turns into a result, not into a rate limit event.
const poolUsedUp = (event: Record<string, unknown>) => event.type === "result" && event.api_error_status === 429 &&
  !(typeof event.result === "string" && /not your usage limit/iu.test(event.result));

export function captureScore(pooled = false): CliSeatCapture {
  let initialized = false;
  let assistant = false;
  let answer: string | undefined;
  let refusal: string | undefined;
  let limited = false;

  function accept(event: Record<string, unknown>): void {
    const { type, subtype } = event;
    const unexpected = () => new ScoreRefusal(`unexpected event ${eventName(event)}`);
    if (answer !== undefined) throw unexpected();
    if (!initialized) {
      if (type !== "system" || subtype !== "init") throw unexpected();
      requireStart(event);
      initialized = true;
    } else if (type === "rate_limit_event") {
      requireWithinLimit(event);
    } else if (type === "assistant") {
      requireAssistant(event);
      assistant = true;
    } else if (type === "result") {
      answer = resultText(event, assistant);
    } else if (type !== "system" || subtype !== "thinking_tokens") throw unexpected();
  }

  return {
    record(line) {
      try {
        const event = parseUniqueObject(line);
        if (reachedLimit(event) || (pooled && poolUsedUp(event))) limited = true;
        else accept(event);
      } catch (error) {
        refusal ??= refused(error instanceof ScoreRefusal ? error.label : "a line could not be read");
      }
    },
    finish({ code, droppedRow }) {
      if (code !== 0) return { status: "unavailable", reason: limited ? usageLimit : childFailed };
      const reason = limited ? usageLimit : refusal ?? (droppedRow ? refused("a row was dropped") : undefined);
      return reason === undefined && answer !== undefined ? complete(answer)
        : { status: "no_output", reason: reason ?? refused("no result"), usage: null };
    },
  };
}

export function verifyLogin(text: string, account?: string, organization?: string): void {
  let login: Record<string, unknown>;
  try { login = parseUniqueObject(text); }
  catch { throw unavailable(); }
  if (login.loggedIn !== true || login.authMethod !== ["claude", "ai"].join(".") || login.apiProvider !== "firstParty") throw unavailable();
  const refuse = (reason: string) => new JudgeSeatFailure("transport_failed", reason);
  if (account !== undefined) {
    if (typeof login.email !== "string" || !login.email) throw refuse("Claude reported no account for the review judge");
    if (login.email.toLowerCase() !== account) throw refuse("The review judge is signed in to another account than its setting names");
  }
  // One address can hold a team plan and a personal one, so the address alone does not say where findings go.
  if (organization === undefined) return;
  if (typeof login.orgId !== "string" || !login.orgId) throw refuse("Claude reported no organization for the review judge");
  if (login.orgId.toLowerCase() !== organization) {
    throw refuse("The review judge is signed in to another organization than its setting names");
  }
}

function inspectFixture(fixture: SubscriptionFixture, command: string): void {
  if (fixture.kind !== "controlled-fixture" || fixture.role !== role || fixture.uid !== process.geteuid?.() ||
    !isAbsolute(fixture.script) || realpathSync(fixture.script) !== fixture.script ||
    !verifyReviewLauncher(command, fixture.fingerprint) || !verifyReviewLauncher(fixture.script, fixture.scriptFingerprint)) throw unavailable();
}

/** `userHome` is set on macOS, where the keychain lookup needs it; no `profile` beside it means the default login. */
type Launcher = Readonly<{ command: string; prefix: readonly string[]; check(folder: string): void; account?: string | undefined;
  organization?: string | undefined; profile?: string; userHome?: { path: string; username: string }; route?: ClaudeGatewayRoute }>;

export async function withSubscriptionFixture<Result>(work: SubscriptionWork & { fixture: SubscriptionFixture }, scores: number,
  scoreRound: QualifiedRound<Result>): Promise<Result> {
  requireSubscriptionTime(work, scores + 2);
  const fixture = { ...work.fixture };
  const command = realpathSync(process.execPath);
  reviewLauncherFingerprint(command);
  reviewLauncherFingerprint(fixture.script);
  inspectFixture(fixture, command);
  const script = lstatSync(fixture.script, { bigint: true });
  if (!script.isFile() || script.uid !== BigInt(fixture.uid) || (script.mode & 0o022n) !== 0n) throw unavailable();
  return withSubscriptionLauncher(work, scores, { command, prefix: [fixture.script], check() {
    inspectFixture(work.fixture, command);
    if (work.fixture.script !== fixture.script || work.fixture.scriptFingerprint !== fixture.scriptFingerprint ||
      work.fixture.fingerprint !== fixture.fingerprint) throw unavailable();
    const current = lstatSync(fixture.script, { bigint: true });
    if (current.ino !== script.ino || current.dev !== script.dev || current.ctimeNs !== script.ctimeNs) throw unavailable();
  } }, scoreRound);
}

export type NativeJudgeLauncher = Readonly<{ command: string; fingerprint?: string | undefined; registryPath: string; profile: string;
  account?: string | undefined; organization?: string | undefined }>;

export async function withNativeSubscriptionSeat<Result>(work: SubscriptionWork, input: NativeJudgeLauncher, scores: number,
  scoreRound: QualifiedRound<Result>): Promise<Result> {
  if (!Number.isSafeInteger(scores) || scores < 0) throw unavailable();
  requireSubscriptionTime(work, scores + 2);
  const { command: configuredCommand, fingerprint: configuredFingerprint, registryPath, profile, account, organization } = input;
  const { uid, homedir, username } = userInfo();
  if (process.platform !== "darwin" && process.platform !== "linux") throw unavailable();
  const { command, fingerprint: roundFingerprint } = qualifiedProgram(configuredCommand, registryPath, uid);
  if (configuredFingerprint !== undefined && roundFingerprint !== configuredFingerprint) {
    throw new JudgeSeatFailure("transport_failed", "Subscription judge launcher fingerprint changed");
  }
  if (!isAbsolute(profile) || realpathSync.native(profile) !== profile) throw unavailable();
  verifyCredentialAncestors(profile);
  if (account !== undefined && profile === join(homedir, ".claude")) {
    throw new JudgeSeatFailure("transport_failed", "A review judge with an account setting needs its own login folder");
  }
  // Setting CLAUDE_CONFIG_DIR changes the macOS keychain lookup even for the default path.
  const userHome = process.platform === "darwin" ? { path: homedir, username } : undefined;
  const defaultFolder = userHome !== undefined && profile === join(homedir, ".claude");
  const profileIdentity = lstatSync(profile);
  const check = () => {
    const current = lstatSync(profile);
    const settingsAllowed = reviewMachinePolicy("claude", homedir, profile) === "allowed" &&
      (defaultFolder || !["settings.json", "settings.local.json"].some(name =>
        lstatSync(join(profile, name), { throwIfNoEntry: false }) !== undefined));
    if (!current.isDirectory() || current.uid !== uid ||
      (defaultFolder ? (current.mode & 0o022) !== 0 : (current.mode & 0o777) !== 0o700) ||
      current.dev !== profileIdentity.dev || current.ino !== profileIdentity.ino ||
      !settingsAllowed || !verifyReviewLauncher(command, roundFingerprint)) throw unavailable();
  };
  check();
  return await withSubscriptionLauncher(work, scores, { command, prefix: [], check, account, organization,
    ...(userHome && { userHome }), ...(defaultFolder ? {} : { profile }) }, scoreRound);
}

function qualifiedProgram(configuredCommand: string, registryPath: string, uid: number) {
  // Resolved once, so every launch of a round runs one binary even if an update moves the link.
  const command = resolveNativeCommand(configuredCommand);
  nativeFile(command, uid);
  nativeFile(registryPath, uid);
  requireNativeBinary(command);
  requireSubscriptionJudgeRegistry(registryPath);
  return { command, fingerprint: reviewLauncherFingerprint(command) };
}

/** A judge that reaches the model through the account pool, so it names no login. */
export type PooledJudgeLauncher = Readonly<{ command: string; registryPath: string }>;

/** Runs one round on an already checked program; its config folder is the round's scratch folder, which holds no login. */
export function withPooledSeat<Result>(work: SubscriptionWork, launcher: Pick<Launcher, "command" | "prefix"> & { check(): void },
  route: ClaudeGatewayRoute, scores: number, scoreRound: QualifiedRound<Result>): Promise<Result> {
  requireSubscriptionTime(work, scores + 2);
  const { homedir } = userInfo();
  return withSubscriptionLauncher(work, scores, { command: launcher.command, prefix: launcher.prefix, route, check(folder) {
    launcher.check();
    if (reviewMachinePolicy("claude", homedir, folder) !== "allowed") throw unavailable();
  } }, scoreRound);
}

export async function withNativePooledSeat<Result>(work: SubscriptionWork, input: PooledJudgeLauncher, route: ClaudeGatewayRoute,
  scores: number, scoreRound: QualifiedRound<Result>): Promise<Result> {
  if (!Number.isSafeInteger(scores) || scores < 0) throw unavailable();
  if (process.platform !== "darwin" && process.platform !== "linux") throw unavailable();
  const { command, fingerprint } = qualifiedProgram(input.command, input.registryPath, userInfo().uid);
  return await withPooledSeat(work, { command, prefix: [], check() {
    if (!verifyReviewLauncher(command, fingerprint)) throw unavailable();
  } }, route, scores, scoreRound);
}

function requireClaudeVersion(text: string): void {
  const { version, cliVersion } = reviewCliQualification("claude", text);
  if (version === "qualified") return;
  const found = cliVersion !== undefined && text === `${cliVersion} (Claude Code)` ? cliVersion : "an unrecognized version";
  throw new JudgeSeatFailure("transport_failed", `Subscription judge needs Claude Code ${MINIMUM_CLAUDE_VERSION} or later, found ${found}`);
}

function withSubscriptionLauncher<Result>(work: SubscriptionWork, scores: number,
  launcher: Launcher, scoreRound: QualifiedRound<Result>): Promise<Result> {
  const { command, prefix, profile, userHome, account, organization, route } = launcher;
  let folder = "";
  return runSeatRound(work, scores, {
    command, prefix: [...prefix], check: () => launcher.check(folder),
    // A stored Anthropic sign-in profile can belong to another account, so every launch points away from it.
    env: cwdPath => (folder = cwdPath, { HOME: userHome?.path ?? cwdPath, TMPDIR: cwdPath, PATH: "/usr/bin:/bin", XDG_CONFIG_HOME: cwdPath,
      ANTHROPIC_CONFIG_DIR: cwdPath, ...(userHome && { USER: userHome.username, LOGNAME: userHome.username }),
      ...(userHome && profile === undefined ? {} : { CLAUDE_CONFIG_DIR: profile ?? cwdPath }),
      DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_CLAUDE_MDS: "1", CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1", ...route?.env }),
    async qualify(launch) {
      const observe = (probe: "version" | "auth", start = work.now()) => (exitCode: number | null) =>
        work.onProbe?.({ probe, exitCode, elapsedMs: work.now() - start });
      work.onPhase?.("version probe");
      requireClaudeVersion(await launch(["--version"], captureProbe(observe("version"))));
      work.onPhase?.("auth probe");
      const authArgs = ["auth", "status", "--json"];
      const login = await launch(userHome || route ? [...isolatedClaudeArgs, ...authArgs] : authArgs,
        captureOutput(1024 * 1024, observe("auth")));
      // The pool's placeholder token reports another method than a login; neither passes for the other.
      if (!route) verifyLogin(login, account, organization);
      else if (qualifyingLogin("claude", login, true) !== "signed-in") throw unavailable();
      return prompt => launch(argumentsForScore, captureScore(route !== undefined), prompt);
    },
  }, scoreRound);
}
