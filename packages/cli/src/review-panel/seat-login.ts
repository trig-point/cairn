import { openReviewClaudeRoute } from "@cairn/connector";
import { ConfigResolutionError, loadConfigSync, type CairnConfig } from "@cairn/contract/config";
import type { ClaudeGatewayRoute } from "@cairn/critic-harness";

/** Which login this machine's config picks for the panel's Codex and Claude seats. */
export type SeatLogin =
  | Readonly<{ kind: "own" }>
  | Readonly<{ kind: "pool"; connector: NonNullable<CairnConfig["connector"]> }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

function usesOwnOrPoolLogin(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "codex" || usesClaude(seat);
}

export function usesClaude(seat: Readonly<{ kind: string }>): boolean {
  return seat.kind === "sonnet" || seat.kind === "conventions";
}

export function readSeatLogin(seats: readonly Readonly<{ kind: string }>[]): SeatLogin {
  if (!seats.some(usesOwnOrPoolLogin)) return { kind: "own" };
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

export type SeatLogins = Readonly<{
  for(seat: Readonly<{ kind: string }>): Readonly<{ refusal?: string; claudeRoute?: ClaudeGatewayRoute }>;
  release(): void;
}>;

/** One listener for all the round's Claude seats, opened only when one will start. */
export async function openSeatLogins(login: SeatLogin, seats: readonly Readonly<{ kind: string }>[]): Promise<SeatLogins> {
  const route = login.kind === "pool" && seats.some(usesClaude) ? await openReviewClaudeRoute(login.connector) : undefined;
  return {
    for(seat) {
      if (login.kind === "unreadable") return usesOwnOrPoolLogin(seat) ? { refusal: login.reason } : {};
      if (route === undefined || !usesClaude(seat)) return {};
      return "refusal" in route ? { refusal: route.refusal } : { claudeRoute: { env: route.env } };
    },
    release() { if (route !== undefined && "release" in route) route.release(); },
  };
}
