import { createHash } from "node:crypto";
import { GEMINI_HELIUM_MODEL, defaultReviewModelSettings, isRetiredPaidGeminiReview, parseReviewSeatId, reviewConventionsIdentity, reviewSeatIdentity, type ReviewModelSettings } from "@cairn/contract";
import { deepseekReviewModelId, emberReviewModelId, gatewayAnswerTokenLimit, geminiReviewAnswerTokenLimit, glmReviewModelId, kimiReviewModelId, minimaxReviewModelId,
  museEmberReviewSeatId, museReviewSeatId, qwenReviewModelId, type ReviewCompany, type ReviewPool } from "@cairn/contract/review-panel";
import { credentialEndpoint } from "../seat-credential.ts";
import { neonReviewEffort } from "../seat-neon.ts";
import { signedInReviewSeatPins, type SignedInReviewSeatInput } from "../seat-signed-in.ts";
import { reviewLauncherFingerprint } from "../review-launcher.ts";

type SeatIdentity = { readonly id: string; readonly displayName: string; readonly model: string;
  readonly metered: boolean; readonly transport: "agentic-harness" | "cli"; readonly voteWeight?: 0;
  /** Joins the default choice only where no reviewer of another company is set up, and votes there. */
  readonly whenAlone?: true;
  readonly unavailableReason?: string };
type CliKind = SignedInReviewSeatInput["kind"];
type ApiRoute = "gateway" | "direct";
// A null pool is a seat whose account is none of the listed ones, so no pool is reported as charged.
export type ReviewPanelSeat = SeatIdentity & { readonly callerId: string } & (
  // Codex is its own member so a lookup by that kind keeps a pool that is never null.
  | { readonly kind: "codex"; readonly pool: ReviewPool; readonly effort: string }
  | { readonly kind: Exclude<CliKind, "codex">; readonly pool: ReviewPool; readonly effort: string }
  | { readonly kind: "neon"; readonly pool: null; readonly effort?: string }
  | { readonly kind: ApiRoute | "gemini"; readonly pool: ReviewPool | null; readonly provider: string; readonly effort: string; readonly tokens: number;
      readonly temperature?: number | "omit" }
);

export type ReviewSeatDisplayNameInput = Readonly<{
  readonly model: string;
  readonly effort?: string;
  readonly qualifier?: "gateway" | "conventions" | "agy";
}>;

/** The ledger label for a seat: its exact model ID, then effort and route or role qualifier when present. */
export function formatReviewSeatDisplayName({ model, effort, qualifier }: ReviewSeatDisplayNameInput): string {
  const detail = [effort, qualifier].filter((part): part is string => part !== undefined);
  return detail.length ? `${model} (${detail.join(", ")})` : model;
}

function cli(id: string, kind: CliKind, pool: ReviewPool,
  extra: Partial<Pick<SeatIdentity, "model" | "voteWeight" | "whenAlone"> & { effort: string; callerId: string }> = {}): ReviewPanelSeat {
  const pin = signedInReviewSeatPins[kind];
  const model = extra.model ?? pin.model;
  const effort = extra.effort ?? pin.effort;
  const displayName = formatReviewSeatDisplayName({ model, effort,
    ...(kind === "conventions" ? { qualifier: "conventions" as const } : {}) });
  return { id, callerId: id, displayName, kind, pool, transport: "cli", metered: false, model, effort, ...extra };
}

function api(id: string, callerId: string, route: {
  provider: string; model: string; effort: string; temperature?: number | "omit"; voteWeight?: 0;
} & ({ kind: "gateway"; unavailableReason?: string } | { kind: "direct" | "gemini"; tokens: number })): ReviewPanelSeat {
  const displayName = formatReviewSeatDisplayName({ model: route.model, effort: route.effort,
    ...(route.kind === "gateway" ? { qualifier: "gateway" as const } : {}) });
  return { id, callerId, displayName, ...route, transport: "agentic-harness", metered: true,
    tokens: route.kind === "gateway" ? gatewayAnswerTokenLimit : route.tokens,
    pool: route.kind === "gateway" ? "gateway-budget" : route.kind === "direct" ? "dollars" : null };
}

