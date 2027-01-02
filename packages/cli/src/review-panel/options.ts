import { isAbsolute, resolve } from "node:path";
import { parseArgs } from "node:util";
import { derivedSeatId, isRetiredPaidGeminiReview, parseReviewSeatId } from "@cairn/contract";
import type { ReviewRosterSettings } from "./settings.ts";
import { apiStageBudgetMs, fallbackReviewRoster, type ResolvedReviewRow, type ReviewPanelSeat } from "@cairn/critic-harness";
import type { PanelRunWrite } from "@cairn/contract/review-history-tools";
import type { PanelEnvelope } from "./panel-envelope.ts";

const windowsCredentialOwner = "cairn-review-credential-owner.cmd";

export const REVIEW_PANEL_USAGE = `usage: cairn review-panel --request-id <id> [options]
       cairn review-panel --mode approach --help
       cairn review-panel activate
       cairn review-panel model-settings [--json]
       cairn review-panel store <run-id>
       cairn review-panel record <run-id> --file <path> [--machine <id>]
       cairn review-panel calibrate --help
       cairn review-panel ship --help

First review, on macOS or Windows with Claude signed in:

  cairn review-panel activate
  cairn review-panel --request-id my-first-review

Run activate once on each computer. The reviewers get a standard brief.

  --request-id <id>                 Caller-chosen start ID: lowercase letters, digits, '.', '_' or '-',
                                    8 to 128 characters. A retry must use the same request and commit.

  --prompt-file <path>              Your own brief instead of the standard one. It must ask each reviewer to end
                                    with one line, VERDICT: SHIP or VERDICT: HOLD.
  --repo <path>                     Checkout under review (default: cwd)
  --target-branch <name>            Base branch (default: main)
  --base-remote <name>              Base remote (default: origin)
  --pr <number>                     Pull request number to store with the run
  --pr-repo <owner/name>            Pull request repository when different from --base-remote (requires --pr)
  --include <ids>                   Select caller-facing seat IDs
  --exclude <ids>                   Omit caller-facing seat IDs
  --panel auto                      Let the commit's risk level pick no panel, the quick or the full one, where the
                                    host's setting allows it; otherwise the full panel. Not with --include or --exclude
  --timeout-ms <number>             Review budget (default: 1200000)
  --expected-head <sha>             Start only at this exact commit with a clean checkout. A retry can return
                                    the saved result even if the checkout has moved or changed.
  --sidecar-dir <path>               Dedicated per-seat results directory (mode 0700)
  --leave-out <path>                Keep this changed file out of the patch (repeatable, taken literally);
                                    name both paths of a renamed file
  --codex-command <absolute path>    Signed-in Codex executable
  --disposition needs-rewrite       Requires --disposition-reason <text>
                                    and --surviving-requirements <text>
  --harness-path, --harness-runner   Accepted for callers using the previous runtime

Where one company alone is set up, a second model of it joins and votes:
Opus for Claude, gpt-6.1-terra for Codex, Gemini 4 Hydrogen (hydrogen-agy) for Gemini.

On Windows, gateway seats need a credential-owner handoff to run.
With the handoff, enabled gateway seats run by default and --include is optional.
Without the handoff, use --include to select a gateway seat explicitly. It still needs a handoff to run.
--include replaces the default selection. Examples of gateway seats (glm-5.4 / glm-5.3, qwen3.8,
  deepseek-v4.1-flash-1214, kimi-k3.1-pro, and opt-in minimax-m3.1-flash, ember1).
To pin a Windows CLI-only round without the gateway, pass --include codex-gpt-6.2-sol,sonnet,conventions,neon-agy with --timeout-ms up to 7200000.
Muse reviewers are opt-in on all platforms (Windows included).
With saved Settings, turn on Muse reviewers there before using --include.
Without saved Settings, use --include muse-ember-1.1 or --include musewonder-1.0.

Admitted runs print a versioned JSON result. panelStatus is passed when more than half of the voting seats gave a SHIP or HOLD:
enough reviewers answered, not that they approved. Each reviewer's verdict is in the result.
A seat that isn't set up on this machine is marked notSetUp and isn't counted.
When --panel auto skips a review, panelStatus is not-needed.
An answer without exactly one line VERDICT: SHIP or VERDICT: HOLD does not count.
Exit codes: 0 when the command succeeds (even if panelStatus is failed), 2 on failure or when no reviewer gave a verdict.

After the run, record what you decided about its findings:
  cairn review-panel record <run-id> --file decisions.json
The file is the whole list, and an empty one also has to be recorded:
  {"findings": [
     {"assessment": "accepted", "summary": "...", "severity": "high", "locations": ["src/a.ts:12"],
      "foundBy": "sonnet", "corroboratedBy": ["codex"], "critical": false, "touches": []},
     {"assessment": "false_positive", "summary": "...", "severity": "low", "foundBy": "codex", "reason": "..."}],
   "declinedHolds": [{"reviewer": "codex", "reason": "..."}], "pr": 12}
assessment is accepted, false_positive or hallucination. foundBy is a reviewer, or me for your own finding. touches: security, keys, money, concurrency, data-migration.
Record again to correct: what the file leaves out is gone, except pr, and open serious findings must stay or be declared wrong with a reason. --machine names another computer that ran it.
The answer gives the commit's count and what is still open.

Reviewers that need a key or a gateway:
For API seats on macOS and Linux, launch through the installed credential owner:
  cairn-review-credential-owner --gateway [--google <approved-google-base-url>] -- cairn review-panel ...
Gateway settings use YO_PROXY_URL and YO_PROXY_SECRET.
On Windows, launch through the credential owner to run enabled gateway reviewers by default:
  ${windowsCredentialOwner} --gateway [--google <approved-google-base-url>] -- <absolute-path-to-cairn.mjs> review-panel ...
Gemini 4 Neon through agy (neon-agy) runs by default, through this machine's Gemini gateway.`;

