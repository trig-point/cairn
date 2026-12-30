import { createHash } from "node:crypto";
import { GEMINI_HELIUM_MODEL } from "@cairn/contract";
import { gatewayAnswerTokenLimit, glmReviewModelId, museEmberReviewSeatId, museReviewSeatId, type ReviewPool } from "@cairn/contract/review-panel";
import { credentialEndpoint } from "../seat-credential.ts";
import { signedInReviewSeatPins, type SignedInReviewSeatInput } from "../seat-signed-in.ts";
import { reviewLauncherFingerprint } from "../review-launcher.ts";

type SeatIdentity = { readonly id: string; readonly displayName: string; readonly model: string;
  readonly metered: boolean; readonly transport: "agentic-harness" | "cli"; readonly voteWeight?: 0;
  /** Joins the default choice only where no reviewer of another company is set up, and votes there. */
  readonly whenAlone?: true };
type CliKind = SignedInReviewSeatInput["kind"];
type ApiRoute = "gateway" | "direct";
// A null pool is a seat whose account is none of the listed ones, so no pool is reported as charged.
export type ReviewPanelSeat = SeatIdentity & { readonly callerId: string } & (
  // Codex is its own member so a lookup by that kind keeps a pool that is never null.
  | { readonly kind: "codex"; readonly pool: ReviewPool; readonly effort: string }
  | { readonly kind: Exclude<CliKind, "codex">; readonly pool: ReviewPool; readonly effort: string }
  | { readonly kind: "neon"; readonly pool: null }
  | { readonly kind: ApiRoute; readonly pool: ReviewPool; readonly provider: string; readonly effort: string; readonly tokens: number;
      readonly temperature?: number | "omit" }
);

function cli(id: string, displayName: string, kind: CliKind, pool: ReviewPool,
  extra: Partial<Pick<SeatIdentity, "model" | "voteWeight" | "whenAlone"> & { effort: string }> = {}): ReviewPanelSeat {
  const pin = signedInReviewSeatPins[kind];
  return { id, callerId: id, displayName, kind, pool, transport: "cli", metered: false, model: pin.model, effort: pin.effort, ...extra };
}

function api(id: string, callerId: string, displayName: string, route: {
  provider: string; model: string; effort: string; temperature?: number | "omit"; voteWeight?: 0;
} & ({ kind: "gateway" } | { kind: "direct"; tokens: number })): ReviewPanelSeat {
  return { id, callerId, displayName, ...route, transport: "agentic-harness", metered: true,
    tokens: route.kind === "gateway" ? gatewayAnswerTokenLimit : route.tokens,
    pool: route.kind === "gateway" ? "gateway-budget" : "dollars" };
}

export const reviewPanelRoster: readonly ReviewPanelSeat[] = [
  cli("codex-gpt-6.2-sol", "Codex exec review (gpt-6.2-sol)", "codex", "codex-cap"),
  // Where another company is set up it is named only, outside the majority.
  cli("codex-gpt-6.1-terra", "Codex exec review (gpt-6.1-terra)", "codex", "codex-cap",
    { model: "gpt-6.1-terra", voteWeight: 0, whenAlone: true }),
  api("gemini-4-neon", "gemini-4-neon", "Gemini 4 Neon",
    { kind: "direct", provider: "gemini", model: "gemini-4-neon", effort: "xhigh", tokens: 65_536 }),
  // Installed launchers match the caller name "glm-5.3" against this list, so it outlives the model.
  api("glm-gw", "glm-5.3", "GLM-5.4 (gateway)",
    { kind: "gateway", provider: "glm", model: glmReviewModelId, effort: "high" }),
  cli("sonnet", "Sonnet", "sonnet", "claude-cap"),
  cli("opus", "Opus", "sonnet", "claude-cap", { model: "claude-opus-5-6", whenAlone: true }),
  cli(museReviewSeatId, "Muse Wonder 1.0", "muse", "muse-cap"),
  cli(museEmberReviewSeatId, "Muse Ember 1.1", "muse", "muse-cap", { model: museEmberReviewSeatId, effort: "max" }),
  // At temperature 0 its thinking repeats itself until the token limit, and no review comes.
  api("deepseek-v4.1-flash-1214-gw", "deepseek-v4.1-flash-1214", "DeepSeek V4.1 Flash 1214 (gateway)",
    { kind: "gateway", provider: "deepseek", model: "deepseek-v4.1-flash-1214", effort: "high", temperature: 1 }),
  api("kimi-k3.1-pro-gw", "kimi-k3.1-pro", "Kimi K3.1 Pro (gateway)",
    { kind: "gateway", provider: "kimi", model: "kimi-k3.1-pro", effort: "high", temperature: 1 }),
  api("minimax-m3.1-flash-gw", "minimax-m3.1-flash", "MiniMax M3.1 Flash (gateway)",
    { kind: "gateway", provider: "minimax", model: "minimax-m3.1-flash", effort: "high", temperature: 1 }),
  api("ember1-gw", "ember1", "Ember-1 (gateway)",
    { kind: "gateway", provider: "ember1", model: "ember-1", effort: "high", temperature: 1 }),
  api("qwen3.8-gw", "qwen3.8", "Qwen 3.8 (gateway)",
    { kind: "gateway", provider: "qwen", model: "qwen3.8-2.4t-a95b", effort: "default" }),
  cli("conventions", "Conventions (adherence)", "conventions", "claude-cap"),
  { id: "neon-agy", callerId: "neon-agy", displayName: "Gemini 4 Neon (agy)", model: "gemini-4-neon", kind: "neon", transport: "cli",
    pool: null, metered: false },
  { id: "hydrogen-agy", callerId: "hydrogen-agy", displayName: "Gemini 4 Hydrogen (agy)", model: GEMINI_HELIUM_MODEL, kind: "neon", transport: "cli",
    pool: null, metered: false, whenAlone: true },
];