function neon(id: string, model: string, extra: Pick<SeatIdentity, "whenAlone"> = {}): ReviewPanelSeat {
  const displayName = formatReviewSeatDisplayName({ model, effort: neonReviewEffort, qualifier: "agy" });
  return { id, callerId: id, displayName, model, kind: "neon", transport: "cli", pool: null, metered: false, ...extra };
}

export const reviewPanelRoster: readonly ReviewPanelSeat[] = [
  cli("codex-gpt-6.2-sol", "codex", "codex-cap"),
  // Where another company is set up it is named only, outside the majority.
  cli("codex-gpt-6.1-terra", "codex", "codex-cap",
    { model: "gpt-6.1-terra", voteWeight: 0, whenAlone: true }),
  api("gemini-4-neon", "gemini-4-neon",
    { kind: "direct", provider: "gemini", model: "gemini-4-neon", effort: "xhigh", tokens: geminiReviewAnswerTokenLimit }),
  // Installed launchers match the caller name "glm-5.3" against this list, so it outlives the model.
  api("glm-gw", "glm-5.3",
    { kind: "gateway", provider: "glm", model: glmReviewModelId, effort: "high" }),
  cli("sonnet", "sonnet", "claude-cap"),
  cli("opus", "sonnet", "claude-cap", { model: "claude-opus-5-6", whenAlone: true }),
  cli(museReviewSeatId, "muse", "muse-cap"),
  cli(museEmberReviewSeatId, "muse", "muse-cap", { model: museEmberReviewSeatId, effort: "max" }),
  // At temperature 0 its thinking repeats itself until the token limit, and no review comes.
  api("deepseek-v4.1-flash-1214-gw", deepseekReviewModelId,
    { kind: "gateway", provider: "deepseek", model: deepseekReviewModelId, effort: "high", temperature: 1 }),
  api("kimi-k3.1-pro-gw", kimiReviewModelId,
    { kind: "gateway", provider: "kimi", model: kimiReviewModelId, effort: "high", temperature: 1 }),
  api("minimax-m3.1-flash-gw", minimaxReviewModelId,
    { kind: "gateway", provider: "minimax", model: minimaxReviewModelId, effort: "high", temperature: 1 }),
  api("ember1-gw", "ember1",
    { kind: "gateway", provider: "ember1", model: emberReviewModelId, effort: "high", temperature: 1 }),
  api("qwen3.8-gw", "qwen3.8",
    { kind: "gateway", provider: "qwen", model: qwenReviewModelId, effort: "default" }),
  cli(reviewConventionsIdentity.id, "conventions", reviewConventionsIdentity.pool),
  neon("neon-agy", "gemini-4-neon"),
  neon("hydrogen-agy", GEMINI_HELIUM_MODEL, { whenAlone: true }),
];

/** Seats that run only when a caller names them; adding an ID here takes it out of the full panel. */
export const optInReviewSeatIds: ReadonlySet<string> = new Set(["ember1-gw", "minimax-m3.1-flash-gw", museReviewSeatId, museEmberReviewSeatId]);

/** Review and approach seats the operator has paused: out of the defaults and refused by name. Empty the list to bring them back. */
export const pausedSeatIds: readonly string[] = ["gemini-4-neon"];

/** Throws before any seat starts when a caller names a paused seat. */
export function refusePausedSeats(requested: Iterable<string>, paused: readonly string[] = pausedSeatIds): void {
  for (const id of requested) if (paused.includes(id)) throw new Error(`Seat ${id} is paused; remove it from --include`);
}

export type ResolvedReviewRow = Readonly<{
  seat: ReviewPanelSeat;
  selection: "default" | "alone" | "explicit" | "off" | "paused";
  company: ReviewCompany | undefined;
  provider: ReviewModelSettings["full"][number]["provider"] | null;
  effort: string;
  names: readonly string[];
}>;