const cliStageBudget = (platform = process.platform) => platform === "win32" ? 7_200_000 : 2_147_483_647;
type LocalSelection = Readonly<{ platform?: NodeJS.Platform; gatewayHandoff?: boolean; onGatewaySkipped?: (id: string) => void }>;

function runsByDefaultHere(seat: ReviewPanelSeat, { platform = process.platform, gatewayHandoff }: LocalSelection): boolean {
  return platform !== "win32" || seat.kind !== "gateway" || gatewayHandoff === true;
}

const retired = new Set(["grok-4.7", "grok-4.7-gw", "deepseek-v4.1-flash", "deepseek-v4.1-flash-1017",
  "deepseek-v4.1-1017-gw", "kimi-k3", "kimik3", "kimik3-gw", "minimax-m3", "mimo-v2.6-pro-rl", "primalabs-ai/MiMo-V2.6-Pro-RL", "gemini-4-argon", "ergo-1.0"]);

function namedRows(roster: readonly ResolvedReviewRow[], id: string, callerFirst: boolean): readonly ResolvedReviewRow[] {
  const parsed = parseReviewSeatId(id, "review");
  const callers = roster.filter(row => row.seat.callerId === id);
  if (callerFirst && !id.startsWith("review.") && !retired.has(id) &&
    !(parsed?.kind === "reviewer" && parsed.model !== null && parsed.effort !== null && isRetiredPaidGeminiReview(parsed))) {
    const enabled = roster.filter(row => row.selection !== "off" && row.selection !== "paused" && (callers.includes(row) ||
      (parsed?.kind === "reviewer" && row.seat.kind !== "conventions" && row.provider === parsed.provider && row.seat.model === parsed.model)));
    if (enabled.length > 1) {
      const choices = enabled.map(row => row.provider === null ? row.seat.id : derivedSeatId("review", row.provider, row.seat.model, row.effort));
      throw new Error(`Reviewer ${id} is ambiguous. Use ${choices.join(", ")}`);
    }
    if (enabled.length === 1) return enabled;
  }
  if (callerFirst && callers.length) return callers;
  const exact = roster.find(row => row.seat.id === id);
  if (exact) return [exact];
  if (callers.length) return callers;
  if (retired.has(id)) return [];
  if (parsed?.kind === "reviewer") return roster.filter(row => row.seat.kind !== "conventions" && row.seat.model === parsed.model &&
    row.provider === parsed.provider && row.effort === parsed.effort);
  return roster.filter(row => row.names.includes(id));
}