/** Seats that run only when a caller names them; adding an ID here takes it out of the full panel. */
export const optInReviewSeatIds: ReadonlySet<string> = new Set(["ember1-gw", "minimax-m3.1-flash-gw", museReviewSeatId, museEmberReviewSeatId]);

/** Review and approach seats the operator has paused: out of the defaults and refused by name. Empty the list to bring them back. */
export const pausedSeatIds: readonly string[] = ["gemini-4-neon"];

/** Throws before any seat starts when a caller names a paused seat. */
export function refusePausedSeats(requested: Iterable<string>, paused: readonly string[] = pausedSeatIds): void {
  for (const id of requested) if (paused.includes(id)) throw new Error(`Seat ${id} is paused; remove it from --include`);
}

export const defaultReviewPanelSeats = reviewPanelRoster.filter(seat =>
  !seat.whenAlone && !optInReviewSeatIds.has(seat.id) && !pausedSeatIds.includes(seat.callerId));

export type ReviewProfileInput = Readonly<{
  /** Present when the Claude seats use the account pool; absent keeps earlier profile keys unchanged. */
  claudeLogin?: "pool";
  codexLogin?: "pool";
  seatIds: readonly string[];
  billing?: "work" | "personal" | undefined;
  gatewayUrl?: string | undefined;
  directUrl?: string | undefined;
  codex?: string | undefined;
  claude?: string | undefined;
  muse?: string | undefined;
  museContributorMode?: boolean | undefined;
}>;

function profileRoute(kind: ApiRoute, value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const url = new URL(value);
  if (url.username || url.password || url.hash || url.search) throw new Error("Review route contains private or ambiguous fields");
  return credentialEndpoint(kind, url.href).href;
}

export function reviewPanelProfile(input: ReviewProfileInput) {
  const seats = reviewPanelRoster.filter(seat => input.seatIds.includes(seat.id));
  if (!seats.length || seats.length !== input.seatIds.length ||
    (input.billing !== undefined && input.billing !== "work" && input.billing !== "personal")) {
    throw new Error("Invalid review profile");
  }
  const gateway = seats.some(seat => seat.kind === "gateway") ? profileRoute("gateway", input.gatewayUrl) : undefined;
  const direct = seats.some(seat => seat.kind === "direct") ? profileRoute("direct", input.directUrl) : undefined;
  const fingerprints = new Map<string, string | undefined>();
  const launcher = (kind: CliKind) => {
    const pin = signedInReviewSeatPins[kind];
    const path = input[pin.command];
    if (path !== undefined && !fingerprints.has(path)) {
      try { fingerprints.set(path, reviewLauncherFingerprint(path)); }
      catch { fingerprints.set(path, undefined); }
    }
    return { pin, path, digest: path === undefined ? undefined : fingerprints.get(path) };
  };
  const codex = seats.some(seat => seat.kind === "codex") ? launcher("codex") : undefined;
  const sonnet = seats.some(seat => seat.kind === "sonnet") ? launcher("sonnet") : undefined;
  const conventions = seats.some(seat => seat.kind === "conventions") ? launcher("conventions") : undefined;
  const muse = seats.some(seat => seat.kind === "muse") ? launcher("muse") : undefined;
  const museContributorMode = input.museContributorMode === true;
  const workloadVersion = "review-panel-v1";
  const roster = [seats, input.billing ?? "work", gateway, direct, codex, sonnet, conventions,
    ...(muse ? [{ ...muse, contributorMode: museContributorMode }] : []),
    ...(input.claudeLogin ? [{ claudeLogin: input.claudeLogin }] : []),
    ...(input.codexLogin ? [{ codexLogin: input.codexLogin }] : [])];
  const rosterVersion = createHash("sha256").update(JSON.stringify(roster)).digest("hex");
  const complete = seats.every(seat => {
    switch (seat.kind) {
      case "gateway": return gateway !== undefined;
      case "direct": return direct !== undefined;
      case "codex": return codex?.digest !== undefined;
      case "sonnet": return sonnet?.digest !== undefined;
      case "conventions": return conventions?.digest !== undefined;
      case "muse": return muse?.digest !== undefined;
      // agy carries no launcher identity to measure.
      case "neon": return true;
    }
  });
  const identity = (resolved: ReturnType<typeof launcher> | undefined) =>
    resolved?.path !== undefined && resolved.digest !== undefined ? { path: resolved.path, digest: resolved.digest } : null;
  return { workloadVersion, rosterVersion, key: `${workloadVersion}:${rosterVersion}`,
    codex: identity(codex), sonnet: identity(sonnet), conventions: identity(conventions), muse: identity(muse), museContributorMode, complete };
}
