import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, sep } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { systemRetryClock } from "@cairn/contract/connect-retry";
import { type ReviewPool, type SeatOutcome, type SeatUsage } from "@cairn/contract/review-panel";
import { MAX_PANEL_RUN_SEATS, pullRequestAgentRecord, type CompaniesNow, type NoPanelRecord, type PullRequestAgentRecord } from "@cairn/contract/review-history-tools";
import { countReview } from "@cairn/review-store";
import {
  recordReviewCredentials, reviewLauncherFingerprint, checkoutGit, checkoutGitEnvironment, classifyCompletedReview, credentialEndpoint, launchReviewSeat, launchSignedInReviewSeat, servedModelIdentity,
  snapshotGitEnvironment, trustedSeatPath, launchNeonReviewSeat, neonReviewEffort, enabledReviewSeats, reviewPanelProfile, museFloorNotice, readMuseContributorMode, resolveQualifiedMuse, resolveReviewExecutable, removeEndedSeatScratch, reviewSeatScratchRoot,
  readGatewayModels, findPatchRefusal, resolvePatchExclusion, resolveWindowsReviewGit, ReviewAdmission, ReviewRequestTaken, reviewSlotWaitMs,
  type ReviewRequestResult, type ReviewSeatResult, type ReviewSeatTools, type PatchExclusion, type ReviewSnapshotCache, type SeatProcessGate, type SeatProviderRoute, type SignedInReviewResult,
  reviewRanPastEnd,
} from "@cairn/critic-harness";
import { readClientKey } from "@cairn/connector";
import { AtomicOpenError } from "@cairn/host-service";
import { githubOwnerRepositoryKey } from "../backup/git.ts";
import { emitCommandRun } from "../command-telemetry.ts";
import { bindInstallProgress, installProgressClock, installWait } from "../install-progress.ts";
import { companiesLine, readCompaniesNow, sendPanelRun, storeApproachCheck, type CompaniesRead, type HistoryAsk, type PanelSend } from "../review-request.ts";
import { askRiskQuestion, readRiskAnswer, type RiskAsk } from "./risk-question.ts";
import { unknownWorkerLine, whoWorks, WHO_WORKS_LIMIT_MILLISECONDS, type WhoWorksAsk } from "./who-works.ts";
import { countCompleteReviews, hasPanelMajority, noReviewerVerdict, recordedReviewCount, buildPanelEnvelope, writeSeatSidecar, type PanelEnvelope, type PanelSeatResult } from "./panel-envelope.ts";
import { activateReviewAdmission } from "./activate.ts";
import { defaultSeatTools } from "./default-seat-tools.ts";
import { readSharedRules } from "./shared-rules.ts";
import { reviewersSetUp, openSeatLogins, readReviewConfig, readSeatLogin, reviewPanelSlots, seatNotSetUp, companyIsAlone, usesClaude, usesCodex, usesGemini, usesLogin, type ReviewConfig, type SeatLogin, type SeatLoginGateway, type SeatLoginOptions, type SeatLoginRoute } from "@cairn/connector/review-seat-login";
import { APPROACH_USAGE, parseApproachOptions, prepareApproach, readApproachBrief, runReservedApproach, readApproachRun,
  type ApproachOptions } from "./approach.ts";
import { sampleCalibrationHost } from "./calibration-host.ts";
import { roundExitWords, roundStop, roundStopReason, seatExit, seatReceipt, sharedStep } from "./round-stop.ts";
import { parseReviewCallerOptions, parseReviewPanelOptions, quickPanelSeats, requiredPromptFile, REVIEW_PANEL_USAGE, selectReviewPanel, type ReviewCallerOptions } from "./options.ts";
import { decidePanel, fullPanel, noPanelEnvelope, type PanelDecision } from "./panel-choice.ts";
import { repositoryOf } from "./repository-of.ts";
import { STANDARD_REVIEW_BRIEF } from "./standard-brief.ts";
import { DELIVERY_LIMIT_MILLISECONDS, deliverPanelRuns, draftPanelRun, nameRecordCommand, panelStopCode, savePanelRun, singleMergeBase, storeSavedRun } from "./stored-run.ts";
import { defaultReviewSettingsUsed, readReviewRosterSettings } from "./settings.ts";
import { recordFindings } from "./record-findings.ts";
import { preparationGateFor, seatGateFor } from "./windows-gate.ts";
import { ensureReviewRunDirectory, finishReviewRunManifest, resolveReviewRunsRoot, writeReviewRunManifest,
  type ReviewRunManifest, type ReviewRunTerminalStatus } from "./run-state.ts";

type PanelOptions = Exclude<ReturnType<typeof parseReviewPanelOptions>, "help">;
/** What a round needs before it is admitted, and the round itself. */
interface PreparedStart {
  key: string;
  fingerprint: () => string | Promise<string>;
  verifyReplay?: ((result: ReviewRequestResult) => unknown) | undefined;
  store?: ((result: ReviewRequestResult) => Promise<string | undefined>) | undefined;
  /** For a result that counts only once it is stored: stores it and returns what to print. */
  storeFirst?: ((result: ReviewRequestResult) => Promise<ReviewRequestResult>) | undefined;
  availabilityRefusal?: string | undefined;
  patchRefusal?: ((signal: AbortSignal) => ReturnType<typeof patchRefusal>) | undefined;
  beforeAccept?: (() => Promise<void>) | undefined;
  selection?: string;
  /** Asks the host who works on the pull request; unset where a round has none. */
  whoWorks?: ((signal: AbortSignal) => ReturnType<typeof askWhoWorks>) | undefined;
  run: (admission: ReviewAdmission, abort: AbortController, budget: AbortSignal, unverifiedDrain: () => void, deadline: number,
    pullRequestAgent?: PullRequestAgentRecord) => Promise<PanelRun>;
}
interface RepairRound { mode: "repair"; requestId: string; timeoutMs: number; start: PreparedStart }
type StartOptions = (PanelOptions & { mode?: undefined }) | (ApproachOptions & { briefHash: string }) | RepairRound;
type Seat = PanelOptions["seats"][number];
type LaunchedSeat = PanelSeatResult & { readonly seat: Seat };
type Billing = PanelEnvelope["billing"];
type PanelLaunchResult = SignedInReviewResult & Pick<PanelSeatResult, "idleStalls"> & { readonly discarded?: SeatOutcome };
type Checkout = { readonly repo: string; readonly headSha: string; readonly treeClean: boolean };
type SeatContext = { readonly repo: string; readonly head: string; readonly baseRef: string; readonly prompt: string;
  readonly timeoutMs: number; readonly signal: AbortSignal; readonly processGate: SeatProcessGate;
  readonly preparationGate?: SeatProcessGate; readonly qualificationGate?: SeatProcessGate; readonly gitGate?: SeatProcessGate; readonly tools?: ReviewSeatTools;
  readonly gitCommand?: string; readonly unverifiedDrain?: (words: string) => void; readonly exclusion?: PatchExclusion;
  readonly snapshotCache?: ReviewSnapshotCache;
  readonly withCommitMessages?: boolean };
type ApiRoutes = Readonly<Record<SeatProviderRoute["kind"], SeatProviderRoute | undefined>>;
const maxPromptBytes = 256 * 1024;
const maxStoredOutput = 1024 * 1024;

function readPrompt(file: string): string {
  const stat = statSync(file);
  if (!stat.isFile() || stat.size > maxPromptBytes) throw new Error("Expected a review prompt file of at most 256 KiB");
  const prompt = readFileSync(file, "utf8");
  if (!prompt.trim() || Buffer.byteLength(prompt) > maxPromptBytes) throw new Error("Review prompt is empty or too large");
  return prompt;
}

function readRoute(kind: SeatProviderRoute["kind"], baseUrl: string | undefined, credentialHeaderFile: string | undefined): SeatProviderRoute | undefined {
  const supported = process.platform === "win32" || process.platform === "darwin" || process.platform === "linux";
  if (!supported || !baseUrl || !credentialHeaderFile) return undefined;
  try {
    credentialEndpoint(kind, baseUrl);
    return { kind, baseUrl, credentialHeaderFile };
  } catch {
    return undefined;
  }
}

export function reviewGit(repo: string, supervised?: Parameters<typeof checkoutGit>[5]):
  ((...args: string[]) => Promise<string>) & { command?: string; configured: (...args: string[]) => Promise<string> } {
  const run = (env: NodeJS.ProcessEnv, command: string, deadline: number) => (...args: string[]) =>
    checkoutGit(repo, deadline, ["-c", "core.fsmonitor=false", ...args], env, command, supervised);
  if (process.platform === "win32") {
    const command = resolveWindowsReviewGit(repo);
    if (!command) throw new Error("Trusted Windows Git is unavailable");
    const normal = { ...checkoutGitEnvironment(), PATH: dirname(command) };
    const deadline = Date.now() + 10_000;
    return Object.assign(run(snapshotGitEnvironment(normal), command, deadline), { command, configured: run(normal, command, deadline) });
  }
  const paths = trustedSeatPath(repo, process.env.PATH);
  const command = "git";
  if (!paths.length) throw new Error("Git is unavailable");
  const normal = { ...checkoutGitEnvironment(), PATH: paths.join(delimiter) };
  const deadline = Date.now() + 10_000;
  return Object.assign(run(snapshotGitEnvironment(normal), command, deadline), { configured: run(normal, command, deadline) });
}

// The stripped environment hides the settings that chose the line endings at checkout, so only these two are carried over.
async function lineEndingOptions(git: ReturnType<typeof reviewGit>): Promise<string[]> {
  const options: string[] = [];
  for (const key of ["core.autocrlf", "core.eol"]) {
    const value = await git.configured("config", "--default", "", "--get", key);
    if (value) options.push("-c", `${key}=${value}`);
  }
  return options;
}

async function checkoutSnapshot(repo: string, git: ReturnType<typeof reviewGit>): Promise<Checkout> {
  if (realpathSync.native(await git("rev-parse", "--show-toplevel")) !== repo) throw new Error("Expected the review checkout root");
  const headSha = await git("rev-parse", "--verify", "HEAD^{commit}");
  const status = await git(...await lineEndingOptions(git), "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none");
  return { repo, headSha, treeClean: status === "" };
}

async function resolveBase(git: ReturnType<typeof reviewGit>, baseRef: string): Promise<string> {
  await git("check-ref-format", baseRef);
  return git("rev-parse", "--verify", "--end-of-options", `${baseRef}^{commit}`);
}

function requestedBilling(): Billing["requested"] | undefined {
  const configured = process.env.CRITIC_BILLING;
  const override = configured ? configured.trim() : undefined;
  if (override !== undefined && override !== "work" && override !== "personal") {
    throw new Error("CRITIC_BILLING must be work or personal");
  }
  return override;
}