function seatFilters(roster: readonly ResolvedReviewRow[], options: readonly string[] | undefined, name: "include" | "exclude"): Set<ResolvedReviewRow> {
  const filters = new Set<ResolvedReviewRow>();
  for (const id of options ?? []) {
    const matches = namedRows(roster, id, true);
    if (name === "include") {
      if (matches.every(row => row.selection === "off") && matches.length > 0) throw new Error(`Review seat ${id} is off`);
      if (matches.some(row => row.selection === "paused")) throw new Error(`Seat ${id} is paused; remove it from --include`);
    }
    if (!matches.length && !(name === "exclude" && retired.has(id))) {
      throw new Error(`Unknown or retired seat in --${name}: ${id || "(empty)"}`);
    }
    for (const row of matches) filters.add(row);
  }
  return filters;
}

export type ReviewCallerOptions = Omit<PanelOptions, "roster" | "seats" | "aloneSeats" | "excludedSecondSeats" | "panelChoice" | "settings">;

interface PanelOptions {
  readonly includeIds: readonly string[];
  readonly excludeIds: readonly string[];
  readonly repo: string;
  /** Absent for the standard brief. */
  readonly promptFile?: string;
  readonly requestId: string;
  readonly expectedHead?: string;
  readonly baseRemote: string;
  readonly targetBranch: string;
  readonly pr?: number;
  readonly prRepo?: string;
  readonly sidecarDir?: string;
  readonly codexCommand?: string;
  /** Sorted paths kept out of the patch; absent when none were named. */
  readonly leftOutPaths?: readonly string[];
  readonly timeoutMs: number;
  readonly legacyToolCapability: string;
  readonly roster: readonly ResolvedReviewRow[];
  readonly settings?: ReviewRosterSettings;
  readonly seats: readonly ReviewPanelSeat[];
  /** Join `seats` where their company is the only one set up; absent when --include chose. */
  readonly aloneSeats?: readonly ReviewPanelSeat[];
  /** Second models that --exclude took out, so that such a request has a name of its own. */
  readonly excludedSecondSeats?: readonly string[];
  /** The risk level picks the seats; `seats` holds the full panel until it has. */
  readonly panel?: "auto";
  /** What the level said, for the stored run. */
  readonly panelChoice?: PanelRunWrite["panelChoice"];
  readonly finalDisposition?: Required<Pick<PanelEnvelope, "disposition" | "dispositionReason" | "survivingRequirements">>;
}

export function requestIdOption(value: string | undefined): string {
  if (!value || !/^[a-z0-9][a-z0-9._-]{7,127}$/u.test(value)) throw new Error("--request-id must be 8 to 128 lowercase letters, digits, '.', '_' or '-'");
  return value;
}

export function reviewHeadOption(value: string | undefined): string {
  if (!value || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(value)) throw new Error("--expected-head must be a full lowercase commit SHA");
  return value;
}

function optionalReviewHead(value: string | undefined): { expectedHead?: string } {
  return value === undefined ? {} : { expectedHead: reviewHeadOption(value) };
}

function promptFileOption(value: string | undefined): { promptFile?: string } {
  if (value === undefined) return {};
  if (!value.trim()) throw new Error("--prompt-file is empty");
  return { promptFile: resolve(value) };
}

/** For the callers that must name their own brief. */
export function requiredPromptFile({ promptFile }: Pick<ReviewCallerOptions, "promptFile">): string {
  if (promptFile === undefined) throw new Error("--prompt-file is required");
  return promptFile;
}

function selectPanelSeats(roster: readonly ResolvedReviewRow[], include: ReadonlySet<ResolvedReviewRow>, exclude: ReadonlySet<ResolvedReviewRow>, local: LocalSelection) {
  const selected = roster.filter(row => !exclude.has(row) && row.selection !== "paused" && row.selection !== "off")
    .filter(row => {
      if (include.size > 0) return include.has(row);
      const { seat, selection } = row;
      if (selection !== "default") return false;
      if (runsByDefaultHere(seat, local)) return true;
      if (seat.kind === "gateway") local.onGatewaySkipped?.(seat.id);
      return false;
    });
  return selected.map(row => row.seat);
}