function resolvedRow(seat: ReviewPanelSeat, selection: ResolvedReviewRow["selection"], modelNames = false): ResolvedReviewRow {
  const parsed = parseReviewSeatId(seat.id, "review");
  const names = [seat.id, seat.callerId, ...(modelNames ? [seat.model] : [])];
  return { seat, selection, company: seat.unavailableReason === undefined ? parsed?.company : undefined, provider: parsed?.provider ?? null,
    effort: seat.effort ?? neonReviewEffort, names };
}

export const fallbackReviewRoster = reviewPanelRoster.map(seat => resolvedRow(seat,
  pausedSeatIds.includes(seat.callerId) ? "paused" : optInReviewSeatIds.has(seat.id) ? "explicit" : seat.whenAlone ? "alone" : "default",
  seat.kind === "gateway"));

const gatewayProviders: Partial<Record<ReviewCompany, string>> = {
  zhipu: "glm", deepseek: "deepseek", moonshot: "kimi", minimax: "minimax", ember: "ember1", alibaba: "qwen",
  xai: "grok", xiaomi: "mimo", openai: "codex", anthropic: "claude", meta: "muse",
};

function resolvePinnedReviewRow({ model, effort, provider }: ReviewModelSettings["full"][number], id: string, selection: ResolvedReviewRow["selection"]) {
  const seat = reviewPanelRoster.find(candidate => !pausedSeatIds.includes(candidate.id) && candidate.model === model &&
    candidate.kind !== "conventions" && parseReviewSeatId(candidate.id, "review")?.provider === provider);
  if (seat === undefined) return undefined;
  if (seat.id === id) return resolvedRow(seat, selection, seat.kind === "gateway");
  const qualifier = seat.kind === "neon" ? "agy" : seat.kind === "gateway" ? "gateway" : undefined;
  const displayName = formatReviewSeatDisplayName({ model, effort, ...(qualifier && { qualifier }) });
  return resolvedRow({ ...seat, id, effort, displayName }, selection, seat.kind === "gateway");
}

export function resolveReviewRoster(rows: ReviewModelSettings["full"], conventions: ReviewModelSettings["conventions"]): readonly ResolvedReviewRow[] {
  const resolved = rows.map(row => {
    const { model, effort, provider, on } = row;
    const identity = reviewSeatIdentity("review", provider, model, effort);
    const { id, callerName, temperature, whenAlone } = identity;
    const paused = isRetiredPaidGeminiReview(row);
    const selection = paused ? "paused" : !on ? "off" : whenAlone ? "alone" : "default";
    const pinned = paused ? undefined : resolvePinnedReviewRow(row, id, selection);
    if (pinned !== undefined) return pinned;
    const alone = whenAlone ? { whenAlone: true as const } : {};
    const choices = { model, effort, callerId: callerName, ...alone };
    let seat: ReviewPanelSeat;
    switch (provider) {
      case "codex": seat = cli(id, "codex", "codex-cap", choices); break;
      case "claude": seat = cli(id, "sonnet", "claude-cap", choices); break;
      case "muse": seat = cli(id, "muse", "muse-cap", choices); break;
      case "gemini": seat = { ...api(id, callerName, { kind: "gemini", provider, model, effort, tokens: geminiReviewAnswerTokenLimit }), ...alone }; break;
      case "gateway": {
        const route = identity.company === undefined ? undefined : gatewayProviders[identity.company];
        seat = { ...api(id, callerName, { kind: "gateway", provider: route ?? provider, model, effort,
          ...(temperature === undefined ? {} : { temperature }),
          ...(route === undefined && { unavailableReason: `No review gateway route for ${model}` }) }), ...alone };
        break;
      }
    }
    return resolvedRow(seat, selection);
  });
  const { id, callerName, pool } = reviewConventionsIdentity;
  const firstAgy = resolved.findIndex(row => row.seat.kind === "neon");
  resolved.splice(firstAgy < 0 ? resolved.length : firstAgy, 0,
    resolvedRow(cli(id, "conventions", pool, { ...conventions, callerId: callerName }), "default"));
  return resolved;
}