async function billingFor(options: PanelOptions, git: ReturnType<typeof reviewGit> | undefined, routes: ApiRoutes,
  override: Billing["requested"] | undefined, museBound: boolean, originRead: (url: string) => void): Promise<Billing> {
  let remote = "";
  try { remote = await git?.("remote", "get-url", "origin") ?? ""; } catch { /* A checkout can have no origin. */ }
  originRead(remote);
  const parsedRemote = URL.parse(remote);
  const workOrg = process.env.CAIRN_WORK_GITHUB_ORG?.trim().toLowerCase();
  const workRemote = workOrg
    ? (parsedRemote && !remote.startsWith(`${BACKUP_GITHUB_SSH_HOST}:`)
      ? ["https:", "http:", "ssh:"].includes(parsedRemote.protocol) && parsedRemote.hostname === BACKUP_GITHUB_SSH_HOST &&
        parsedRemote.pathname.toLowerCase().startsWith(`/${workOrg}/`)
      : !/[?#]/u.test(remote) && githubOwnerRepositoryKey(remote)?.startsWith(`${workOrg}/`) === true)
    : false;
  const workRoot = process.env.CAIRN_WORK_REPO_ROOT?.trim();
  const workPath = workRoot ? relative(workRoot, options.repo) : "";
  const underWorkRoot = Boolean(workRoot) && workPath !== ".." && !workPath.startsWith(`..${sep}`) && !isAbsolute(workPath);
  const detected = workRemote || underWorkRoot ? "work" : "personal";
  const chargedPools = git === undefined ? [] : [...new Set(options.seats.filter(seat => (seat.kind !== "muse" || museBound) &&
    (seat.kind !== "gateway" && seat.kind !== "direct" || routes[seat.kind])).flatMap(seat => seat.pool ?? []))];
  const warnings = override === "personal" && chargedPools.includes("gateway-budget")
    ? ["Gateway-only seats still draw the work budget."] : [];
  for (const warning of warnings) process.stderr.write(`${warning}\n`);
  return {
    detected, requested: override ?? "work", overridden: override !== undefined, useGateway: override !== "personal", chargedPools,
    ...(routes.gateway && chargedPools.includes("gateway-budget") ? { gatewayBaseUrl: routes.gateway.baseUrl } : {}), warnings,
  };
}

function mapApiResult(result: ReviewSeatResult, pool: ReviewPool | null): PanelLaunchResult {
  const idleStalls = result.idleStalls && { idleStalls: result.idleStalls };
  const raw = result.usage;
  const usage: SeatUsage | null = raw && {
    inputTokens: raw.inputTokens, outputTokens: raw.outputTokens, cachedInputTokens: raw.cachedInputTokens,
    reasoningTokens: raw.reasoningTokens, apiCalls: raw.apiCalls, pool,
    costUsd: null, rateCardId: null, costUnavailable: pool === "dollars" ? "Rate card unavailable" : null,
  };
  const providerFinishReason = result.providerFinishReason;
  const discarded = result.discardedReview === undefined ? {}
    : { discarded: classifyCompletedReview(result.discardedReview, usage, servedModelIdentity(raw?.servedModel)) };
  if (result.status === "reviewed") {
    const outcome = classifyCompletedReview(result.review, usage, servedModelIdentity(raw?.servedModel));
    return { ...idleStalls, timedOut: false, outcome: { ...outcome, providerFinishReason },
      ...(result.unverifiedDrain ? { unverifiedDrain: true } : {}) };
  }
  const { status, reason } = result;
  const outcome: SeatOutcome = status === "unavailable" || status === "harness_error"
    ? { status, reason, providerFinishReason } : { status, reason, usage, providerFinishReason };
  return { ...idleStalls, ...discarded, timedOut: result.timedOut ?? false, outcome, ...(result.unverifiedDrain ? { unverifiedDrain: true } : {}) };
}

export async function launchSeat(seat: Seat, context: SeatContext, options: PanelOptions, routes: ApiRoutes, profile: ReturnType<typeof reviewPanelProfile>, evidenceDirectory?: string,
  operatorRules?: string, login: SeatLoginRoute = {}): Promise<PanelLaunchResult> {
  if (login.refusal !== undefined) {
    return { timedOut: false, outcome: { status: "unavailable", reason: login.refusal } };
  }
  // The operator's shared rules are left off the personal account on purpose.
  if (seat.kind === "neon") return launchNeonReviewSeat({ ...context, model: seat.model, ...(seat.effort && { effort: seat.effort }), ...(login.geminiRoute && { geminiRoute: login.geminiRoute }) });
  if (seat.kind !== "direct" && seat.kind !== "gateway" && seat.kind !== "gemini") {
    const expectedLauncher = profile[seat.kind];
    return launchSignedInReviewSeat({ ...context, kind: seat.kind, model: seat.model, effort: seat.effort, expectedLauncher,
      ...(login.claudeRoute && { claudeRoute: login.claudeRoute }),
      ...(login.codexRoute && { codexRoute: login.codexRoute }),
      ...(operatorRules !== undefined && { operatorRules }),
      ...(seat.kind === "muse" && { museContributorMode: profile.museContributorMode }),
      ...(seat.kind === "muse" || evidenceDirectory === undefined || expectedLauncher === null ? {} : {
        observeCredentials: (reading, launcher, at, store) => {
          if (reviewLauncherFingerprint(launcher) !== expectedLauncher.digest) return;
          recordReviewCredentials(evidenceDirectory, seat, { reading, launcher, at, digest: expectedLauncher.digest,
            ...(store === undefined ? {} : { store }) });
        },
      }),
      ...(options.codexCommand ? { codexCommand: options.codexCommand } : {}) });
  }
  if (seat.unavailableReason !== undefined) return { timedOut: false, outcome: { status: "unavailable", reason: seat.unavailableReason } };
  const route = seat.kind === "gemini" ? login.route : routes[seat.kind];
  if (!route) {
    return { timedOut: false, outcome: { status: "unavailable", reason: "Seat credential handoff is unavailable" } };
  }
  return mapApiResult(await launchReviewSeat({
    ...context, targetBranch: options.targetBranch, input: { focus: context.prompt },
    provider: seat.provider, model: seat.model, route,
    providerUrls: route.kind === "gateway" ? { gateway: new URL(route.baseUrl) } : { google: new URL(route.baseUrl) },
    maxCompletionTokens: seat.tokens, reasoningEffort: seat.effort, requireServedModel: true, stream: true,
    ...(seat.temperature === undefined ? {} : { temperature: seat.temperature }),
  }), seat.pool);
}

function askedSeatEffort(seat: Seat): string {
  return seat.effort ?? neonReviewEffort;
}

function prepareRun(options: PanelOptions, runId: string, artifactRoot?: string): {
  manifest: Extract<ReviewRunManifest, { mode?: undefined }>; runDir: string; sidecarDir: string;
} {
  const runRoot = artifactRoot ?? resolveReviewRunsRoot();
  const sidecarRoot = artifactRoot ?? options.sidecarDir ?? runRoot;
  ensureReviewRunDirectory(runRoot);
  if (sidecarRoot !== runRoot) ensureReviewRunDirectory(sidecarRoot);
  const runDir = join(runRoot, runId);
  const sidecarDir = join(sidecarRoot, runId);
  mkdirSync(runDir, { mode: 0o700 });
  try {
    if (sidecarDir !== runDir) mkdirSync(sidecarDir, { mode: 0o700 });
  } catch (error) {
    rmSync(runDir, { recursive: true, force: true });
    throw error;
  }
  const manifest: Extract<ReviewRunManifest, { mode?: undefined }> = {
    runId, repo: options.repo, ...(options.promptFile !== undefined && { promptFile: basename(options.promptFile) }), targetBranch: options.targetBranch,
    baseRemote: options.baseRemote, startedAt: new Date().toISOString(), pid: process.pid,
    selectedSeatIds: options.seats.map(seat => seat.id), expectedSeats: options.seats.length,
    ...(options.panelChoice && { panelChoice: options.panelChoice }),
    ...(sidecarDir !== runDir ? { sidecarDir } : {}),
  };
  writeReviewRunManifest(runDir, manifest);
  return { manifest, runDir, sidecarDir };
}

export type ReviewExecution = { openAdmission?: () => Promise<ReviewAdmission>; admissionDirectory?: string; calibration?: string; signal?: AbortSignal;
  readSettings?: Parameters<typeof readReviewRosterSettings>[1];
  artifactRoot?: string; commits?: Commits; profile?: string;
  startWindowsPreparation?: NonNullable<SeatProcessGate["windowsPreparation"]>["start"];
  /** Sends a saved pull request run; the installed route unless given. */
  sendPanelRun?: PanelSend;
  /** Asks the host which companies review now; the installed route unless given. */
  readCompanies?: CompaniesRead;
  /** Asks the host whether it has a run, and sends the decisions about one. */
  isRunStored?: (runId: string, signal: AbortSignal) => Promise<boolean>;
  askHistory?: HistoryAsk;
  /** Called before the saved run is sent, for a caller that prints its own result. */
  beforeDelivery?: (exitCode: number) => void;
  /** Stores an approach check and returns why it could not. */
  storeApproach?: typeof storeApproachCheck; askRisk?: RiskAsk; askWhoWorks?: WhoWorksAsk;
  /** Gets the line that says why no seat started. */
  onRefusal?: (line: string) => void;
  /** Ends the wait for the risk level of `--panel auto`. */
  riskLimit?: AbortSignal;
  /** Test seam: controls clock and retry budget for gateway start probes. */
  gatewayRetry?: SeatLoginOptions };
type PanelRun = { result: ReviewRequestResult; finalize?: (terminal: ReviewRunTerminalStatus) => void; stored?: StoredRunEnd | undefined };

function failure(error: unknown): ReviewRequestResult {
  return { exitCode: 2, stdout: "", stderr: `cairn review-panel: ${error instanceof Error ? error.message : "Review panel failed"}` };
}

function panelResult(envelope: ReturnType<typeof buildPanelEnvelope>, otherwiseSucceeded: boolean): ReviewRequestResult {
  const noVerdict = countCompleteReviews(envelope.seats) === 0;
  return {
    exitCode: otherwiseSucceeded && !noVerdict ? 0 : 2,
    stdout: JSON.stringify(envelope),
    stderr: [stoppedLine(envelope.stopReason), noVerdict ? noReviewerVerdict : ""].filter(Boolean).join("\n"),
  };
}

function stoppedLine(reason: string | undefined): string {
  return reason === undefined ? "" : `Review round stopped: ${reason}`;
}

type Commits = { readonly head: string | null; readonly base: string | null };

function providerRoutes(): ApiRoutes {
  return {
    gateway: readRoute("gateway", process.env.CAIRN_REVIEW_GATEWAY_BASE_URL, process.env.CAIRN_REVIEW_GATEWAY_HEADER_FILE),
    direct: readRoute("direct", process.env.CAIRN_REVIEW_GOOGLE_BASE_URL, process.env.CAIRN_REVIEW_GOOGLE_HEADER_FILE),
  };
}

export function panelProfile(options: PanelOptions, billing: Billing["requested"] | undefined, routes: ApiRoutes, login: SeatLogin) {
  let repo: string | undefined;
  try { repo = realpathSync.native(options.repo); } catch { repo = undefined; }
  const paths = repo === undefined ? [] : trustedSeatPath(repo, process.env.PATH);
  const museRepo = options.seats.some(seat => seat.kind === "muse") ? repo : undefined;
  const seats = options.seats;
  const profile = reviewPanelProfile({
    seatIds: seats.map(seat => seat.id), billing,
    ...(login.kind === "pool" && options.seats.some(usesClaude) && { claudeLogin: "pool" as const }),
    ...(login.kind === "pool" && options.seats.some(usesCodex) && { codexLogin: "pool" as const }),
    gatewayUrl: routes.gateway?.baseUrl, directUrl: routes.direct?.baseUrl,
    codex: repo !== undefined && options.seats.some(seat => seat.kind === "codex")
      ? resolveReviewExecutable(repo, paths, "codex", options.codexCommand) : undefined,
    claude: repo !== undefined && options.seats.some(seat => seat.kind === "sonnet" || seat.kind === "conventions")
      ? resolveReviewExecutable(repo, paths, "claude") : undefined,
    ...(museRepo !== undefined && { muse: resolveQualifiedMuse(museRepo, paths), museContributorMode: readMuseContributorMode(museRepo) }),
  }, options.roster.map(row => row.seat));
  const agy = repo !== undefined && seats.some(seat => seat.kind === "neon")
    ? resolveReviewExecutable(repo, paths, "agy") : undefined;
  return { ...profile, repoReadable: repo !== undefined, agy };
}

function eligibleRows(options: PanelOptions) {
  return options.roster.filter(({ seat, selection }) => selection === "default" || selection === "alone"
    || (selection === "explicit" && options.seats.includes(seat)));
}

/** The round's reviewers: the chosen ones, and the second models of a company that is alone here. */
export function joinAloneSeats(options: PanelOptions, config: ReviewConfig): PanelOptions {
  const candidates = [...options.seats, ...options.aloneSeats ?? []];
  if (!candidates.some(seat => seat.whenAlone)) return options;
  // Read over the whole roster, so that what this round did not choose still counts as set up.
  const eligible = eligibleRows(options);
  const login = readSeatLogin(eligible.map(row => row.seat), config);
  const alone = new Set(eligible.filter(row => row.seat.whenAlone && companyIsAlone(row, eligible, login, options.codexCommand)).map(row => row.seat));
  const seats = candidates.filter(seat => !seat.whenAlone || alone.has(seat) || options.seats.includes(seat)).map(seat => {
    if (!alone.has(seat)) return seat;
    const voting: typeof seat & { voteWeight?: 0 } = { ...seat };
    delete voting.voteWeight;
    return voting;
  });
  return { ...options, seats };
}

export function calibrationPanelIdentity(args: string[]) {
  const parsed = parseReviewPanelOptions(args);
  if (parsed === "help") throw new Error("Expected calibration panel options");
  requiredPromptFile(parsed);
  if (parsed.leftOutPaths) throw new Error("Calibration does not take --leave-out");
  if (parsed.panel) throw new Error("Calibration does not take --panel");
  const billing = requestedBilling() ?? "work";
  const config = readReviewConfig();
  const options = joinAloneSeats(parsed, config);
  const login = readSeatLogin(options.seats, config);
  const routes = providerRoutes();
  const profile = panelProfile(options, billing, routes, login);
  return { identity: profile.key, complete: profile.complete, billing, seats: options.seats.map(seat => ({ id: seat.id,
    route: recordedSeatRoute(seat, routes, login).kind })) };
}

export async function runCalibrationPanel(args: string[], identity: string, execution: ReviewExecution & {
  artifactRoot: string; calibration: string; commits: Commits;
}, output: (text: string) => void): Promise<number> {
  if (process.platform === "win32") throw new Error("Review calibration requires macOS or Linux");
  const options = parseReviewPanelOptions(args);
  if (options === "help") throw new Error("Expected calibration panel options");
  return runPanel(options, readPrompt(requiredPromptFile(options)), output, { ...execution, profile: identity });
}

async function pinnedCommits(options: PanelOptions): Promise<Commits> {
  let repo: string;
  let git: ReturnType<typeof reviewGit>;
  try { repo = realpathSync.native(options.repo); git = reviewGit(repo); }
  catch { return { head: null, base: null }; }
  const baseRef = `refs/remotes/${options.baseRemote}/${options.targetBranch}`;
  if (options.expectedHead !== undefined) {
    const snapshot = await checkoutSnapshot(repo, git);
    if (!snapshot.treeClean) throw new Error("Expected a clean review checkout");
    return { head: snapshot.headSha, base: await resolveBase(git, baseRef) };
  }
  const resolve = async (read: () => Promise<string>) => { try { return await read(); } catch { return null; } };
  return { head: await resolve(() => git("rev-parse", "--verify", "HEAD^{commit}")),
    base: await resolve(() => resolveBase(git, baseRef)) };
}

/** Read before the request is admitted, so a refused path starts no seat and uses no round. */
async function patchExclusion(options: PanelOptions, { head, base }: Commits): Promise<PatchExclusion | undefined> {
  if (!options.leftOutPaths) return undefined;
  if (!head || !base) throw new Error("--leave-out needs a readable checkout and base");
  const git = reviewGit(realpathSync.native(options.repo));
  return resolvePatchExclusion(git, base, head, options.leftOutPaths);
}

const prFingerprint = (options: Pick<ReviewCallerOptions, "pr" | "prRepo">) =>
  options.pr === undefined ? [] : ["pr", options.pr, options.prRepo ?? null];

const legacyCliEffort = new Map<string, string>([["codex", "xhigh"], ["sonnet", "high"], ["conventions", "high"], ["muse", "high"]]);
const effortFingerprint = (seats: readonly Seat[]) => {
  const changed = seats.flatMap(seat =>
    seat.transport === "cli" && "effort" in seat && seat.effort !== legacyCliEffort.get(seat.kind) ? [[seat.id, seat.effort]] : []);
  return changed.length > 0 ? ["seat-effort", ...changed] : [];
};

export function requestFingerprint(options: PanelOptions, prompt: string, billing: Billing["requested"] | undefined,
  routes: ApiRoutes, commits: Commits, login: SeatLogin): string {
  return createHash("sha256").update(JSON.stringify(["review-panel-request-v1", "drydock", options.repo, options.targetBranch,
    options.baseRemote, options.seats.map(seat => [seat.id, seat.model]), options.timeoutMs, options.legacyToolCapability,
    options.finalDisposition ?? null, options.sidecarDir ?? null, options.codexCommand ?? null, billing ?? null,
    routes.gateway?.baseUrl ?? null, routes.direct?.baseUrl ?? null, process.env.CODEX_HOME ?? null, commits.head, commits.base,
    createHash("sha256").update(prompt).digest("hex"),
    ...(options.expectedHead === undefined ? [] : [options.expectedHead]),
    ...(login.kind === "own" ? [] : [login.kind]),
    // "pool" alone also names earlier runs whose Codex seat used the machine's own login.
    ...(login.kind === "pool" && options.seats.some(usesCodex) ? ["codex-pool"] : []),
    ...(options.leftOutPaths ? ["leave-out", ...options.leftOutPaths] : []),
    ...(options.excludedSecondSeats ? ["excluded-second", ...options.excludedSecondSeats] : []),
    ...prFingerprint(options),
    ...effortFingerprint(options.seats)])).digest("hex");
}

const callerFingerprintPrefix = "review-caller-v2:";
function callerFingerprint(options: ReviewCallerOptions, prompt: string, head: string | null): string {
  const { repo, targetBranch, baseRemote, expectedHead, timeoutMs, finalDisposition, sidecarDir, codexCommand,
    leftOutPaths, includeIds, excludeIds, panel, promptFile, legacyToolCapability } = options;
  const input = [repo, targetBranch, baseRemote, expectedHead, head, timeoutMs, finalDisposition, sidecarDir, codexCommand,
    leftOutPaths, includeIds, excludeIds, panel, promptFile !== undefined, prompt, legacyToolCapability, ...prFingerprint(options)];
  return callerFingerprintPrefix + createHash("sha256").update(JSON.stringify(input)).digest("hex");
}

async function callerHead({ repo, expectedHead }: ReviewCallerOptions, allowMissing: boolean): Promise<string | null> {
  if (expectedHead !== undefined) return expectedHead;
  try { return (await reviewGit(realpathSync.native(repo))("rev-parse", "--verify", "HEAD^{commit}")).trim(); }
  catch (cause) { if (!allowMissing) throw new Error("Review checkout HEAD could not be read: " + errorWords(cause), { cause }); return null; }
}

const requestSelection = (options: PanelOptions, seats: readonly Seat[], at: string) =>
  JSON.stringify({ seats, modelSettings: options.settings?.modelSettings ?? defaultReviewSettingsUsed(at),
    fastSeatIds: options.settings?.fastSeatIds });

function legacyAutomaticFingerprint(options: PanelOptions, prompt: string): string {
  const { repo, targetBranch, baseRemote, expectedHead, timeoutMs, finalDisposition, sidecarDir, codexCommand, leftOutPaths } = options;
  return createHash("sha256").update(JSON.stringify(["review-panel-auto-v1", repo, targetBranch, baseRemote, expectedHead, timeoutMs,
    options.legacyToolCapability, finalDisposition, sidecarDir, codexCommand, leftOutPaths, prompt,
    ...(options.promptFile === undefined ? ["standard-brief"] : []), ...prFingerprint(options)])).digest("hex");
}

async function requestedCommits(options: PanelOptions): Promise<Commits> {
  const commits = await pinnedCommits(options);
  if (options.expectedHead !== undefined && commits.head !== options.expectedHead) throw new Error("Checkout HEAD differs from --expected-head");
  return commits;
}

const errorWords = (error: unknown) => error instanceof Error ? error.message : String(error);

function availableQuickSeats(ids: readonly string[], options: PanelOptions, billing: Billing["requested"] | undefined, routes: ApiRoutes, config: ReviewConfig) {
  const roster = options.settings?.fastRoster ?? options.roster;
  const seats = quickPanelSeats(ids, roster, { gatewayHandoff: headerFileState(routes.gateway).present });
  if (typeof seats === "string") return seats;
  const { unavailable } = panelReadiness({ ...options, seats, roster }, billing, routes, config);
  for (const [id, reason] of unavailable) if (reason !== undefined) return `quick reviewer ${id}: ${reason}`;
  return seats;
}

class ReviewCheckoutChanged extends Error {}

async function stillClean(options: PanelOptions, head: string): Promise<boolean> {
  const repo = realpathSync.native(options.repo);
  const checkout = await checkoutSnapshot(repo, reviewGit(repo));
  if (checkout.treeClean && checkout.headSha === head) return true;
  if (options.expectedHead !== undefined) throw new ReviewCheckoutChanged("Checkout changed while choosing the review panel");
  return false;
}

type RiskChoice = Readonly<{ billing: Billing["requested"] | undefined; routes: ApiRoutes; config: ReviewConfig; execution: ReviewExecution; signal: AbortSignal; began: number }>;
type NoPanel = Extract<PanelDecision, { panel: "none" }>;
type PickedPanel = (Exclude<PanelDecision, NoPanel> & { recordRisk?: true }) | (NoPanel & { change: NoPanelRecord });
type AutomaticRun = Readonly<{ fingerprint: string; commits: Commits; recordRisk: boolean; message: string; worker: PullRequestAgentRecord | undefined }>;

async function pickPanel(options: PanelOptions, commits: Commits, { billing, routes, config, execution, signal }: RiskChoice): Promise<PickedPanel> {
  if (options.leftOutPaths) return fullPanel("the request leaves files out");
  if (options.baseRemote !== "origin") return fullPanel(`base remote ${options.baseRemote} is not origin`);
  if (options.finalDisposition) return { ...fullPanel("the request carries a disposition"), recordRisk: true };
  const { head, base } = commits;
  if (!head || !base) return fullPanel("the checkout or its base could not be read");
  try {
    const repo = realpathSync.native(options.repo);
    const git = reviewGit(repo);
    const checkout = await checkoutSnapshot(repo, git);
    if (!checkout.treeClean || checkout.headSha !== head) return { ...fullPanel("the checkout is not a clean copy of the commit"), recordRisk: true };
    const repository = await repositoryOf(git, options.baseRemote);
    const mergeBase = await singleMergeBase(git, base, head);
    const scope = options.pr === undefined ? undefined : { pr: options.pr, mergeBase };
    const answer = await readRiskAnswer({ repo: repository, commit: head, base: options.targetBranch, baseCommit: base, ...scope }, signal, execution.askRisk, execution.riskLimit);
    if (scope !== undefined && answer.state !== "calculating" && answer.pr !== scope.pr) return fullPanel("the risk level was read for another pull request");
    const fast = options.settings?.fastRoster === undefined ? undefined : options.settings.fastSeatIds;
    const picked = decidePanel(fast === undefined ? answer : { ...answer, quickSeats: [...fast] }, mergeBase, ids => availableQuickSeats(ids, options, billing, routes, config));
    if (picked.panel === "full") return picked;
    if (picked.panel === "quick") return await stillClean(options, head) ? picked : fullPanel("the checkout changed while asking for risk", picked.said);
    const { scoreVersion, rulesVersion } = picked.said;
    return { ...picked, change: { runId: options.requestId, repository, commit: head, targetBranch: options.targetBranch, mergeBase, scoreVersion, rulesVersion, ...scope } };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ReviewCheckoutChanged) throw error;
    return { ...fullPanel(errorWords(error)), recordRisk: true };
  }
}

async function recordNoPanel(options: PanelOptions, picked: NoPanel & { change: NoPanelRecord },
  admission: ReviewAdmission, fingerprint: string, { execution, signal, began }: RiskChoice, worker: PullRequestAgentRecord | undefined) {
  const { change, said } = picked;
  const replay = await acceptRequest(admission, change.runId, null, fingerprint, signal, options.timeoutMs, undefined, requestSelection(options, [], new Date().toISOString()), began);
  if (replay) {
    announceReplay(change.runId);
    return replay;
  }
  let result: ReviewRequestResult | undefined;
  try {
    if (!await stillClean(options, change.commit)) return fullPanel("the checkout changed while choosing the panel", said);
    const stored = await (execution.sendPanelRun ?? sendPanelRun)({ name: "review_no_panel_record", arguments: change,
      operationId: `no-panel-${createHash("sha256").update(change.runId).digest("hex")}` }, AbortSignal.any([signal, AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS)]));
    signal.throwIfAborted();
    if (stored.kind !== "stored") return fullPanel(`"no panel" was not stored: ${stored.why}`, said);
    const envelope = { ...noPanelEnvelope(change, said), ...(worker && { pullRequestAgent: worker }) };
    result = { exitCode: 0, stdout: JSON.stringify(envelope), stderr: "" };
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ReviewCheckoutChanged) throw error;
    return fullPanel(errorWords(error), said);
  } finally {
    await admission.finish(change.runId, true, result);
  }
  process.stderr.write(`Review panel: no panel needed, ${picked.why}\n`);
  reportWorker(worker);
  return result;
}