function secondSeatOptions(roster: readonly ResolvedReviewRow[], include: ReadonlySet<ResolvedReviewRow>, exclude: ReadonlySet<ResolvedReviewRow>, local: LocalSelection) {
  if (include.size > 0) return {};
  const alone = roster.filter(row => row.selection === "alone" && runsByDefaultHere(row.seat, local));
  const excluded = alone.filter(row => exclude.has(row)).map(row => row.seat.id);
  return { aloneSeats: alone.filter(row => !exclude.has(row)).map(row => row.seat), ...(excluded.length > 0 && { excludedSecondSeats: excluded }) };
}

function leftOutOption(values: readonly string[] | undefined): { leftOutPaths?: readonly string[] } {
  const paths = [...new Set(values)].sort();
  // An empty literal path covers every file.
  if (paths.includes("")) throw new Error("--leave-out is empty");
  // Git resolves these in the checkout but not in the bare repository a seat reads, after the round is used.
  if (paths.some(path => isAbsolute(path) || path.split(/[\\/]/u).some(part => part === "." || part === ".."))) {
    throw new Error("--leave-out takes a path from the repository root");
  }
  return paths.length ? { leftOutPaths: paths } : {};
}

function autoPanelOption(value: string | undefined, named: boolean): { panel?: "auto" } {
  if (value === undefined) return {};
  if (value !== "auto") throw new Error("--panel takes only auto");
  if (named) throw new Error("--panel auto cannot be combined with --include or --exclude");
  return { panel: value };
}

function pullRequestOption(pr: string | undefined, prRepo: string | undefined): { pr?: number; prRepo?: string } {
  if (pr === undefined) {
    if (prRepo !== undefined) throw new Error("--pr-repo requires --pr");
    return {};
  }
  if (!/^[1-9]\d{0,9}$/u.test(pr)) throw new Error("--pr must be the pull request's number");
  if (prRepo === undefined) return { pr: Number(pr) };
  const repository = prRepo.toLowerCase();
  if (!/^[a-z0-9-]+\/[a-z0-9_.-]+$/u.test(repository)) throw new Error("--pr-repo must be owner/name");
  return { pr: Number(pr), prRepo: repository };
}

/** The named seats, for a quick panel, or why this machine can't run them. */
export function quickPanelSeats(ids: readonly string[], roster: readonly ResolvedReviewRow[] = fallbackReviewRoster, local: LocalSelection = {}): readonly ReviewPanelSeat[] | string {
  const seats: ReviewPanelSeat[] = [];
  for (const id of ids) {
    const [row, ...other] = namedRows(roster, id, false);
    if (!row || other.length || row.selection === "off") return `quick reviewer ${id} does not run here`;
    if (row.selection === "explicit") return `quick reviewer ${id} is opt-in`;
    if (!runsByDefaultHere(row.seat, local)) return `quick reviewer ${id} does not run here`;
    if (row.selection === "paused") return `quick reviewer ${id} is paused`;
    seats.push(row.seat);
  }
  return seats;
}

