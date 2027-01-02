import { GATEWAYS_MOVING } from "@cairn/contract/fleet";
import { retryConnect, systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { approachLauncher, launchApproachSeat, createCredentialDirectory, credentialOwnerRoot, writeOwnerCredential, type ResolvedReviewRow,
  type ApproachAnswer, type ClaudeGatewayRoute, type CodexGatewayRoute, type GeminiGatewayRoute, type ReviewPanelSeat, type ReviewSetUpVariable,
  type SeatProviderRoute, type SeatTask } from "@cairn/critic-harness";
import { ConfigResolutionError, loadConfigSync, type CairnConfig } from "@cairn/contract/config";
import { askGatewaysMoving } from "./gateway-move.ts";
import { CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED, openReviewClaudeRoute, openReviewCodexRoute, openReviewGeminiKey, openReviewGeminiRoute,
  type ReviewClaudeRouteOptions, type ReviewRouteRefusal } from "./model-gateway/launch-route.ts";

export { repairSeats } from "@cairn/critic-harness";

type ReviewSeatRun = Pick<Parameters<typeof launchApproachSeat>[0],
  "seat" | "cwd" | "prompt" | "signal" | "view" | "deadline" | "processGate" | "preparationGate" | "unverifiedDrain"> & {
    login: SeatLogin;
    round: SeatTask;
    excluded: readonly string[];
    onSettled?: () => void;
  };

export async function runReviewSeat({ login, onSettled, ...input }: ReviewSeatRun): Promise<ApproachAnswer> {
  const { seat, cwd, excluded, signal } = input;
  if (seat.kind === "muse" || seat.kind === "gateway") {
    onSettled?.();
    return { exitCode: 3, reason: `Unsupported review seat: ${seat.kind}` };
  }
  const logins = openSeatLogins(login, [seat], signal);
  try {
    const signIn = await logins.for(seat);
    if (signIn.refusal !== undefined) return { exitCode: 3, reason: signIn.refusal };
    const launcher = await approachLauncher(seat, cwd, excluded);
    return await launchApproachSeat({ ...input, ...signIn, launcher });
  } finally {
    try { onSettled?.(); }
    finally { await logins.release(); }
  }
}

/** Which login this machine's config picks for the panel's Claude and Codex seats, and the Gemini seat's gateway. */
export type SeatLogin =
  | Readonly<{ kind: "own"; gemini?: NonNullable<CairnConfig["connector"]>; reviewGateway?: true }>
  | Readonly<{ kind: "pool"; connector: NonNullable<CairnConfig["connector"]>; gemini?: NonNullable<CairnConfig["connector"]>; reviewGateway?: true }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

export function usesClaude(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "sonnet" || seat.kind === "conventions" || seat.kind === "claude";
}

export function usesCodex(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "codex";
}

/** This seat has no login of its own: the gateway is its only way, whatever reviewSeatsUsePool says. */
export function usesGemini(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "neon" || seat.kind === "gemini";
}

export function usesLogin(seat: Readonly<{ kind: string }>): boolean {
  return usesClaude(seat) || usesCodex(seat) || usesGemini(seat);
}

// Only a confirmed absence is false: a file that cannot be looked at counts as there.
function mayExist(error: unknown, absent: readonly string[] = ["ENOENT"]): boolean {
  return !absent.includes((error as NodeJS.ErrnoException).code ?? "");
}

function present(path: string, absent?: readonly string[]): boolean {
  try { lstatSync(path); return true; }
  catch (error) { return mayExist(error, absent); }
}

function installed(program: string, path: string | undefined): boolean {
  const names = process.platform === "win32" ? [`${program}.exe`, `${program}.cmd`] : [program];
  return path === undefined || path.split(delimiter).some(directory =>
    names.some(name => present(join(directory || ".", name), ["ENOENT", "ENOTDIR"])));
}

function claudeAccountHas(file: string, keys: readonly string[]): boolean {
  try {
    const account = JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
    return keys.some(key => Boolean(account[key]));
  } catch (error) { return mayExist(error); }
}

/** True when anything shows the program was ever set up here: a sign-in, a trace of use or a setting. */
function cliWasSetUp(program: "codex" | "claude" | "muse", env: Readonly<Partial<Record<ReviewSetUpVariable, string>>>,
  home: string): boolean {
  if (program === "codex") {
    // A sign-out removes auth.json and leaves the lock files and the login log behind.
    return env.CODEX_HOME !== undefined || ["auth.json", "auth.lock", "auth.json.lock", "log", "sessions", "archived_sessions", "history.jsonl"]
      .some(name => present(join(home, ".codex", name)));
  }
  if (program === "claude") {
    // The keychain is never asked. Claude Code writes .claude.json before any sign-in, and Cairn writes its onboarding flag.
    return env.CLAUDE_CONFIG_DIR !== undefined || [".credentials.json", "projects", "history.jsonl"].some(name => present(join(home, ".claude", name)))
      || claudeAccountHas(join(home, ".claude.json"), ["oauthAccount", "knownAccounts", "claudeCodeFirstTokenDate"]);
  }
  const config = join(env.XDG_CONFIG_HOME || join(home, ".config"), "muse");
  return env.MUSE_AUTH_PATH !== undefined || present(config) || present(join(env.XDG_DATA_HOME || join(home, ".local", "share"), "muse"));
}

function routeNotSetUp(kind: "gateway" | "direct", env: NodeJS.ProcessEnv): string | undefined {
  const settings = kind === "direct" ? ["CAIRN_REVIEW_GOOGLE_BASE_URL", "CAIRN_REVIEW_GOOGLE_HEADER_FILE"]
    : ["CAIRN_REVIEW_GATEWAY_BASE_URL", "CAIRN_REVIEW_GATEWAY_HEADER_FILE", "YO_PROXY_URL", "YO_PROXY_SECRET"];
  const what = kind === "direct" ? "direct Google" : "review gateway";
  return !settings.some(name => name in env) ? `This machine has no ${what} setting` : undefined;
}

/**
 * Why this seat was never set up on this machine, so no vote is expected of it; undefined when it is set up
 * or when that cannot be told. Reads which fields of the Claude account file are set, prints none of them and starts no process.
 */
export function seatNotSetUp(seat: Readonly<{ kind: ReviewPanelSeat["kind"] | "claude"; signedOut?: boolean }>, login: SeatLogin, codexCommand?: string,
  env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | undefined {
  if (seat.kind === "muse" && seat.signedOut) return "Muse reported that it was signed out";
  if (login.kind === "unreadable") return undefined;
  // A review gateway in the config is set up, even when this run was given none of its settings.
  if (seat.kind === "gateway" && login.reviewGateway) return undefined;
  if (seat.kind === "gateway" || seat.kind === "direct") return routeNotSetUp(seat.kind, env);
  if (seat.kind === "neon" || seat.kind === "gemini") return login.gemini === undefined
    ? "This machine's config has no Gemini gateway route; to add one, on the host: cairn setup --add-gateway" : undefined;
  const program = seat.kind === "codex" || seat.kind === "muse" ? seat.kind : "claude";
  // A pool seat signs in through the gateway, so the pool setting alone sets it up.
  if (cliWasSetUp(program, env, home) || (login.kind === "pool" && program !== "muse")) return undefined;
  // Whether the program is found picks the words only, never the answer.
  return (program === "codex" && codexCommand !== undefined) || installed(program, env.PATH)
    ? `Nobody has signed in to ${program} on this machine` : `${program} is not installed`;
}

/** What this computer can say about each of these reviewers, by the same check that names one as not set up. */
export function reviewersSetUp(seats: readonly ReviewPanelSeat[], config: ReviewConfig, codexCommand?: string,
  env: NodeJS.ProcessEnv = process.env, home: string = homedir()) {
  const login = readSeatLogin(seats, config);
  return seats.map(seat => ({ seatId: seat.id, state: seat.unavailableReason !== undefined ? "not-set-up" as const : login.kind === "unreadable" ? "unknown" as const
    : seatNotSetUp(seat, login, codexCommand, env, home) === undefined ? "set-up" as const : "not-set-up" as const }));
}

/** An unknown setup still counts as another company that could review. */
export function companyIsAlone(row: ResolvedReviewRow, eligible: readonly ResolvedReviewRow[], login: SeatLogin,
  codexCommand?: string, env: NodeJS.ProcessEnv = process.env, home: string = homedir()): boolean {
  return row.company !== undefined && eligible.every(other => other.company === row.company
    || other.seat.unavailableReason !== undefined || seatNotSetUp(other.seat, login, codexCommand, env, home) !== undefined);
}

/** The one read of this machine's config that a round makes. */
export type ReviewConfig = Readonly<{ connector?: CairnConfig["connector"]; unreadable?: string }>;

export function readReviewConfig(environment?: NodeJS.ProcessEnv): ReviewConfig {
  try {
    return { connector: loadConfigSync(environment && { environment }).connector };
  } catch (error: unknown) {
    if (error instanceof ConfigResolutionError && error.failure === "missing") return {};
    // Field paths only: a parser's own message can quote the file, which can hold a key.
    const fields = error instanceof ConfigResolutionError ? error.issues.map(issue => issue.path).join(", ") : "";
    const failure = error instanceof ConfigResolutionError ? error.failure : undefined;
    return { unreadable: `The Cairn config could not be read (${failure ?? "unreadable"}${fields && `: ${fields}`})` };
  }
}

/** How many panels may run at once: 1 without the setting, and 1 with a line when the config cannot be read. */
export function reviewPanelSlots(config: ReviewConfig): number {
  if (config.unreadable !== undefined) process.stderr.write(`${config.unreadable}; one review panel runs at a time\n`);
  return config.connector?.reviewPanelSlots ?? 1;
}

export function readSeatLogin(seats: readonly Readonly<{ kind: string }>[], config?: ReviewConfig): SeatLogin {
  const signsIn = seats.some(usesLogin);
  if (!signsIn && !seats.some(seat => seat.kind === "gateway")) return { kind: "own" };
  const { connector, unreadable } = config ?? readReviewConfig();
  if (unreadable !== undefined) return { kind: "unreadable", reason: unreadable };
  const gemini = seats.some(usesGemini) && connector?.modelGateway?.gemini ? { gemini: connector } : {};
  const gateway = connector?.yoAdapter ? { reviewGateway: true as const } : {};
  return signsIn && connector?.reviewSeatsUsePool === true ? { kind: "pool", connector, ...gemini, ...gateway } : { kind: "own", ...gemini, ...gateway };
}

/** Matches rate-limit-retry.ts MAX_TOTAL_WAIT_MS so start retries share the 3-minute allowance. */
export const GATEWAY_START_RETRY_BUDGET_MS = 180_000;

export type SeatLoginGateway = "Claude" | "Codex" | "Gemini";

export type SeatLoginOptions = Readonly<{
  clock?: RetryClock;
  retryBudgetMs?: number;
  probeTimeoutMs?: number;
  /** Called before each retry wait while a gateway has not answered yet. */
  onWait?: (event: Readonly<{ gateway: SeatLoginGateway; cause: string; elapsedMs: number }>) => void;
}>;

export type SeatLoginRoute = Readonly<{ refusal?: string; cannotRunHere?: true; claudeRoute?: ClaudeGatewayRoute; codexRoute?: CodexGatewayRoute;
  geminiRoute?: GeminiGatewayRoute;
  /** The approach seat's Gemini gateway, its key in a private file that lasts as long as the round. */
  route?: SeatProviderRoute }>;
export type SeatLogins = Readonly<{
  /** True while the round owns a listener, which nothing may then stall by blocking the event loop. */
  listens: boolean;
  /** True when this seat's login waits on a gateway route rather than resolving immediately. */
  waitsFor(seat: Readonly<{ kind: string }>): boolean;
  for(seat: Readonly<{ kind: string }>): Promise<SeatLoginRoute>;
  release(): Promise<void>;
}>;

async function openWithRetry<TRoute extends Readonly<{ release: () => void }> | Readonly<{ port: number; key: string }>>(
  gateway: SeatLoginGateway, stoppedRefusal: string, signal: AbortSignal, options: SeatLoginOptions,
  openOnce: (attemptOptions: ReviewClaudeRouteOptions) => Promise<TRoute | ReviewRouteRefusal>,
): Promise<TRoute | Readonly<{ refusal: string }>> {
  const clock = options.clock ?? systemRetryClock;
  const result = await retryConnect(
    () => openOnce({ signal, clock, ...(options.probeTimeoutMs === undefined ? {} : { timeoutMs: options.probeTimeoutMs }) }),
    (outcome) => ("refusal" in outcome && outcome.retryable === true ? outcome.refusal : undefined),
    { clock, signal, budgetMilliseconds: options.retryBudgetMs ?? GATEWAY_START_RETRY_BUDGET_MS,
      onRetry: (cause, elapsedMs) => options.onWait?.({ gateway, cause, elapsedMs }) },
  );
  return signal.aborted && "refusal" in result ? { refusal: stoppedRefusal } : result;
}

async function openGeminiSeatRoute(connector: NonNullable<CairnConfig["connector"]>, signal: AbortSignal, options: SeatLoginOptions) {
  // Only the error's code is printed: its message can name a path on this machine.
  const reportFailure = (what: string, error: unknown) =>
    process.stderr.write(`Review panel: could not ${what} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})\n`);
  let accepted: Awaited<ReturnType<typeof openReviewGeminiKey>>;
  try {
    accepted = await openWithRetry("Gemini", CLAUDE_ROUTE_STOPPED, signal, options,
      (attemptOptions) => openReviewGeminiKey(connector, attemptOptions));
  } catch (error) {
    reportFailure("check the Gemini seat's gateway", error);
    return { refusal: "The Gemini seat's gateway could not be checked" };
  }
  if ("refusal" in accepted) return accepted;
  const baseUrl = `http://127.0.0.1:${accepted.port}/v1`;
  let directory: string | undefined;
  const release = () => {
    try { if (directory) rmSync(directory, { recursive: true, force: true, maxRetries: 3 }); }
    catch (error) { reportFailure("remove the Gemini seat's credential file", error); }
  };
  try {
    directory = createCredentialDirectory(credentialOwnerRoot());
    const header = writeOwnerCredential(directory, "gateway", new URL(`${baseUrl}/chat/completions`), accepted.key);
    return { route: { kind: "gateway" as const, baseUrl, credentialHeaderFile: header }, release };
  } catch (error) {
    reportFailure("write the Gemini seat's credential file", error);
    release();
    return { refusal: "The Gemini seat's credential file could not be written" };
  }
}

async function geminiSeatLogin(login: SeatLogin, opening: ReturnType<typeof openGeminiSeatRoute> | undefined): Promise<SeatLoginRoute> {
  if (login.kind === "unreadable") return { refusal: login.reason };
  const opened = await opening;
  if (opened === undefined) return { refusal: "This machine's config has no Gemini gateway route", cannotRunHere: true };
  return "refusal" in opened ? { refusal: opened.refusal } : { route: opened.route };
}

/** One listener for the round's Claude seats, one for its Codex seat and one for its Gemini seat. Each seat waits only for its own. */
export function openSeatLogins(
  login: SeatLogin,
  seats: readonly Readonly<{ kind: string }>[],
  signal: AbortSignal,
  options: SeatLoginOptions = {},
): SeatLogins {
  const pool = login.kind === "pool" ? login.connector : undefined;
  // The panel doesn't hear the host; its connector does. No answer starts as before.
  // Asked once: every seat's connector is this machine's one, and on Windows each question starts PowerShell.
  let asked: ReturnType<typeof askGatewaysMoving> | undefined;
  const unlessMoving = async <TRoute,>(connector: Parameters<typeof askGatewaysMoving>[0], open: () => Promise<TRoute>) =>
    await (asked ??= askGatewaysMoving(connector, signal)) === "moving" ? { refusal: GATEWAYS_MOVING } : await open();
  const claude = pool && seats.some(usesClaude)
    ? unlessMoving(pool, () => openWithRetry("Claude", CLAUDE_ROUTE_STOPPED, signal, options,
      (attemptOptions) => openReviewClaudeRoute(pool, attemptOptions))) : undefined;
  const codex = pool && seats.some(usesCodex)
    ? unlessMoving(pool, () => openWithRetry("Codex", CODEX_ROUTE_STOPPED, signal, options,
      (attemptOptions) => openReviewCodexRoute(pool, attemptOptions))) : undefined;
  const geminiConnector = login.kind === "unreadable" ? undefined : login.gemini;
  const gemini = geminiConnector && seats.some(seat => seat.kind === "neon")
    ? unlessMoving(geminiConnector, () => openWithRetry("Gemini", CLAUDE_ROUTE_STOPPED, signal, options,
      (attemptOptions) => openReviewGeminiRoute(geminiConnector, attemptOptions))) : undefined;
  const geminiSeat = geminiConnector && seats.some(seat => seat.kind === "gemini")
    ? unlessMoving(geminiConnector, () => openGeminiSeatRoute(geminiConnector, signal, options)) : undefined;
  return {
    listens: claude !== undefined || codex !== undefined || gemini !== undefined || geminiSeat !== undefined,
    waitsFor(seat) {
      if (seat.kind === "gemini") return geminiSeat !== undefined;
      if (usesGemini(seat)) return gemini !== undefined;
      if (usesCodex(seat)) return codex !== undefined;
      if (usesClaude(seat)) return claude !== undefined;
      return false;
    },
    async for(seat) {
      if (!usesLogin(seat)) return {};
      if (seat.kind === "gemini") return geminiSeatLogin(login, geminiSeat);
      if (login.kind === "unreadable") return { refusal: login.reason };
      if (usesGemini(seat)) {
        const opened = await gemini;
        if (opened === undefined) return { refusal: "This machine's config has no Gemini gateway route", cannotRunHere: true };
        return "refusal" in opened ? { refusal: opened.refusal } : { geminiRoute: { env: opened.env } };
      }
      if (usesCodex(seat)) {
        const opened = await codex;
        if (opened === undefined) return {};
        return "refusal" in opened ? { refusal: opened.refusal } : { codexRoute: opened.route };
      }
      const opened = await claude;
      if (opened === undefined) return {};
      return "refusal" in opened ? { refusal: opened.refusal } : { claudeRoute: { env: opened.env } };
    },
    async release() {
      // Each opener by itself: one that threw must not keep the others open.
      for (const settled of await Promise.allSettled([claude, codex, gemini, geminiSeat])) {
        if (settled.status === "fulfilled" && settled.value && "release" in settled.value) settled.value.release();
      }
    },
  };
}