/** Claims a free ID or replays the owner. A null profile claims it without a panel. */
async function acceptRequest(admission: ReviewAdmission, id: string, profile: string | null, fingerprint: string,
  signal: AbortSignal, timeoutMs: number, beforeAccept?: () => Promise<void>, selection?: string,
  began = admission.wall()): Promise<ReviewRequestResult | undefined> {
  const progress = { shown: performance.now() };
  for (;;) {
    const state = admission.admit(id, profile, fingerprint, selection);
    if (state.kind !== "queued") {
      const replay = await waitForRequest(admission, id, fingerprint, signal, timeoutMs, began, progress, state);
      if (replay) return replay;
      continue;
    }
    if (profile === null) return undefined;
    // A caller that takes over keeps the limit it started with, as do its credentials.
    try { await admission.grant(id, signal, sampleCalibrationHost, reviewSlotWaitMs - (admission.wall() - began), timeoutMs, beforeAccept); return undefined; }
    catch (error) { if (!(error instanceof ReviewRequestTaken)) throw error; }
  }
}

async function waitForRequest(admission: ReviewAdmission, id: string, fingerprint: string, signal: AbortSignal, timeoutMs: number,
  began = admission.wall(), progress = { shown: performance.now() }, state = admission.lookup(id, fingerprint)): Promise<ReviewRequestResult | undefined> {
  while (state?.kind === "wait") {
    const elapsed = admission.wall() - began;
    // The first caller may wait for a slot and then run.
    if (elapsed >= reviewSlotWaitMs + timeoutMs + 60_000) throw new Error(`Timed out waiting for review run ${id}; retry with the same request ID`);
    if (performance.now() - progress.shown >= 2_000) {
      process.stderr.write(`Waiting for review run ${id}, ${Math.floor(elapsed / 1_000)}s elapsed\n`);
      progress.shown = performance.now();
    }
    await delay(250, undefined, { signal }).catch((error: unknown) => { signal.throwIfAborted(); throw error; });
    state = admission.lookup(id, fingerprint);
  }
  return state?.kind === "finished" ? state.result : undefined;
}

