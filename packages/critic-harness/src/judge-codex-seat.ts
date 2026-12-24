import { writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { type CodexGatewayRoute } from "./seat-cli-profile.ts";
import { requireCodexJudgeRegistry } from "./judge-config.ts";
import { REVIEW_CODEX_FLOOR } from "@cairn/contract/fleet";
import { subscriptionJudgeIdentities } from "./judge-identity-node.ts";
import { captureOutput, captureProbe, childFailed, complete, isObject, nativeFile, parseUniqueObject, refused, requireNativeBinary,
  resolveNativeCommand, runSeatRound, ScoreRefusal, unavailable, type QualifiedRound, type SubscriptionWork } from "./judge-seat-launch.ts";
import { JudgeSeatFailure, requireSubscriptionTime } from "./judge-seat-supervisor.ts";
import { reviewLauncherFingerprint, verifyReviewLauncher } from "./review-launcher.ts";
import { type CliSeatCapture } from "./seat-cli-process.ts";
import { prepareCli, reviewCliQualification, reviewMachinePolicy, strippedCodexCatalog } from "./seat-cli-profile.ts";

/** This seat launches, claims and stamps judgments as this one identity. */
export const codexJudgeIdentity = subscriptionJudgeIdentities.JUDGE_CODEX;
const { model, effort } = codexJudgeIdentity;
const usageLimit = "Codex usage limit reached";
const catalogLimit = 2 * 1024 * 1024;

const text = { type: "string" };
/** The reply `parseModelJudgment` reads, stated so the model cannot answer in another shape. */
const answerSchema = JSON.stringify({ type: "object", additionalProperties: false,
  required: ["reasoning", "confidence", "producer", "subject"],
  properties: {
    reasoning: text, confidence: { type: "number" },
    producer: { anyOf: [{ type: "null" }, { type: "object", additionalProperties: false, required: ["kind", "cite"],
      properties: { kind: { type: "integer" }, cite: text } }] },
    subject: { type: "string", enum: ["product", "test", "doc", "convention"] },
  } });

export type NativeCodexLauncher = Readonly<{ command: string; registryPath: string }>;

const quietItems = new Set(["reasoning", "agent_message"]);
const itemEvents = new Set(["item.started", "item.updated", "item.completed"]);

function reachedLimit(event: Record<string, unknown>): boolean {
  const message = event.type === "turn.failed" && isObject(event.error) ? event.error.message : event.message;
  return (event.type === "error" || event.type === "turn.failed") && typeof message === "string" && /usage.?limit/iu.test(message);
}

/** Reads one score's event stream; anything but a single quiet turn with an answer is refused. */
export function captureCodexScore(named: () => void): CliSeatCapture {
  let turns = 0;
  let completed = false;
  let answer: string | undefined;
  let refusal: string | undefined;
  let limited = false;

  function requireModel(value: Record<string, unknown>): void {
    if (value.model === undefined) return;
    if (value.model !== model) throw new ScoreRefusal("another model answered");
    named();
  }

  function acceptItem(item: unknown, done: boolean): void {
    if (!isObject(item) || typeof item.type !== "string" || !quietItems.has(item.type)) throw new ScoreRefusal("unexpected item");
    requireModel(item);
    if (done && item.type === "agent_message") {
      if (typeof item.text !== "string") throw new ScoreRefusal("bad answer");
      answer = item.text;
    }
  }

  function accept(event: Record<string, unknown>): void {
    const { type } = event;
    requireModel(event);
    if (completed) throw new ScoreRefusal("an event followed the turn");
    if (type === "turn.started") {
      if (++turns > 1) throw new ScoreRefusal("a second turn started");
    } else if (type === "turn.completed" && turns === 1) {
      completed = true;
    } else if (typeof type === "string" && itemEvents.has(type) && turns === 1) {
      acceptItem(event.item, type === "item.completed");
    } else if (type !== "thread.started" || turns !== 0) {
      throw new ScoreRefusal(type === "error" || type === "turn.failed" ? "the turn failed" : "unexpected event");
    }
  }

  return {
    record(line) {
      try {
        const event = parseUniqueObject(line);
        if (reachedLimit(event)) limited = true;
        else accept(event);
      } catch (error) {
        refusal ??= refused(error instanceof ScoreRefusal ? error.label : "a line could not be read");
      }
    },
    finish({ code, droppedRow }) {
      if (limited) return { status: "unavailable", reason: usageLimit };
      if (code !== 0) return { status: "unavailable", reason: childFailed };
      const reason = refusal ?? (droppedRow ? refused("a row was dropped") : undefined);
      return reason === undefined && completed && answer !== undefined ? complete(answer)
        : { status: "no_output", reason: reason ?? refused("no result"), usage: null };
    },
  };
}

function requireCodexVersion(output: string): void {
  const { version, cliVersion } = reviewCliQualification("codex", output);
  if (version === "qualified") return;
  const found = cliVersion !== undefined && output === `codex-cli ${cliVersion}` ? cliVersion : "an unrecognized version";
  throw new JudgeSeatFailure("transport_failed", `Subscription judge needs Codex CLI ${REVIEW_CODEX_FLOOR} or later, found ${found}`);
}

export type CodexSeatLauncher = Readonly<{
  command: string;
  /** Arguments before the CLI's own; a script stand-in needs its path here. */
  prefix: readonly string[];
  check(): void;
  /** Stands in for the machine policy read; a test changes it between launches. */
  policy?: typeof reviewMachinePolicy;
}>;

/** Runs one round on an already checked program; the model request leaves through the given gateway route alone. */
export function withCodexSeat<Result>(work: SubscriptionWork, launcher: CodexSeatLauncher, gateway: CodexGatewayRoute, scores: number,
  diagnostic: (line: string) => void, scoreRound: QualifiedRound<Result>): Promise<Result> {
  requireSubscriptionTime(work, scores + 2);
  const { homedir } = userInfo();
  const { command, prefix } = launcher;
  let profile: ReturnType<typeof prepareCli> | undefined;
  let unnamedReported = false;
  return runSeatRound(work, scores, {
    command, prefix,
    check() {
      launcher.check();
      if ((launcher.policy ?? reviewMachinePolicy)("codex", homedir) !== "allowed") throw unavailable();
    },
    env(cwdPath) {
      profile = prepareCli("codex", command, "/usr/bin:/bin", cwdPath, homedir, cwdPath, cwdPath,
        false, undefined, [], false, undefined, undefined, gateway);
      // The panel's launch setup writes its review schema; a score answers in the judge's own shape.
      writeFileSync(join(cwdPath, "schema.json"), answerSchema, { mode: 0o600 });
      return profile.env;
    },
    async qualify(launch, cwdPath) {
      const probe = (start = work.now()) => (exitCode: number | null) =>
        work.onProbe?.({ probe: "version", exitCode, elapsedMs: work.now() - start });
      work.onPhase?.("version probe");
      requireCodexVersion(await launch(["--version"], captureProbe(probe())));
      work.onPhase?.("model catalog");
      const output = await launch(["debug", "models", "--bundled"], captureOutput(catalogLimit, () => {}));
      let catalog: string | undefined;
      try { catalog = strippedCodexCatalog(output, model); }
      catch (error) { throw new JudgeSeatFailure("transport_failed", `Codex listed no readable catalog (${(error as Error).name})`); }
      if (catalog === undefined) throw new JudgeSeatFailure("transport_failed", `Codex has no bundled catalog entry for ${model}`);
      writeFileSync(join(cwdPath, "models.json"), catalog, { mode: 0o600, flag: "wx" });
      const launched = profile!.review(model, effort, "").args;
      // Codex offers its question tool even with every feature off; this key is what removes it. The last argument reads stdin.
      const args = [...launched.slice(0, -1), "-c", "tools.experimental_request_user_input.enabled=false", "-"];
      return async prompt => {
        let named = false;
        const answer = await launch(args, captureCodexScore(() => { named = true; }), prompt);
        if (!named && !unnamedReported) {
          unnamedReported = true;
          diagnostic(`Codex named no model; the round is recorded as ${model}`);
        }
        return answer;
      };
    },
  }, scoreRound);
}

export async function withNativeCodexSeat<Result>(work: SubscriptionWork, input: NativeCodexLauncher, gateway: CodexGatewayRoute,
  scores: number, diagnostic: (line: string) => void, scoreRound: QualifiedRound<Result>): Promise<Result> {
  if (!Number.isSafeInteger(scores) || scores < 0) throw unavailable();
  if (process.platform !== "darwin" && process.platform !== "linux") throw unavailable();
  const { uid } = userInfo();
  // Resolved once, so every launch of a round runs one binary even if an update moves the link.
  const command = resolveNativeCommand(input.command);
  nativeFile(command, uid);
  nativeFile(input.registryPath, uid);
  requireNativeBinary(command);
  requireCodexJudgeRegistry(input.registryPath);
  const fingerprint = reviewLauncherFingerprint(command);
  return await withCodexSeat(work, { command, prefix: [], check() {
    if (!verifyReviewLauncher(command, fingerprint)) throw unavailable();
  } }, gateway, scores, diagnostic, scoreRound);
}
