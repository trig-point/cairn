import { openReviewClaudeRoute, openReviewCodexRoute, openReviewGeminiRoute } from "@cairn/connector";
import { ConfigResolutionError, loadConfigSync, type CairnConfig } from "@cairn/contract/config";
import type { ClaudeGatewayRoute, CodexGatewayRoute, GeminiGatewayRoute } from "@cairn/critic-harness";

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
  return seat.kind === "neon";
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
  geminiRoute?: GeminiGatewayRoute }>;
export type SeatLogins = Readonly<{
  /** True while the round owns a listener, which nothing may then stall by blocking the event loop. */
  listens: boolean;
  for(seat: Readonly<{ kind: string }>): Promise<SeatLoginRoute>;
  release(): Promise<void>;
}>;

/** One listener for the round's Claude seats, one for its Codex seat and one for its Gemini seat. Each seat waits only for its own. */
export function openSeatLogins(login: SeatLogin, seats: readonly Readonly<{ kind: string }>[], signal: AbortSignal,
  geminiHostRefusal: () => Promise<string | undefined> = () => Promise.resolve(undefined)): SeatLogins {
  const pool = login.kind === "pool" ? login.connector : undefined;
  // Asked first: its Git blocks, which no open listener may wait on.
  const hostRefusal = seats.some(usesGemini) ? geminiHostRefusal() : undefined;
  const claude = pool && seats.some(usesClaude) ? openReviewClaudeRoute(pool, { signal }) : undefined;
  const codex = pool && seats.some(usesCodex) ? openReviewCodexRoute(pool, { signal }) : undefined;
  const geminiConnector = login.kind === "unreadable" ? undefined : login.gemini;
  const gemini = geminiConnector && hostRefusal
    ? hostRefusal.then(reason => reason === undefined ? openReviewGeminiRoute(geminiConnector, { signal }) : undefined) : undefined;
  return {
    listens: claude !== undefined || codex !== undefined || (gemini !== undefined && process.platform !== "win32"),
    async for(seat) {
      if (!usesLogin(seat)) return {};
      const cannot = usesGemini(seat) ? await hostRefusal : undefined;
      if (cannot !== undefined) return { refusal: cannot, cannotRunHere: true };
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
      for (const opened of await Promise.all([claude, codex, gemini])) if (opened && "release" in opened) opened.release();
    },
  };
}