function announceReplay(id: string): void {
  process.stderr.write(`Returned recorded run ${id}; a new run needs a new --request-id\n`);
}

function emit(result: ReviewRequestResult, output: (text: string) => void): number {
  if (result.stderr) process.stderr.write(`${result.stderr}\n`);
  if (result.stdout) output(result.stdout);
  return result.exitCode;
}

/** Prints a finished run first and stores it after, so a store that cannot be reached never hides a verdict. */
async function emitAndStore(result: ReviewRequestResult, output: (text: string) => void,
  store: ((result: ReviewRequestResult) => Promise<string | undefined>) | undefined): Promise<number> {
  const exitCode = emit(result, output);
  const problem = await store?.(result).catch((error: unknown) => error instanceof Error ? error.message : String(error));
  if (problem === undefined) return exitCode;
  process.stderr.write(`cairn review-panel: Check not stored: ${problem}\nRepeat the same request to store it; no seat runs again.\n`);
  return exitCode || 1;
}

type ReviewerSetup = Readonly<{ setUp: ReturnType<typeof reviewersSetUp>; setUpAt: string }>;

async function prepareStart(options: StartOptions, prompt: string, billing: Billing["requested"] | undefined,
  routes: ApiRoutes, execution: ReviewExecution, config: ReviewConfig, setUpAt: string, auto?: AutomaticRun, callerPrint?: string): Promise<PreparedStart> {
  if (options.mode === "repair") return options.start;
  if (options.mode === "approach") {
    const root = execution.artifactRoot ?? resolveReviewRunsRoot();
    const approach = await prepareApproach(options, routes, options.briefHash, root, readSeatLogin(options.seats, config));
    return {
      key: approach.key, fingerprint: () => approach.fingerprint,
      verifyReplay: (result: ReviewRequestResult) => readApproachRun(result, root, options),
      store: async (result: ReviewRequestResult) => {
        const operation = execution.artifactRoot === undefined ? readApproachRun(result, root, options) : undefined;
        return operation && await (execution.storeApproach ?? storeApproachCheck)(operation);
      },
      patchRefusal: undefined,
      whoWorks: undefined,
      run: async (admission: ReviewAdmission, abort: AbortController, budget: AbortSignal, unverifiedDrain: () => void,
        deadline: number): Promise<PanelRun> => ({
        result: await runReservedApproach(options, prompt, root, approach, admission, AbortSignal.any([budget, abort.signal]), words => {
          unverifiedDrain();
          abort.abort(roundStop(words ? `Seat exit unverified: ${words}` : "Seat exit unverified"));
        }, (seat, error) => abort.abort(roundStop("Launch refused", { seat, error, refused: true })), deadline),
      }),
    };
  }
  const round = joinAloneSeats(options, config);
  const { login, profile, unavailable, refusal } = panelReadiness(round, billing, routes, config);
  let commits = execution.commits;
  // The patch check and the run must measure with the same tools and rules.
  const enabled = execution.calibration === undefined;
  const setupRoster = enabledReviewSeats(options.settings?.roster ?? options.roster);
  if (options.panelChoice?.panel === "quick") {
    setupRoster.push(...options.seats.filter(seat => !setupRoster.some(full => full.id === seat.id)));
  }
  const reviewerSetup = { setUp: reviewersSetUp(setupRoster, config, options.codexCommand), setUpAt };
  // Decided once, so a seat never set up here neither refuses the patch for the round nor raises its bar.
  const notSetUp = new Map(round.seats.map(seat => [seat.id, seatNotSetUp(seat, login, round.codexCommand)]));
  let setup: Promise<SeatSetup> | undefined;
  const seatSetup = (repo: string | undefined) => setup ??= readSeatSetup(repo, enabled);
  let exclusion: PatchExclusion | undefined;
  let quickCheckout: Checkout | undefined;
  const snapshotCache: ReviewSnapshotCache = new Map();
  return {
    key: profile.key,
    fingerprint: async () => {
      commits = auto?.commits ?? await requestedCommits(options);
      exclusion = await patchExclusion(options, commits);
      return auto?.fingerprint ?? (callerPrint === undefined
        ? requestFingerprint(options, prompt, billing, routes, commits, readSeatLogin(options.seats, config))
        : callerFingerprint(options, prompt, options.expectedHead ?? commits.head));
    },
    verifyReplay: undefined,
    store: undefined,
    selection: requestSelection(options, round.seats, setUpAt),
    availabilityRefusal: refusal,
    patchRefusal: (signal: AbortSignal) => patchRefusal(round.seats.filter(seat => unavailable.get(seat.id) === undefined), options.repo, briefContext(options, prompt), commits, profile, seatSetup, signal, exclusion, snapshotCache),
    beforeAccept: options.panelChoice?.panel === "quick" ? async () => {
      const repo = realpathSync.native(options.repo);
      const checkout = await checkoutSnapshot(repo, reviewGit(repo));
      if (!checkout.treeClean || checkout.headSha !== commits?.head) throw new ReviewCheckoutChanged("Checkout changed while waiting for the quick panel");
      quickCheckout = checkout;
    } : undefined,
    whoWorks: (signal: AbortSignal) => askWhoWorks(options, commits, execution.askWhoWorks, signal),
    run: (admission: ReviewAdmission, abort: AbortController, budget: AbortSignal, unverifiedDrain: () => void,
      _deadline: number, pullRequestAgent: PullRequestAgentRecord | undefined) =>
      runReservedPanel(round, prompt, admission, options.requestId, abort, routes, billing, profile,
        { seatSetup, login, notSetUp, unavailable, snapshotCache, reviewerSetup, exclusion, pullRequestAgent, askRisk: execution.askRisk, isolated: execution.artifactRoot, budget, unverifiedDrain, commits, calibration: execution.calibration !== undefined,
          quickCheckout, startWindowsPreparation: execution.startWindowsPreparation, recordRisk: !options.panel || auto?.recordRisk === true,
          gatewayRetry: execution.gatewayRetry,
          evidenceDirectory: execution.calibration === undefined ? admission.credentialEvidenceDirectory() : undefined }),
  };
}

async function askWhoWorks(options: PanelOptions, commits: Commits | undefined, ask: WhoWorksAsk | undefined, signal: AbortSignal) {
  if (!commits?.head || !commits.base) return undefined;
  let seconds = 0;
  const progress = setInterval(() => process.stderr.write(
    `Review panel: asking who works on the pull request, ${seconds += 2}s elapsed\n`), 2_000).unref();
  try {
    const answer = await whoWorks({ git: reviewGit(realpathSync.native(options.repo)), baseRemote: options.baseRemote, targetBranch: options.targetBranch, head: commits.head },
      AbortSignal.any([signal, AbortSignal.timeout(WHO_WORKS_LIMIT_MILLISECONDS)]), ask);
    signal.throwIfAborted();
    return answer;
  } finally { clearInterval(progress); }
}

async function readSeatSetup(repo: string | undefined, enabled: boolean) {
  const seatTools = process.platform === "win32" ? { tools: undefined, warnings: ["Optional review tools are unavailable on Windows"] }
    : await defaultSeatTools(repo, enabled);
  return { seatTools, rules: readSharedRules(enabled) };
}

type SeatSetup = Awaited<ReturnType<typeof readSeatSetup>>;

/** Commit messages go with the standard brief only: a caller's own brief decides what its reviewers read. */
const briefContext = ({ promptFile }: PanelOptions, prompt: string) => ({ prompt, ...(promptFile === undefined && { withCommitMessages: true }) });

async function patchRefusal(selected: readonly Seat[], checkout: string, brief: ReturnType<typeof briefContext>, commits: Commits | undefined, profile: ReturnType<typeof reviewPanelProfile>,
  seatSetup: (repo: string) => Promise<SeatSetup>, signal: AbortSignal, exclusion: PatchExclusion | undefined, snapshotCache: ReviewSnapshotCache) {
  // A seat without its CLI ends alone, so it must not refuse the others. Muse measures its own committed view and ends alone, and Neon has its own size limit and ends alone.
  const seats = selected.flatMap(seat => seat.kind === "gateway" || seat.kind === "direct" || seat.kind === "gemini" || seat.kind === "muse" || seat.kind === "neon" ||
    profile[seat.kind] === null ? [] : [{ id: seat.id, kind: seat.kind }]);
  const { head, base } = commits ?? {};
  if (!seats.length || !head || !base) return undefined;
  try {
    const repo = realpathSync.native(checkout);
    const { seatTools: { tools }, rules: { text } } = await seatSetup(repo);
    return await findPatchRefusal({ repo, head, baseRef: base, ...brief, seats, signal, snapshotCache,
      ...(tools && { tools }), ...(text !== undefined && { operatorRules: text }), ...(exclusion && { exclusion }) });
  } catch (error) {
    // Each seat still measures for itself, so a failed check only loses the early refusal.
    process.stderr.write(`Review panel: patch size not checked (${error instanceof Error ? error.message : "unknown error"})\n`);
    return undefined;
  }
}

/** Why nobody gets a round, or undefined. The first answer kept for a request ID is the one that stays. */
async function refusalForNobody(admission: ReviewAdmission, id: string, fingerprint: string,
  start: Awaited<ReturnType<typeof prepareStart>>, signal: AbortSignal): Promise<string | undefined> {
  if (admission.note(id, fingerprint) !== undefined) return undefined;
  const answer = await start.whoWorks?.(signal);
  // A stopped caller learned nothing, so the next one asks again.
  signal.throwIfAborted();
  if (answer === undefined) return undefined;
  if (answer.kind === "nobody") {
    // Another caller of this request ID may have kept an answer meanwhile.
    return admission.note(id, fingerprint) === undefined ? answer.message : undefined;
  }
  admission.keepNote(id, fingerprint, JSON.stringify(answer.record));
  return undefined;
}

async function startRefusal(admission: ReviewAdmission, id: string, fingerprint: string,
  start: PreparedStart, signal: AbortSignal, automatic: boolean): Promise<string | undefined> {
  if (!automatic && admission.lookup(id, fingerprint)) return undefined;
  if (start.availabilityRefusal !== undefined) return start.availabilityRefusal;
  const tooLarge = await start.patchRefusal?.(signal);
  if (tooLarge) return `${tooLarge.id}: ${tooLarge.reason}`;
  if (!automatic) return refusalForNobody(admission, id, fingerprint, start, signal);
  return undefined;
}

function refuseStart(reason: string, execution: ReviewExecution): number {
  const line = `Review panel: no seat started. ${reason}`;
  process.stderr.write(`${line}\n`);
  execution.onRefusal?.(line);
  return 2;
}

