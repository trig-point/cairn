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

export type SeatLoginRoute = Readonly<{ refusal?: string; claudeRoute?: ClaudeGatewayRoute }>;
export type SeatLogins = Readonly<{
  /** True while the round owns a listener, which no seat may then stall by blocking the event loop. */
  stallable(seat: Readonly<{ kind: string }>): boolean;
  for(seat: Readonly<{ kind: string }>): Promise<SeatLoginRoute>;
  release(): Promise<void>;
}>;

/** One listener for all the round's Claude seats. Only they wait for it to open. */
export function openSeatLogins(login: SeatLogin, seats: readonly Readonly<{ kind: string }>[], signal: AbortSignal): SeatLogins {
  const opening = login.kind === "pool" && seats.some(usesClaude) ? openReviewClaudeRoute(login.connector, { signal }) : undefined;
  return {
    stallable: seat => opening !== undefined && usesOwnOrPoolLogin(seat),
    async for(seat) {
      if (login.kind === "unreadable") return usesOwnOrPoolLogin(seat) ? { refusal: login.reason } : {};
      if (opening === undefined || !usesClaude(seat)) return {};
      const route = await opening;
      return "refusal" in route ? { refusal: route.refusal } : { claudeRoute: { env: route.env } };
    },
    async release() {
      const route = await opening;
      if (route !== undefined && "release" in route) route.release();
    },
  };
}