export function parseReviewCallerOptions(args: string[]): ReviewCallerOptions | "help" {
  const { values } = parseArgs({ args, options: {
    "prompt-file": { type: "string" }, "target-branch": { type: "string", default: "main" },
    "base-remote": { type: "string", default: "origin" }, repo: { type: "string" },
    "harness-path": { type: "string" }, "harness-runner": { type: "string" }, "codex-command": { type: "string" },
    "leave-out": { type: "string", multiple: true }, panel: { type: "string" },
    "timeout-ms": { type: "string" }, "sidecar-dir": { type: "string" },
    // Keep the installed launcher's value for request replay.
    "tool-capability": { type: "string", default: "undetermined" }, disposition: { type: "string" },
    "disposition-reason": { type: "string" }, "surviving-requirements": { type: "string" },
    include: { type: "string", multiple: true }, exclude: { type: "string", multiple: true },
    pr: { type: "string" }, "pr-repo": { type: "string" },
    "request-id": { type: "string" }, "expected-head": { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) return "help";
  const leftOutPaths = leftOutOption(values["leave-out"]);
  const promptFile = promptFileOption(values["prompt-file"]);
  const requestId = requestIdOption(values["request-id"]);
  const pullRequest = pullRequestOption(values.pr, values["pr-repo"]);
  const auto = autoPanelOption(values.panel, values.include !== undefined || values.exclude !== undefined);
  const timeout = values["timeout-ms"];
  const timeoutMs = timeout === undefined ? apiStageBudgetMs : Number(timeout);
  const maxTimeoutMs = Math.max(apiStageBudgetMs, cliStageBudget());
  if ((timeout !== undefined && !/^\d+$/u.test(timeout)) || timeoutMs < 1 || timeoutMs > maxTimeoutMs) {
    throw new Error(`--timeout-ms must be between 1 and ${maxTimeoutMs}`);
  }
  const disposition = values.disposition;
  const dispositionReason = values["disposition-reason"]?.trim();
  const survivingRequirements = values["surviving-requirements"]?.trim();
  let finalDisposition: PanelOptions["finalDisposition"];
  if (disposition !== undefined || dispositionReason !== undefined || survivingRequirements !== undefined) {
    if (disposition !== "needs-rewrite" || !dispositionReason || !survivingRequirements) {
      throw new Error("Expected needs-rewrite, a disposition reason, and surviving requirements");
    }
    finalDisposition = { disposition, dispositionReason, survivingRequirements };
  }
  if (values["sidecar-dir"] !== undefined && !values["sidecar-dir"].trim()) throw new Error("--sidecar-dir is empty");
  const codexCommand = values["codex-command"];
  if (codexCommand !== undefined && !isAbsolute(codexCommand)) throw new Error("--codex-command must be absolute");
  const targetBranch = values["target-branch"].trim();
  const baseRemote = values["base-remote"].trim();
  if (!targetBranch || !baseRemote || /\s/u.test(targetBranch + baseRemote)) throw new Error("Expected a base remote and target branch");
  return {
    ...promptFile, requestId, repo: resolve(values.repo ?? "."), timeoutMs,
    includeIds: selectorIds(values.include), excludeIds: selectorIds(values.exclude),
    legacyToolCapability: values["tool-capability"],
    ...auto,
    targetBranch, baseRemote, ...pullRequest,
    ...optionalReviewHead(values["expected-head"]),
    ...(values["sidecar-dir"] !== undefined ? { sidecarDir: resolve(values["sidecar-dir"]) } : {}),
    ...(codexCommand !== undefined ? { codexCommand } : {}),
    ...leftOutPaths,
    ...(finalDisposition ? { finalDisposition } : {}),
  };
}

function selectorIds(values: readonly string[] | undefined): string[] {
  return [...new Set(values?.flatMap(option => option.split(",").map(value => value.trim())))].sort();
}

export function reviewTimeoutRefusal(seats: readonly ReviewPanelSeat[], timeoutMs: number, platform = process.platform): string | undefined {
  const maxTimeoutMs = seats.some(seat => seat.transport === "agentic-harness") ? apiStageBudgetMs : cliStageBudget(platform);
  return timeoutMs > maxTimeoutMs ? `--timeout-ms must be between 1 and ${maxTimeoutMs}` : undefined;
}

export function selectReviewPanel(caller: ReviewCallerOptions, roster: readonly ResolvedReviewRow[] = fallbackReviewRoster, local: LocalSelection = {}): PanelOptions {
  const include = seatFilters(roster, caller.includeIds, "include");
  const exclude = seatFilters(roster, caller.excludeIds, "exclude");
  const seats = selectPanelSeats(roster, include, exclude, local);
  if (!seats.length) throw new Error("Review panel selection is empty");
  const refusal = caller.panel === "auto" ? undefined : reviewTimeoutRefusal(seats, caller.timeoutMs, local.platform);
  if (refusal !== undefined) throw new Error(refusal);
  return { ...caller, roster, seats, ...secondSeatOptions(roster, include, exclude, local) };
}

export function parseReviewPanelOptions(args: string[], roster: readonly ResolvedReviewRow[] = fallbackReviewRoster): PanelOptions | "help" {
  const caller = parseReviewCallerOptions(args);
  return caller === "help" ? caller : selectReviewPanel(caller, roster);
}