function keptWorker(admission: ReviewAdmission, id: string, fingerprint: string | undefined): PullRequestAgentRecord | undefined {
  const note = fingerprint === undefined ? undefined : admission.note(id, fingerprint);
  return note === undefined ? undefined : pullRequestAgentRecord.parse(JSON.parse(note));
}

function reportWorker(record: PullRequestAgentRecord | undefined): void {
  const line = record && unknownWorkerLine(record);
  if (line !== undefined) process.stderr.write(`${line}\n`);
}

function workerAtStart(admission: ReviewAdmission, id: string, fingerprint: string, auto: AutomaticRun | undefined) {
  if (auto) process.stderr.write(auto.message);
  const worker = auto ? auto.worker : keptWorker(admission, id, fingerprint || undefined);
  reportWorker(worker);
  return worker;
}

async function finishPanelRun(run: PanelRun, pinned: boolean, publish: (result: ReviewRequestResult, unwritten: boolean) => Promise<void>) {
  let result = run.result;
  let unwritten = false;
  if (Buffer.byteLength(result.stdout) > maxStoredOutput) {
    result = { exitCode: 2, stdout: "", stderr: "Review result exceeds 1 MiB" };
    unwritten = true;
  }
  const finalize = () => run.finalize?.(result.exitCode === 0 ? "completed" : "failed");
  if (pinned) {
    try { finalize(); }
    catch (error) {
      result = failure(new Error("Review run manifest could not be finalized", { cause: error }));
      unwritten = true;
    }
  }
  try { await publish(result, unwritten); }
  catch (error) {
    result = failure(error instanceof Error && error.message === reviewRanPastEnd ? error
      : new Error("Review result could not be recorded", { cause: error }));
    if (run.stored) saveStoredRun(run.stored, result, unwritten);
  }
  if (!pinned) {
    try { finalize(); }
    catch { process.stderr.write("Review run manifest could not be finalized\n"); }
  }
  return result;
}

async function planAutomatic(options: PanelOptions, admission: ReviewAdmission, fingerprint: string, choice: RiskChoice, prompt: string) {
  const commits = await requestedCommits(options);
  const representative = await askWhoWorks(options, commits, choice.execution.askWhoWorks, choice.signal);
  if (representative?.kind === "nobody") return { refusal: representative.message };
  const worker = representative?.record;
  let picked = await pickPanel(options, commits, choice);
  choice.signal.throwIfAborted();
  if (picked.panel === "none") {
    const skipFingerprint = fingerprint.startsWith(callerFingerprintPrefix)
      ? callerFingerprint(options, prompt, options.expectedHead ?? commits.head) : fingerprint;
    const saved = await recordNoPanel(options, picked, admission, skipFingerprint, choice, worker);
    if ("exitCode" in saved) return { result: saved };
    picked = saved;
  }
  const round: PanelOptions = { ...options, ...(picked.said && { panelChoice: { panel: picked.panel, ...picked.said } }),
    ...(picked.panel === "quick" && { seats: picked.seats, aloneSeats: [], roster: options.settings?.fastRoster ?? options.roster }) };
  const roundCommits = picked.panel === "full" && options.expectedHead === undefined ? await requestedCommits(options) : commits;
  const auto: AutomaticRun = { fingerprint: fingerprint.startsWith(callerFingerprintPrefix)
    ? callerFingerprint(options, prompt, options.expectedHead ?? roundCommits.head) : fingerprint, commits: roundCommits, worker, recordRisk: picked.recordRisk === true,
    message: `Review panel: ${picked.panel} panel, ${picked.why}\n` };
  return { round, auto };
}

async function replayPanel(admission: ReviewAdmission, options: Pick<StartOptions, "requestId" | "timeoutMs">, fingerprint: string | undefined, signal: AbortSignal, began: number) {
  if (fingerprint === undefined) return undefined;
  const recorded = await waitForRequest(admission, options.requestId, fingerprint, signal, options.timeoutMs, began);
  if (recorded) announceReplay(options.requestId);
  return recorded;
}

type PanelRequestDecision = { result: ReviewRequestResult } | { refusal: string };
type PreparedPanelRequest = PanelRequestDecision | { start: PreparedStart; fingerprint: string; auto?: AutomaticRun };

async function panelFingerprints(options: StartOptions, prompt: string, admission: ReviewAdmission, calibration?: string) {
  if (calibration !== undefined || options.mode !== undefined) return {};
  const prior = admission.fingerprintOf(options.requestId);
  const legacy = prior !== undefined && !prior.startsWith(callerFingerprintPrefix);
  const callerPrint = legacy ? undefined : callerFingerprint(options, prompt, await callerHead(options, prior === undefined || prior === callerFingerprint(options, prompt, null)));
  return { callerPrint, autoFingerprint: options.panel === "auto" ? callerPrint ?? legacyAutomaticFingerprint(options, prompt) : undefined };
}

async function preparePanelRequest(options: StartOptions, prompt: string, admission: ReviewAdmission, execution: ReviewExecution,
  signal: AbortSignal, began: number): Promise<PreparedPanelRequest> {
  const { callerPrint, autoFingerprint } = await panelFingerprints(options, prompt, admission, execution.calibration);
  const recorded = await replayPanel(admission, options, callerPrint ?? autoFingerprint, signal, began);
  if (recorded) return { result: recorded };
  const billing = options.mode === undefined ? requestedBilling() : undefined;
  const setUpAt = new Date(Date.now()).toISOString();
  const config = readReviewConfig();
  admission.panelSlots = reviewPanelSlots(config);
  const routes = providerRoutes();
  const plan = options.mode === undefined && autoFingerprint !== undefined
    ? await planAutomatic(options, admission, autoFingerprint, { billing, routes, config, execution, signal, began }, prompt) : undefined;
  if (plan?.result) return { result: plan.result };
  if (plan?.refusal) return replayOrRefuse(admission, options, autoFingerprint, signal, began, plan.refusal);
  const start = await prepareStart(plan?.round ?? options, prompt, billing, routes, execution, config, setUpAt, plan?.auto, callerPrint);
  if (execution.profile && execution.profile !== start.key) throw new Error("Calibration roster or routing changed");
  if (execution.calibration !== undefined) return { start, fingerprint: "" };
  const fingerprint = await start.fingerprint();
  const refusal = await startRefusal(admission, options.requestId, fingerprint, start, signal, plan?.auto !== undefined);
  if (refusal) return replayOrRefuse(admission, options, callerPrint === undefined ? autoFingerprint : fingerprint, signal, began, refusal);
  return { start, fingerprint, ...(plan?.auto && { auto: plan.auto }) };
}

async function replayOrRefuse(admission: ReviewAdmission, options: StartOptions, autoFingerprint: string | undefined, signal: AbortSignal,
  began: number, refusal: string): Promise<PanelRequestDecision> {
  const winner = await replayPanel(admission, options, autoFingerprint, signal, began);
  return winner ? { result: winner } : { refusal };
}

function watchPanelStop(abort: AbortController, callerSignal?: AbortSignal): () => void {
  // A process signal passes its name; a caller's abort passes an event.
  const stop = (name?: unknown) => abort.abort(roundStop(typeof name === "string" ? `Review panel received ${name}` : "Review panel was cancelled"));
  if (callerSignal?.aborted) stop();
  callerSignal?.addEventListener("abort", stop, { once: true });
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(signal, stop);
  return () => {
    callerSignal?.removeEventListener("abort", stop);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.removeListener(signal, stop);
  };
}

export async function runPanel(options: StartOptions, prompt: string, output: (text: string) => void,
  execution: ReviewExecution, waitingSince?: number): Promise<number> {
  const runId = options.requestId;
  const abort = new AbortController();
  const unwatch = watchPanelStop(abort, execution.signal);
  let admission: ReviewAdmission | undefined;
  let held = false;
  let drained = true;
  try {
    // Before admission, so a refused start still removes an ended panel's login copy.
    removeEndedSeatScratch(reviewSeatScratchRoot());
    admission = await (execution.openAdmission?.() ?? ReviewAdmission.open(execution.admissionDirectory));
    // Wall time, so a takeover keeps the wait limit it had before replay.
    const began = waitingSince ?? admission.wall();
    const prepared = await preparePanelRequest(options, prompt, admission, execution, abort.signal, began);
    if ("result" in prepared) return emit(prepared.result, output);
    if ("refusal" in prepared) return refuseStart(prepared.refusal, execution);
    const { start, fingerprint, auto } = prepared;
    const settle = async (result: ReviewRequestResult) => await emitAndStore(await start.storeFirst?.(result) ?? result, output, start.store);
    if (execution.calibration !== undefined) await admission.reserve(runId, start.key, abort.signal, execution.calibration);
    else {
      const recorded = await acceptRequest(admission, runId, start.key, fingerprint, abort.signal, options.timeoutMs, start.beforeAccept, start.selection, began);
      if (recorded) {
        start.verifyReplay?.(recorded);
        announceReplay(runId);
        return await settle(recorded);
      }
    }
    held = true;
    const worker = workerAtStart(admission, runId, fingerprint, auto);
    const budget = AbortSignal.timeout(options.timeoutMs);
    const deadline = Date.now() + options.timeoutMs;
    const run: PanelRun = await start.run(admission, abort, budget, () => { drained = false; }, deadline, worker)
      .catch((error: unknown) => ({ result: failure(error) }));
    held = false;
    const activeAdmission = admission;
    const result = await finishPanelRun(run, options.mode === undefined && options.expectedHead !== undefined, (result, unwritten) => {
      if (run.stored) saveStoredRun(run.stored, result, unwritten);
      return activeAdmission.finish(runId, drained, execution.calibration === undefined ? result : undefined);
    });
    return await settle(result);
  } finally {
    try { if (held) await admission?.finish(runId, drained); }
    finally {
      unwatch();
      admission?.close();
    }
  }
}

function recordedSeatRoute(seat: Seat, routes: ApiRoutes, login: SeatLogin): NonNullable<PanelSeatResult["route"]> {
  if (usesGemini(seat) || (login.kind === "pool" && usesLogin(seat))) return { kind: "pool" };
  return seat.kind === "gateway" || seat.kind === "direct"
    ? { kind: seat.kind, baseUrl: routes[seat.kind]?.baseUrl }
    : { kind: "host" };
}

export function panelPreparationGate(admission: Pick<ReviewAdmission, "launch">, runId: string, signal: AbortSignal,
  abort: AbortController, windowsPreparation: SeatProcessGate["windowsPreparation"], seat?: string): SeatProcessGate {
  const gate: SeatProcessGate = start => {
    let admitted = false;
    return admission.launch(runId, signal, record => {
      admitted = true;
      return start(record);
    }, "preparation", seat).catch(error => {
      if (seat !== undefined) abort.abort(admitted ? roundStop("Seat preparation failed", { seat, error })
        : roundStop("Preparation refused", { seat, error, refused: true }));
      throw error;
    });
  };
  return preparationGateFor(gate, windowsPreparation);
}

function seatGates(seat: Seat, supervised: boolean, listens: boolean, own: SeatProcessGate, shared: () => SeatProcessGate) {
  if (supervised) return { preparationGate: own };
  if (!listens) return seat.kind === "muse" ? { qualificationGate: own } : {};
  // No seat ID, so a failed preparation stops only its seat. An API seat keeps its tools, which a preparation gate refuses.
  return seat.kind === "gateway" || seat.kind === "direct" || seat.kind === "gemini" ? { gitGate: shared() } : { preparationGate: shared() };
}

export function panelSeatGate(admission: Pick<ReviewAdmission, "launch">, runId: string, signal: AbortSignal,
  abort: AbortController, seat: string, started: () => void): SeatProcessGate {
  const refuse = (error: unknown) => abort.abort(roundStop("Launch refused", { seat, error, refused: true }));
  const gate: SeatProcessGate = action => {
    // The gate also rejects when the seat's own request fails, which ends or retries only that seat.
    let admitted = false;
    return admission.launch(runId, signal, record => {
      admitted = true;
      return action((pid: number | undefined) => {
        try { record(pid); }
        catch (error) { refuse(error); throw error; }
        if (pid !== undefined) started();
      });
    }, "seat", seat).catch(error => {
      if (!admitted) refuse(error);
      throw error;
    });
  };
  return seatGateFor(gate);
}

