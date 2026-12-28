import { GATEWAYS_MOVING } from "@cairn/contract/fleet";
import { rmSync } from "node:fs";
import { askGatewaysMoving, openReviewClaudeRoute, openReviewCodexRoute, openReviewGeminiKey, openReviewGeminiRoute } from "@cairn/connector";
import { createCredentialDirectory, credentialOwnerRoot, neonHostRefusal, writeOwnerCredential, type ClaudeGatewayRoute, type CodexGatewayRoute,
  type GeminiGatewayRoute, type SeatProviderRoute } from "@cairn/critic-harness";
import { ConfigResolutionError, loadConfigSync, type CairnConfig } from "@cairn/contract/config";

/** Which login this machine's config picks for the panel's Claude and Codex seats, and the Gemini seat's gateway. */
export type SeatLogin =
  | Readonly<{ kind: "own"; gemini?: NonNullable<CairnConfig["connector"]> }>
  | Readonly<{ kind: "pool"; connector: NonNullable<CairnConfig["connector"]>; gemini?: NonNullable<CairnConfig["connector"]> }>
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

/** The one read of this machine's config that a round makes. */
export type ReviewConfig = Readonly<{ connector?: CairnConfig["connector"]; unreadable?: string }>;

export function readReviewConfig(): ReviewConfig {
  try {
    return { connector: loadConfigSync().connector };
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
  if (!seats.some(usesLogin)) return { kind: "own" };
  const { connector, unreadable } = config ?? readReviewConfig();
  if (unreadable !== undefined) return { kind: "unreadable", reason: unreadable };
  const gemini = seats.some(usesGemini) && connector?.modelGateway?.gemini ? { gemini: connector } : {};
  return connector?.reviewSeatsUsePool === true ? { kind: "pool", connector, ...gemini } : { kind: "own", ...gemini };
}

export type SeatLoginRoute = Readonly<{ refusal?: string; cannotRunHere?: true; claudeRoute?: ClaudeGatewayRoute; codexRoute?: CodexGatewayRoute;
  geminiRoute?: GeminiGatewayRoute;
  /** The approach seat's Gemini gateway, its key in a private file that lasts as long as the round. */
  route?: SeatProviderRoute }>;
export type SeatLogins = Readonly<{
  /** True while the round owns a listener, which nothing may then stall by blocking the event loop. */
  listens: boolean;
  for(seat: Readonly<{ kind: string }>): Promise<SeatLoginRoute>;
  release(): Promise<void>;
}>;

async function openGeminiSeatRoute(connector: NonNullable<CairnConfig["connector"]>, signal: AbortSignal) {
  // Only the error's code is printed: its message can name a path on this machine.
  const reportFailure = (what: string, error: unknown) =>
    process.stderr.write(`Review panel: could not ${what} (${(error as NodeJS.ErrnoException).code ?? "unknown error"})\n`);
  let accepted: Awaited<ReturnType<typeof openReviewGeminiKey>>;
  try { accepted = await openReviewGeminiKey(connector, { signal }); }
  catch (error) {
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
export function openSeatLogins(login: SeatLogin, seats: readonly Readonly<{ kind: string }>[], signal: AbortSignal, repo?: string): SeatLogins {
  const pool = login.kind === "pool" ? login.connector : undefined;
  // The panel doesn't hear the host; its connector does. No answer starts as before.
  // Asked once: every seat's connector is this machine's one, and on Windows each question starts PowerShell.
  let asked: ReturnType<typeof askGatewaysMoving> | undefined;
  const unlessMoving = async <Route,>(connector: Parameters<typeof askGatewaysMoving>[0], open: () => Promise<Route>) =>
    await (asked ??= askGatewaysMoving(connector, signal)) === "moving" ? { refusal: GATEWAYS_MOVING } : await open();
  const claude = pool && seats.some(usesClaude) ? unlessMoving(pool, () => openReviewClaudeRoute(pool, { signal })) : undefined;
  const codex = pool && seats.some(usesCodex) ? unlessMoving(pool, () => openReviewCodexRoute(pool, { signal })) : undefined;
  const geminiConnector = login.kind === "unreadable" ? undefined : login.gemini;
  const neonConnector = seats.some(seat => seat.kind === "neon") ? geminiConnector : undefined;
  const neonRefusal = neonConnector && repo !== undefined ? neonHostRefusal(repo) : undefined;
  const gemini = neonConnector && neonRefusal === undefined
    ? unlessMoving(neonConnector, () => openReviewGeminiRoute(neonConnector, { signal })) : undefined;
  const geminiSeat = geminiConnector && seats.some(seat => seat.kind === "gemini")
    ? unlessMoving(geminiConnector, () => openGeminiSeatRoute(geminiConnector, signal)) : undefined;
  return {
    listens: claude !== undefined || codex !== undefined || gemini !== undefined,
    async for(seat) {
      if (!usesLogin(seat)) return {};
      if (seat.kind === "gemini") return geminiSeatLogin(login, geminiSeat);
      if (login.kind === "unreadable") return { refusal: login.reason };
      if (usesGemini(seat)) {
        if (neonRefusal !== undefined) return { refusal: neonRefusal, cannotRunHere: true };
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