export const enabledReviewSeats = (roster: readonly ResolvedReviewRow[]) =>
  roster.flatMap(({ seat, selection }) => selection === "default" || selection === "alone" ? [seat] : []);

const defaults = defaultReviewModelSettings();
export const defaultReviewFastSeatIds = enabledReviewSeats(resolveReviewRoster(defaults.fast, defaults.conventions)).map(seat => seat.id);

// These are the displayName strings from origin/main before PR #1672 introduced formatReviewSeatDisplayName in 2d1b7b37. They are used only to read calibrations saved before the upgrade and are never displayed.
const LEGACY_CALIBRATION_DISPLAY_NAMES: Readonly<Partial<Record<string, string>>> = {
  "codex-gpt-6.2-sol": "Codex exec review (gpt-6.2-sol)",
  "codex-gpt-6.1-terra": "Codex exec review (gpt-6.1-terra)",
  "gemini-4-neon": "Gemini 4 Neon",
  "glm-gw": "GLM-5.4 (gateway)",
  sonnet: "Sonnet",
  opus: "Opus",
  [museReviewSeatId]: "Muse Wonder 1.0",
  [museEmberReviewSeatId]: "Muse Ember 1.1",
  "deepseek-v4.1-flash-1214-gw": "DeepSeek V4.1 Flash 1214 (gateway)",
  "kimi-k3.1-pro-gw": "Kimi K3.1 Pro (gateway)",
  "minimax-m3.1-flash-gw": "MiniMax M3.1 Flash (gateway)",
  "ember1-gw": "Ember-1 (gateway)",
  "qwen3.8-gw": "Qwen 3.8 (gateway)",
  conventions: "Conventions (adherence)",
  "neon-agy": "Gemini 4 Neon (agy)",
  "hydrogen-agy": "Gemini 4 Hydrogen (agy)",
};

const legacyCalibrationKeys = new Map<string, string>();

export function legacyReviewProfileKey(key: string): string | undefined {
  return legacyCalibrationKeys.get(key);
}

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

export function reviewPanelProfile(input: ReviewProfileInput, roster: readonly ReviewPanelSeat[] = reviewPanelRoster) {
  const chosen = new Set(input.seatIds);
  const seats = roster.filter(seat => chosen.has(seat.id));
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
  // Keep saved calibrations when only a seat label changes.
  const workloadSeats = seats.map(({ displayName, ...workload }) => {
    void displayName;
    return workload;
  });
  const workload = [input.billing ?? "work", gateway, direct, codex, sonnet, conventions,
    ...(muse ? [{ ...muse, contributorMode: museContributorMode }] : []),
    ...(input.claudeLogin ? [{ claudeLogin: input.claudeLogin }] : []),
    ...(input.codexLogin ? [{ codexLogin: input.codexLogin }] : [])];
  const rosterHash = (roster: readonly unknown[]) => createHash("sha256").update(JSON.stringify([roster, ...workload])).digest("hex");
  const rosterVersion = rosterHash(workloadSeats);
  const key = `${workloadVersion}:${rosterVersion}`;
  let legacyKey: string | undefined;
  if (workloadSeats.every(seat => Object.hasOwn(LEGACY_CALIBRATION_DISPLAY_NAMES, seat.id))) {
    // JSON hashing depends on the position of displayName in the old seat objects.
    const legacySeats = workloadSeats.map(({ id, callerId, ...seat }) =>
      ({ id, callerId, displayName: LEGACY_CALIBRATION_DISPLAY_NAMES[id], ...seat }));
    legacyKey = `${workloadVersion}:${rosterHash(legacySeats)}`;
    legacyCalibrationKeys.set(key, legacyKey);
  }
  const complete = seats.every(seat => {
    switch (seat.kind) {
      case "gateway": return gateway !== undefined;
      case "direct": return direct !== undefined;
      case "gemini": return false;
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
  return { workloadVersion, rosterVersion, key, legacyKey,
    codex: identity(codex), sonnet: identity(sonnet), conventions: identity(conventions), muse: identity(muse), museContributorMode, complete };
}