async function listedGatewayModels(reviewable: boolean, seats: readonly Seat[], route: SeatProviderRoute | undefined,
  signal: AbortSignal, gate: SeatProcessGate, stop: (words: string) => void): Promise<ReadonlySet<string> | undefined> {
  if (!reviewable || !route || !seats.some(seat => seat.kind === "gateway")) return undefined;
  let drained = true;
  const listed = await readGatewayModels(route, signal, gate, words => { drained = false; stop(words); });
  // No gateway seat starts after a list process whose end is unknown.
  if (!drained) throw new Error("Gateway model list exit unverified");
  if (!(listed instanceof Error)) return listed;
  process.stderr.write("Yo adapter model list could not be read; gateway seats start unchecked\n");
  return undefined;
}

async function draftStoredRun(options: PanelOptions, context: { repo: string; head: string; baseRef: string; prompt: string },
  cleanBefore: boolean, filesNotInPatch: readonly string[], results: readonly LaunchedSeat[], reviewerSetup: ReviewerSetup, pullRequestAgent: PullRequestAgentRecord | undefined) {
  const seatsNotSetUp = new Set(results.filter(result => result.notSetUp).map(result => result.seat.id));
  const setUp = seatsNotSetUp.size > 0
    ? reviewerSetup.setUp.map(entry => entry.state !== "unknown" && seatsNotSetUp.has(entry.seatId)
      ? { ...entry, state: "not-set-up" as const } : entry)
    : reviewerSetup.setUp;
  try {
    return await draftPanelRun(reviewGit(context.repo), {
      runId: options.requestId, baseRemote: options.baseRemote, targetBranch: options.targetBranch, head: context.head,
      base: context.baseRef, cleanBefore, filesNotInPatch, brief: context.prompt, setUp, setUpAt: reviewerSetup.setUpAt, pullRequestAgent, settings: options.settings,
      ...(options.pr !== undefined && { pullRequest: { number: options.pr, repository: options.prRepo } }),
      ...(options.panelChoice && { panelChoice: options.panelChoice }),
      // The result's own weight: a reviewer that is not set up here lost its vote there.
      seats: results.map(result => ({ askedModel: result.seat.model, askedEffort: askedSeatEffort(result.seat),
        votes: result.seat.voteWeight !== 0, cannotRunHere: result.notSetUp === true, result })),
    });
  } catch (error) {
    process.stderr.write(`cairn review-panel: Run ${options.requestId} is not stored: ${error instanceof Error ? error.message : String(error)}\n`);
    return undefined;
  }
}

type CheckoutLook = Readonly<{ state: "unchanged" | "changed" }> | Readonly<{ state: "unread"; why: string }>;

// Seats review the pinned base commit, so a fetch that moves the base ref changes nothing: only HEAD and cleanliness matter here.
async function lookAtCheckout({ repo, head }: { repo: string; head: string }): Promise<CheckoutLook> {
  try {
    const after = await checkoutSnapshot(repo, reviewGit(repo));
    return { state: after.treeClean && after.headSha === head ? "unchanged" : "changed" };
  } catch (error) { return { state: "unread", why: error instanceof Error ? error.message : String(error) }; }
}

/** What the store gets once the command knows how it ends. */
interface StoredRunEnd {
  readonly draft: NonNullable<Awaited<ReturnType<typeof draftStoredRun>>>;
  readonly cleanAfter: boolean;
  readonly checkout: "changed" | "unread" | undefined;
  /** Read when the run's end is known, so a stop after the draft still counts. */
  readonly budget: AbortSignal;
  readonly signal: AbortSignal;
  readonly unwritten: boolean;
  readonly stopReason: string | undefined;
}

function saveStoredRun(end: StoredRunEnd, result: ReviewRequestResult, unwritten: boolean): void {
  const stopCode = panelStopCode({ ...end, outOfTime: end.budget.aborted, stopped: end.signal.aborted, endedWell: result.exitCode === 0 && end.stopReason === undefined,
    unwritten: end.unwritten || unwritten });
  savePanelRun(end.draft, { cleanAfter: end.cleanAfter, stopCode });
}

/** The last look at the checkout. `problem` ends a pinned run whose checkout moved, and `stored` is what is kept either way. */
async function endOfPinnedRun(options: PanelOptions, execution: { calibration: boolean; isolated: string | undefined; budget: AbortSignal; exclusion: PatchExclusion | undefined; reviewerSetup: ReviewerSetup; pullRequestAgent: PullRequestAgentRecord | undefined },
  context: { repo: string; head: string; baseRef: string; prompt: string } | null, run: { results: readonly LaunchedSeat[];
    cleanBefore: boolean; sidecarDir: string; unwritten: boolean; signal: AbortSignal; stopReason: () => string | undefined }) {
  const { calibration, isolated, budget, exclusion } = execution;
  // Drafted from the results in memory, before the last look at the checkout can end the run.
  const draft = calibration || isolated !== undefined || !context ? undefined
    : await draftStoredRun(options, context, run.cleanBefore, exclusion?.files ?? [], run.results, execution.reviewerSetup, execution.pullRequestAgent);
  const pinned = options.expectedHead !== undefined;
  const look = context && (draft || pinned) ? await lookAtCheckout(context) : undefined;
  const checkout = pinned && look && look.state !== "unchanged" ? look.state : undefined;
  const stored: StoredRunEnd | undefined = draft && { draft, cleanAfter: look?.state === "unchanged", checkout, budget, signal: run.signal,
    unwritten: run.unwritten, stopReason: run.stopReason() };
  if (look?.state === "unread" && !pinned) process.stderr.write(`cairn review-panel: checkout not read after the run: ${look.why}\n`);
  if (!checkout) return { stored, problem: undefined };
  const words = look?.state === "unread" ? `Review checkout could not be read after the run: ${look.why}` : "Review checkout changed during the run";
  return { stored, problem: `${words}; finished reviews are in ${run.sidecarDir}` };
}

function watchCalibration(calibration: boolean, admission: ReviewAdmission, runId: string, abort: AbortController) {
  return !calibration ? undefined : setInterval(() => {
    try { admission.assertCalibrationRunning(runId); }
    catch (error) { abort.abort(roundStop("Calibration check failed", { error })); }
  }, 250).unref();
}

function preparationFailure(checkoutRead: boolean, baseRead: boolean, checkoutError: unknown): string {
  const checkoutReason = !checkoutRead ? "Review checkout could not be read"
    : !baseRead ? "Review base could not be read" : "Review checkout or base could not be verified";
  return checkoutError instanceof AtomicOpenError
    ? `${checkoutReason}: Windows guarding program did not start the Git worker` : checkoutReason;
}

function signedOutNotSetUp(seat: Seat, login: SeatLogin, outcome: SeatOutcome): boolean {
  return seat.kind === "muse" && outcome.status === "signed_out" && seatNotSetUp({ kind: seat.kind, signedOut: true }, login) !== undefined;
}

type StartGateDecision = Readonly<{ go: true }> | Readonly<{ go: false; reason: string }>;
type ReviewMinimumTarget = "full" | "quick" | "subset";
const gatewayLabel = (seat: Seat): SeatLoginGateway | undefined =>
  usesClaude(seat) ? "Claude" : usesCodex(seat) ? "Codex" : usesGemini(seat) ? "Gemini" : undefined;

function meetsReviewMinimum(candidates: readonly Seat[], options: PanelOptions,
  notSetUp: ReadonlyMap<string, string | undefined>, reviewerSetup: ReviewerSetup, target: ReviewMinimumTarget): boolean {
  const votes = (seat: Seat) => seat.voteWeight !== 0 && notSetUp.get(seat.id) === undefined;
  const votingSetUpCount = options.seats.filter(votes).length;
  const majorityMet = votingSetUpCount > 0 ? hasPanelMajority(candidates.filter(votes).length, votingSetUpCount) : candidates.length > 0;
  if (!majorityMet || target === "subset") return majorityMet;
  const syntheticKey = { machine: "local", runId: "start-check" } as const;
  const count = countReview({
    runs: [{ ...syntheticKey, commit: "0", targetBranch: "main", mergeBase: "0", receivedAt: reviewerSetup.setUpAt,
      changedFiles: [], filesNotInPatch: [], cleanBefore: true, cleanAfter: true,
      seats: candidates.map(seat => ({ seatId: seat.id, askedModel: seat.model, votes: votes(seat), status: "reviewed", verdict: "SHIP" })) }],
    others: [], rounds: [{ runs: [syntheticKey], declinedHolds: [], findings: [] }],
    setUp: [{ machine: "local", at: reviewerSetup.setUpAt, receivedAt: reviewerSetup.setUpAt, enabledOnly: true, reviewers: reviewerSetup.setUp }],
    required: [], at: reviewerSetup.setUpAt,
  });
  return target === "full" ? count.result === "passed" && count.size === "full" : count.result === "passed";
}

function startReviewLogins(options: PanelOptions, ready: readonly Seat[], notSetUp: ReadonlyMap<string, string | undefined>,
  unavailable: ReadonlyMap<string, string | undefined>, reviewerSetup: ReviewerSetup, login: SeatLogin, signal: AbortSignal, retry: SeatLoginOptions | undefined) {
  const gateAbort = new AbortController(), waitProgressAbort = new AbortController();
  const clock = retry?.clock ?? systemRetryClock, waitStarted = clock.now();
  const waitingGateways = new Set<SeatLoginGateway>();
  const lastWaitCause = new Map<SeatLoginGateway, string>();
  let lastReportedAt = Number.NEGATIVE_INFINITY;
  const reportWait = (elapsedMs: number): void => {
    if (waitingGateways.size === 0 || elapsedMs < 2_000 || elapsedMs - lastReportedAt < 5_000) return;
    lastReportedAt = elapsedMs;
    process.stderr.write(`Review panel: waiting for ${[...waitingGateways].join(", ")} gateway, ${Math.floor(elapsedMs / 1_000)}s elapsed\n`);
  };
  const logins = openSeatLogins(login, ready, AbortSignal.any([signal, gateAbort.signal]), {
    ...retry, onWait: (event) => { lastWaitCause.set(event.gateway, event.cause); retry?.onWait?.(event); reportWait(event.elapsedMs); },
  });
  const stopWaiting = (): void => { waitProgressAbort.abort(); };
  signal.addEventListener("abort", stopWaiting, { once: true });
  const release = async (): Promise<void> => {
    signal.removeEventListener("abort", stopWaiting); waitProgressAbort.abort(); gateAbort.abort();
    await logins.release();
  };
  if (!logins.listens || ready.length === 0) return { logins, forSeat: (seat: Seat) => logins.for(seat), release };
  const target: ReviewMinimumTarget = options.panelChoice?.panel === "quick" ? "quick"
    : options.panelChoice?.panel === "full" || options.includeIds.length === 0 ? "full"
    : meetsReviewMinimum(ready, options, notSetUp, reviewerSetup, "full") ? "full"
    : meetsReviewMinimum(ready, options, notSetUp, reviewerSetup, "quick") ? "quick" : "subset";
  const confirmed = new Set(ready.filter(seat => !logins.waitsFor(seat)));
  const pending = new Set(ready.filter(seat => logins.waitsFor(seat)));
  const missing = new Map<string, string>(options.seats.flatMap(seat => {
    const preBlocked = unavailable.get(seat.id);
    return preBlocked !== undefined && notSetUp.get(seat.id) === undefined ? [[seat.id, preBlocked] as const] : [];
  }));
  for (const seat of pending) { const label = gatewayLabel(seat); if (label !== undefined) waitingGateways.add(label); }
  void (async () => {
    for (let delayMs = 2_000; !waitProgressAbort.signal.aborted && waitingGateways.size > 0; delayMs = 10_000) {
      await clock.wait(delayMs, waitProgressAbort.signal);
      if (!waitProgressAbort.signal.aborted) reportWait(clock.now() - waitStarted);
    }
  })();
  const gate = Promise.withResolvers<StartGateDecision>();
  let decided = false;
  const pendingSettlements: Promise<void>[] = [];
  const evaluate = (): void => {
    if (decided) return;
    if (signal.aborted || meetsReviewMinimum([...confirmed], options, notSetUp, reviewerSetup, target)) {
      decided = true; if (signal.aborted) waitProgressAbort.abort(); gate.resolve({ go: true }); return;
    }
    if (meetsReviewMinimum([...confirmed, ...pending], options, notSetUp, reviewerSetup, target)) return;
    decided = true; gateAbort.abort(); waitProgressAbort.abort();
    void Promise.allSettled(pendingSettlements).then(() => {
      const detail = [...missing].map(([seatId, why]) => `${seatId}: ${why}`).join("; ");
      process.stderr.write(`Review panel: too few reviewers could start (${detail})\n`);
      gate.resolve({ go: false, reason: `Round stopped before start: too few reviewers could start (${detail})` });
    });
  };
  const onCallerAbort = (): void => evaluate();
  signal.addEventListener("abort", onCallerAbort, { once: true });
  for (const seat of [...pending]) {
    pendingSettlements.push(logins.for(seat).then(
      (route) => {
        pending.delete(seat);
        if (route.refusal === undefined) { confirmed.add(seat); return; }
        const label = gatewayLabel(seat);
        const reason = gateAbort.signal.aborted && !signal.aborted ? (label !== undefined ? lastWaitCause.get(label) : undefined) : route.refusal;
        if (reason !== undefined) missing.set(seat.id, reason);
      },
      (error: unknown) => { pending.delete(seat); missing.set(seat.id, errorWords(error)); },
    ).finally(() => {
      const label = gatewayLabel(seat);
      if (label !== undefined && ![...pending].some(other => gatewayLabel(other) === label)) waitingGateways.delete(label);
      if (waitingGateways.size === 0) waitProgressAbort.abort();
      evaluate();
    }));
  }
  evaluate();
  const decision = gate.promise.finally(() => signal.removeEventListener("abort", onCallerAbort));
  const forSeat = async (seat: Seat): Promise<SeatLoginRoute> => {
    const seatLogin = await logins.for(seat);
    const startDecision = await decision;
    return startDecision.go ? seatLogin : { refusal: missing.get(seat.id) ?? startDecision.reason };
  };
  return { logins, forSeat, release };
}

