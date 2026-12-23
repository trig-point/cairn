import { openReviewClaudeRoute, openReviewCodexRoute } from "@cairn/connector";
import { ConfigResolutionError, loadConfigSync, type CairnConfig } from "@cairn/contract/config";
import type { ClaudeGatewayRoute, CodexGatewayRoute } from "@cairn/critic-harness";

/** Which login this machine's config picks for the panel's Claude and Codex seats. */
export type SeatLogin =
  | Readonly<{ kind: "own" }>
  | Readonly<{ kind: "pool"; connector: NonNullable<CairnConfig["connector"]> }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

export function usesClaude(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "sonnet" || seat.kind === "conventions";
}

export function usesCodex(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "codex";
}

export function usesLogin(seat: Readonly<{ kind: string }>): boolean {
  return usesClaude(seat) || usesCodex(seat);
}

export function readSeatLogin(seats: readonly Readonly<{ kind: string }>[]): SeatLogin {
  if (!seats.some(usesLogin)) return { kind: "own" };
  try {
    const { connector } = loadConfigSync();
    return connector?.reviewSeatsUsePool === true ? { kind: "pool", connector } : { kind: "own" };
  } catch (error: unknown) {
    if (error instanceof ConfigResolutionError && error.failure === "missing") return { kind: "own" };
    // Field paths only: a parser's own message can quote the file, which can hold a key.
    const fields = error instanceof ConfigResolutionError ? error.issues.map(issue => issue.path).join(", ") : "";
    const failure = error instanceof ConfigResolutionError ? error.failure : undefined;
    return { kind: "unreadable", reason: `The Cairn config could not be read (${failure ?? "unreadable"}${fields && `: ${fields}`})` };
  }
}

export type SeatLoginRoute = Readonly<{ refusal?: string; claudeRoute?: ClaudeGatewayRoute; codexRoute?: CodexGatewayRoute }>;
export type SeatLogins = Readonly<{
  /** True while the round owns a listener, which nothing may then stall by blocking the event loop. */
  listens: boolean;
  for(seat: Readonly<{ kind: string }>): Promise<SeatLoginRoute>;
  release(): Promise<void>;
}>;

/** One listener for the round's Claude seats and one for its Codex seat. Each seat waits only for its own. */
export function openSeatLogins(login: SeatLogin, seats: readonly Readonly<{ kind: string }>[], signal: AbortSignal): SeatLogins {
  const pool = login.kind === "pool" ? login.connector : undefined;
  const claude = pool && seats.some(usesClaude) ? openReviewClaudeRoute(pool, { signal }) : undefined;
  const codex = pool && seats.some(usesCodex) ? openReviewCodexRoute(pool, { signal }) : undefined;
  return {
    listens: claude !== undefined || codex !== undefined,
    async for(seat) {
      if (!usesLogin(seat)) return {};
      if (login.kind === "unreadable") return { refusal: login.reason };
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
      for (const opened of await Promise.all([claude, codex])) if (opened && "release" in opened) opened.release();
    },
  };
}