async function runReservedPanel(options: PanelOptions, prompt: string,
  admission: ReviewAdmission, runId: string, abort: AbortController, routes: ApiRoutes,
  billingOverride: Billing["requested"] | undefined, profile: ReturnType<typeof reviewPanelProfile>, execution: {
    login: SeatLogin; notSetUp: ReadonlyMap<string, string | undefined>; unavailable: ReadonlyMap<string, string | undefined>; reviewerSetup: ReviewerSetup; isolated: string | undefined; calibration: boolean; budget: AbortSignal; unverifiedDrain: () => void; commits: Commits | undefined;
    evidenceDirectory: string | undefined; snapshotCache: ReviewSnapshotCache; exclusion: PatchExclusion | undefined; pullRequestAgent: PullRequestAgentRecord | undefined; seatSetup: (repo: string | undefined) => Promise<SeatSetup>; askRisk: RiskAsk | undefined;
    quickCheckout: Checkout | undefined; recordRisk: boolean; startWindowsPreparation: ReviewExecution["startWindowsPreparation"]; gatewayRetry?: SeatLoginOptions | undefined;
  }): Promise<PanelRun> {
  const { calibration, budget, unverifiedDrain, commits, isolated, evidenceDirectory, login, notSetUp, unavailable, exclusion } = execution;
  const { manifest, runDir, sidecarDir } = prepareRun(options, runId, isolated);
  let recorded = manifest;
  // Zero until a seat starts, unknown while seats run, then their real outcomes.
  let completedReviews: number | undefined = 0;
  const finalize = (terminal: ReviewRunTerminalStatus) => finishReviewRunManifest(runDir, recorded, terminal, undefined, completedReviews);
  const started = performance.now();
  const signal = AbortSignal.any([budget, abort.signal]);
  const windows = process.platform === "win32";
  const exitWords = roundExitWords();
  let stored: StoredRunEnd | undefined;
  const preparationEnds = Date.now() + options.timeoutMs;
  const windowsPreparation = (seat?: string) => windows ? {
    deadline: preparationEnds,
    start: execution.startWindowsPreparation,
    unverifiedDrain: (words: string) => {
      exitWords.note(words);
      unverifiedDrain();
      abort.abort(seat === undefined ? roundStop(`Review preparation exit unverified: ${words}`)
        : roundStop("Review preparation exit unverified", { seat }));
    },
  } : undefined;
  const admitPreparation = (seat?: string) => panelPreparationGate(admission, runId, signal, abort, windowsPreparation(seat), seat);
  const preparationGate = calibration || windows ? admitPreparation() : undefined;
  let settled = 0;
  const progress = () => process.stderr.write(`Review panel: ${settled}/${options.seats.length} seats settled, ${Math.floor((performance.now() - started) / 1000)}s elapsed\n`);
  const interval = setInterval(progress, 15_000).unref();
  const calibrationWatcher = watchCalibration(calibration, admission, runId, abort);
  const riskQuestion = new AbortController();
  try {
    let snapshot: Checkout | null = null;
    let baseCommit: string | undefined;
    let git: ReturnType<typeof reviewGit> | undefined;
    let checkoutError: unknown;
    const baseRef = `refs/remotes/${options.baseRemote}/${options.targetBranch}`;
    try {
      const repo = realpathSync.native(options.repo);
      git = reviewGit(repo, preparationGate && { signal, gate: preparationGate });
      const checkout = git;
      snapshot = execution.quickCheckout ?? await sharedStep("Review checkout", abort, () => checkoutSnapshot(repo, checkout));
      // The base the request fingerprint names; the ref may have moved while this run was queued.
      baseCommit = commits === undefined ? await sharedStep("Review base", abort, () => resolveBase(checkout, baseRef))
        : commits.base ?? undefined;
    } catch (error) { checkoutError = error; }
    // The fingerprint names this HEAD, so a checkout that moved while queued is not reviewed under it.
    const moved = commits !== undefined && snapshot?.headSha !== commits.head;
    const requiresCleanTree = isolated !== undefined || options.expectedHead !== undefined;
    const gitCommand = windows ? git?.command : undefined;
    const context = snapshot && baseCommit && !moved && (!requiresCleanTree || snapshot.treeClean)
      ? { repo: snapshot.repo, head: snapshot.headSha, baseRef: baseCommit, ...briefContext(options, prompt), signal, snapshotCache: execution.snapshotCache, ...(gitCommand && { gitCommand }), ...(exclusion && { exclusion }) } : null;
    if (context) recorded = { ...manifest, baseCommit: context.baseRef };
    const { seatTools, rules } = await execution.seatSetup(context?.repo);
    let originUrl = "";
    const billed = await sharedStep("Review origin", abort,
      () => billingFor(options, context ? git : undefined, routes, billingOverride, profile.muse !== null, url => { originUrl = url; }));
    // Not awaited: the seats start as before. With files left out the panel doesn't review the whole commit.
    if (context && !exclusion && !calibration && execution.recordRisk) {
      void askRiskQuestion({ head: context.head, remote: options.baseRemote, base: options.targetBranch, baseCommit: context.baseRef, originUrl },
        AbortSignal.any([signal, riskQuestion.signal]), execution.askRisk);
    }
    const billing = { ...billed, warnings: [...billed.warnings, ...seatTools.warnings, ...rules.notes] };
    const sidecarErrors: Array<PanelEnvelope["sidecarErrors"][number]> = [];
    const ready = context ? options.seats.filter(seat => unavailable.get(seat.id) === undefined) : [];
    const readySeats = new Set(ready);
    const blocked = context === null ? notSetUp : unavailable;
    // Only gateway seats await the list, so a slow gateway delays no other seat.
    const listing = sharedStep("Gateway model list", abort, () => listedGatewayModels(context !== null, ready, routes.gateway, signal,
      preparationGate ?? admitPreparation(), words => { unverifiedDrain(); abort.abort(roundStop(words ? `Gateway model list exit unverified: ${words}` : "Gateway model list exit unverified")); }));
    progress();
    const startGate = startReviewLogins(options, ready, notSetUp, unavailable, execution.reviewerSetup, login, signal, execution.gatewayRetry);
    const { logins } = startGate;
    const pending = new Set(options.seats.map(seat => seat.id));
    const seatStartedOrFailed = (id: string) => {
      if (pending.delete(id) && pending.size === 0) {
        try { admission.endBurst(runId); }
        catch { process.stderr.write("Review startup remains reserved\n"); }
      }
    };
    completedReviews = undefined;
    const finished = await Promise.allSettled(options.seats.map(async seat => {
      const processGate = panelSeatGate(admission, runId, signal, abort, seat.id, () => seatStartedOrFailed(seat.id));
      const seatPreparation = admitPreparation(seat.id);
      const exit = seatExit(seat.id, abort, words => { exitWords.note(words); unverifiedDrain(); });
      const preparation = seatGates(seat, calibration || windows, logins.listens, seatPreparation, admitPreparation);
      const startedAt = new Date().toISOString();
      const seatStart = performance.now();
      let result: PanelLaunchResult;
      let unverified = false;
      try {
        const reason = blocked.get(seat.id);
        const gatewayModels = seat.kind === "gateway" ? await listing : undefined;
        const seatLogin = readySeats.has(seat) ? await startGate.forSeat(seat) : {};
        const remaining = Math.floor(options.timeoutMs - (performance.now() - started));
        result = reason !== undefined ? { timedOut: false, outcome: { status: "unavailable", reason } }
          : context === null
          ? { timedOut: false, outcome: { status: "config_error", reason: preparationFailure(snapshot !== null, baseCommit !== undefined, checkoutError), usage: null } }
          : remaining < 1
            ? { timedOut: true, outcome: { status: "no_output", reason: "Review budget expired", usage: null } }
          : gatewayModels && !gatewayModels.has(seat.model)
            ? { timedOut: false, outcome: { status: "unavailable", reason: `Gateway model list has no model ${seat.model}` } }
            : await seatReceipt(signal, () => launchSeat(seat, { ...context, timeoutMs: remaining, processGate, unverifiedDrain: exit.stop, ...preparation, ...(seatTools.tools && { tools: seatTools.tools }) },
              options, routes, profile, evidenceDirectory, rules.text, seatLogin));
        if (result.unverifiedDrain) {
          unverified = true;
          exit.stop();
          result = { ...result, outcome: { status: "harness_error", reason: exit.reason() } };
        }
      } catch {
        unverified = true;
        unverifiedDrain();
        result = { timedOut: false, outcome: { status: "harness_error", reason: "Seat could not complete" } };
      } finally { seatStartedOrFailed(seat.id); }
      const { discarded, ...launched } = { ...result, outcome: exit.stopped(result.outcome, signal) };
      const absent = notSetUp.get(seat.id) !== undefined || signedOutNotSetUp(seat, login, launched.outcome);
      const outcome: LaunchedSeat = { seat: absent ? { ...seat, voteWeight: 0 as const } : seat, ...(absent && { notSetUp: true as const }), route: recordedSeatRoute(seat, routes, login), startedAt, durationMs: Math.round(performance.now() - seatStart),
        durationSource: "measured", ...launched, timedOut: result.timedOut || (budget.aborted && result.outcome.status !== "reviewed") };
      try { writeSeatSidecar(sidecarDir, outcome); }
      catch { sidecarErrors.push({ seatId: seat.id, reason: "Seat sidecar could not be written" }); }
      settled += 1;
      return { seatResult: outcome, counted: unverified ? outcome.outcome : discarded ?? outcome.outcome, unverified };
    })).finally(startGate.release);
    const results = finished.map(result => {
      if (result.status === "rejected") throw result.reason;
      return result.value.seatResult;
    });
    completedReviews = recordedReviewCount(finished.flatMap(seat => seat.status === "fulfilled" && seat.value.seatResult.seat.voteWeight !== 0 ? [seat.value] : []));
    const ended = await endOfPinnedRun(options, execution, context, {
      results, cleanBefore: snapshot?.treeClean === true, sidecarDir, unwritten: sidecarErrors.length > 0, signal, stopReason: () => exitWords.reason(signal),
    });
    stored = ended.stored;
    if (ended.problem !== undefined) throw new Error(ended.problem);
    const stopReason = exitWords.reason(signal);
    const envelope = buildPanelEnvelope(results, {
      stopReason, pullRequestAgent: execution.pullRequestAgent, ...(exclusion && { filesNotInPatch: exclusion.files }),
      ...manifest, baseRef, snapshot, billing, sidecarRunDir: sidecarDir,
      sidecarErrors, ...(options.finalDisposition ? { finalDisposition: options.finalDisposition } : {}),
    });
    return { result: panelResult(envelope, context !== null && !signal.aborted && sidecarErrors.length === 0), finalize, stored };
  } catch (error) {
    const failed = failure(error);
    const stopped = stoppedLine(roundStopReason(signal));
    return { result: { ...failed, stderr: [stopped, failed.stderr].filter(Boolean).join("\n") }, finalize, stored };
  } finally {
    // An unanswered question must not hold the command open.
    riskQuestion.abort();
    clearInterval(interval);
    clearInterval(calibrationWatcher);
  }
}

async function printCompanies(runId: string, reached: boolean, { sendPanelRun, readCompanies }: ReviewExecution) {
  // A caller with its own way to the store has its own way to read it.
  const read = readCompanies ?? (sendPanelRun ? undefined : readCompaniesNow);
  if (reached && !read) return;
  // A host that was just not reached is not asked again.
  const companies: CompaniesNow = reached && read ? await read(runId, AbortSignal.timeout(DELIVERY_LIMIT_MILLISECONDS)) : { state: "not-read" };
  const line = companiesLine(companies);
  if (line !== undefined) process.stderr.write(`cairn review-panel: ${line}\n`);
}

function headerFileState(route: SeatProviderRoute | undefined): { present: boolean; error?: unknown } {
  if (route === undefined) return { present: false };
  try { return { present: statSync(route.credentialHeaderFile, { throwIfNoEntry: false })?.isFile() === true }; }
  catch (error: unknown) { return { present: false, error }; }
}

export function reviewSeatUnavailable(seat: Seat, routes: ApiRoutes, login: SeatLogin, codexCommand?: string,
  env: NodeJS.ProcessEnv = process.env, platform = process.platform, auto = false): string | undefined {
  if (seat.unavailableReason !== undefined) return seat.unavailableReason;
  if (seat.kind === "gateway" || seat.kind === "direct") {
    if (headerFileState(routes[seat.kind]).present) return undefined;
    return missingCredentialHandoff([seat], routes, login, { env, platform, auto }) ?? seatNotSetUp(seat, login, codexCommand, env);
  }
  if (login.kind === "unreadable" && usesLogin(seat)) return login.reason;
  if (login.kind === "pool") {
    if (usesCodex(seat) && login.connector.modelGateway?.codex === undefined) return "This machine's config has no Codex gateway route";
    if (usesClaude(seat) && login.connector.modelGateway?.claude === undefined) return "This machine's config has no Claude gateway route";
  }
  return seatNotSetUp(seat, login, codexCommand, env);
}

export function missingCredentialHandoff(
  seats: readonly Seat[],
  routes: ApiRoutes,
  login: SeatLogin,
  options: { auto?: boolean; platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv } = {},
): string | undefined {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const missing = seats.flatMap(seat =>
    (seat.kind === "gateway" || seat.kind === "direct") && seat.unavailableReason === undefined && !headerFileState(routes[seat.kind]).present
    && seatNotSetUp(seat, login, undefined, env) === undefined ? [{ id: seat.id, kind: seat.kind }] : []);
  if (missing.length === 0 || missing.length !== seats.length) return undefined;
  const kinds = [...new Set(missing.map(seat => seat.kind))];
  const ids = missing.map(seat => seat.id).join(", ");
  const excludeHint = options.auto
    ? "or drop --panel auto to select CLI-only seats with --include / --exclude"
    : "or exclude API seats with --include / --exclude";
  const configNote = login.kind === "unreadable" ? `${login.reason}. ` : "";
  const ownerFailed = kinds.every(kind =>
    env[kind === "gateway" ? "CAIRN_REVIEW_GATEWAY_BASE_URL" : "CAIRN_REVIEW_GOOGLE_BASE_URL"] === "");
  if (ownerFailed) {
    const secrets = [
      ...(kinds.includes("gateway") ? ["yo llm proxy secret / YO_PROXY_SECRET"] : []),
      ...(kinds.includes("direct") ? ["GEMINI_API_KEY"] : []),
    ].join(" and ");
    return `${configNote}Selected API seat(s) lack credential handoff (${kinds.join(", ")}: ${ids}): `
      + `cairn-review-credential-owner could not prepare the route (check ${secrets}), ${excludeHint}.`;
  }
  const owner = platform === "win32" ? "cairn-review-credential-owner.cmd" : "cairn-review-credential-owner";
  const consumer = platform === "win32" ? "<absolute-path-to-cairn.mjs> review-panel ..." : "cairn review-panel ...";
  const flags = [
    ...(kinds.includes("gateway") ? ["--gateway"] : []),
    ...(kinds.includes("direct") ? ["--google <approved-google-base-url>"] : []),
  ].join(" ");
  return `${configNote}Selected API seat(s) lack credential handoff (${kinds.join(", ")}: ${ids}). `
    + `Launch through ${owner} ${flags} -- ${consumer}, ${excludeHint}.`;
}

function panelReadiness(options: PanelOptions, billing: Billing["requested"] | undefined, routes: ApiRoutes, config: ReviewConfig) {
  const login = readSeatLogin(options.seats, config);
  const profile = panelProfile(options, billing, routes, login);
  const unavailable = new Map(options.seats.map(seat => {
    const reason = reviewSeatUnavailable(seat, routes, login, options.codexCommand, process.env, process.platform, options.panel === "auto");
    const cli = seat.kind === "codex" || seat.kind === "sonnet" || seat.kind === "conventions" || seat.kind === "muse";
    const missingLauncher = profile.repoReadable && (cli && profile[seat.kind] === null || seat.kind === "neon" && profile.agy === undefined);
    if (!missingLauncher) return [seat.id, reason] as const;
    const program = usesClaude(seat) ? "claude" : seat.kind === "neon" ? "agy" : seat.kind;
    const hint = program === "muse" ? `: ${museFloorNotice}` : "";
    return [seat.id, `${reason ?? `${program} launcher is unavailable`}${hint}`] as const;
  }));
  const gateway = login.kind === "pool" ? login.connector.modelGateway : login.kind === "own" ? login.gemini?.modelGateway : undefined;
  const needsKey = gateway !== undefined && options.seats.some(seat => seat.unavailableReason === undefined &&
    (usesGemini(seat) && gateway.gemini !== undefined || login.kind === "pool" &&
      (usesCodex(seat) && gateway.codex !== undefined || usesClaude(seat) && gateway.claude !== undefined)));
  const key = needsKey ? readClientKey(gateway.clientKeyPath) : undefined;
  const reasons = [...unavailable].flatMap(([id, reason]) => reason === undefined ? [] : [`${id}: ${reason}`]);
  return { login, profile, unavailable,
    refusal: options.seats.length > MAX_PANEL_RUN_SEATS ? `A review can run at most ${MAX_PANEL_RUN_SEATS} reviewers (selected ${options.seats.length})`
      : key?.kind === "unusable" ? `The pool route is unusable: ${key.reason}`
      : reasons.length === options.seats.length ? "No review seat can run. " + reasons.join("\n") : undefined };
}

async function replayCaller(caller: ReviewCallerOptions, prompt: string, execution: ReviewExecution, prior: string) {
  removeEndedSeatScratch(reviewSeatScratchRoot());
  const fingerprint = callerFingerprint(caller, prompt, await callerHead(caller, prior === callerFingerprint(caller, prompt, null)));
  const admission = await (execution.openAdmission?.() ?? ReviewAdmission.open(execution.admissionDirectory));
  const abort = new AbortController();
  const unwatch = watchPanelStop(abort, execution.signal);
  try {
    const began = admission.wall();
    const result = await replayPanel(admission, caller, fingerprint, abort.signal, began);
    return { result, began };
  } finally { unwatch(); admission.close(); }
}

const readPriorRequest = (caller: ReviewCallerOptions, execution: ReviewExecution) =>
  ReviewAdmission.requestFingerprint(caller.requestId, execution.admissionDirectory).catch((error: unknown) => ({ error }));

async function runPullRequestPanel(caller: ReviewCallerOptions, output: (text: string) => void, execution: ReviewExecution): Promise<number> {
  const prompt = caller.promptFile === undefined ? STANDARD_REVIEW_BRIEF : readPrompt(caller.promptFile);
  let prior = await readPriorRequest(caller, execution);
  let replay = typeof prior === "string" && prior.startsWith(callerFingerprintPrefix)
    ? await replayCaller(caller, prompt, execution, prior) : undefined;
  let exitCode: number;
  if (replay?.result) exitCode = emit(replay.result, output);
  else {
    const options = await checkCallerPanel(caller, prior, execution);
    if (typeof options === "string") {
      prior = await readPriorRequest(caller, execution);
      replay = typeof prior === "string" && prior.startsWith(callerFingerprintPrefix)
        ? await replayCaller(caller, prompt, execution, prior) : undefined;
      if (!replay?.result) return refuseStart(options, execution);
      exitCode = emit(replay.result, output);
    } else exitCode = await runPanel(options, prompt, output, execution, replay?.began);
  }
  // Only after the result is out, this command's or its caller's.
  if (execution.artifactRoot === undefined) {
    execution.beforeDelivery?.(exitCode);
    const { kept, reached } = await deliverPanelRuns(caller.requestId, execution.sendPanelRun);
    const recordReachable = await nameRecordCommand(caller.requestId, kept, execution.isRunStored);
    // After delivery, so that this run's own report counts.
    await printCompanies(caller.requestId, reached && recordReachable, execution);
  }
  return exitCode;
}

async function checkCallerPanel(caller: ReviewCallerOptions, prior: string | { error: unknown } | undefined, execution: ReviewExecution): Promise<PanelOptions | string> {
  let options: PanelOptions;
  try {
    const legacy = typeof prior === "string" && !prior.startsWith(callerFingerprintPrefix);
    const read = execution.readSettings;
    const settings = legacy ? undefined : read ? await readReviewRosterSettings(process.env, read)
      : await installWait({ progress: bindInstallProgress(), elapsed: true, heartbeat: true }, "reading review model settings", installProgressClock,
        endLine => readReviewRosterSettings(process.env, undefined, line => { endLine(); process.stderr.write(`${line}\n`); }));
    const skipped: string[] = [];
    const gatewayHandoff = process.platform === "win32" && headerFileState(providerRoutes().gateway).present;
    options = { ...selectReviewPanel(caller, settings?.roster, { gatewayHandoff, onGatewaySkipped: id => skipped.push(id) }), ...(settings && { settings }) };
    if (skipped.length) process.stderr.write(`Review panel: not run without gateway handoff: ${skipped.join(", ")}\n`);
  }
  catch (error) { return errorWords(error); }
  if (options.panel !== "auto" && typeof prior !== "string") {
    const config = readReviewConfig();
    const { refusal } = panelReadiness(joinAloneSeats(options, config), undefined, providerRoutes(), config);
    if (refusal !== undefined) {
      removeEndedSeatScratch(reviewSeatScratchRoot());
      if (prior !== undefined) process.stderr.write(`Review panel: prior request could not be checked. ${errorWords(prior.error)}\n`);
      return refusal;
    }
  }
  return options;
}

export async function runReviewPanelCommand(args: string[], output: (text: string) => void = text => process.stdout.write(`${text}\n`),
  execution: ReviewExecution = {}): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 2;
  try {
    const approach = args[0] === "--mode" || args[0]?.startsWith("--mode=");
    const verb = (["store", "record", "activate"] as const).find(name => name === args[0]);
    const options = verb ?? (approach ? parseApproachOptions(args, execution.artifactRoot === undefined) : parseReviewCallerOptions(args));
    if (options === "store") exitCode = await storeSavedRun(args.slice(1), output, execution.sendPanelRun);
    else if (options === "record") exitCode = await recordFindings(args.slice(1), output, execution.sendPanelRun, execution.askHistory);
    else if (options === "activate") exitCode = await activateReviewAdmission(args.slice(1), output);
    else if (options === "help") {
      output(approach ? APPROACH_USAGE : REVIEW_PANEL_USAGE);
      exitCode = 0;
    } else if ("mode" in options) {
      const brief = readApproachBrief(options.promptFile);
      exitCode = await runPanel({ ...options, briefHash: brief.digest }, brief.prompt, output, execution);
    } else {
      exitCode = await runPullRequestPanel(options, output, execution);
    }
  } catch (error: unknown) {
    process.stderr.write(`cairn review-panel: ${error instanceof Error ? error.message : "Review panel failed"}\n`);
  } finally {
    await emitCommandRun("review-panel", started, exitCode, process.env);
  }
  return exitCode;
}
