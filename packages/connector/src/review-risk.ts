import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { REVIEW_MODEL_SETTINGS_FILE_NAME, reviewModelSettingsFileSchema } from "@cairn/contract";
import { GITHUB_API_ORIGIN } from "@cairn/contract/config";
import { defaultReviewFastSeatIds, enabledReviewSeats, resolveReviewRoster } from "@cairn/critic-harness";
import type { GitHubTokenResult } from "@cairn/contract/fleet";
import type { MergeReview, RiskReadInput, RoundRisk } from "@cairn/contract/review-history-tools";
import type { openReviewHistory } from "@cairn/review-store";
import type { ReviewRoundInput } from "@cairn/review-store/round";
import type { DecideInput, ReviewDecision, RiskAnswerKey, RoundHistory, StoredRiskAnswer } from "@cairn/review-store/risk";

const BUDGET_MS = 10_000;
const AT_ONCE = 2;
const MAX_WAITING = 100;
// A report retries this many at a time, so a day of failures asks GitHub in small parts.
const RETRY_AT_ONCE = 25;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 60_000;
// Trees and blobs are asked for by object ID, so an answer never changes. One tree can be over a megabyte.
export const KEPT = { trees: 4, blobs: 200 } as const;
const fixedObject = /\/git\/(trees|blobs)\/[0-9a-f]{40}(\?|$)/u;
const NOTE = "recording only, this is no permission to skip a panel";
const PICKS_NOTE = "cairn review-panel --panel auto picks its panel by this; nothing else may skip one";

type Reader = Pick<ReturnType<typeof openReviewHistory>, "readRiskAnswer" | "readRiskAnswers" | "earliestRoundTime" | "readTransaction">;

export type ReviewRiskOptions = Readonly<{
  /** Each call opens the store, runs and closes it. */
  read: <Result>(run: (reader: Reader) => Result) => Result;
  write: (answer: StoredRiskAnswer) => void;
  /** The host's switch: whether the level picks the panel of `--panel auto`. */
  picksPanel?: boolean;
  settingsDirectory?: string;
  requestToken: (owner: string, signal: AbortSignal) => Promise<GitHubTokenResult>;
  report: (message: string, cause: unknown) => void;
  fetch?: typeof fetch;
  now?: () => Date;
  load?: () => Promise<typeof import("@cairn/review-store/risk")>;
  /** Aborts the signal after the time; `clear` drops the timer. */
  deadline?: (milliseconds: number) => Readonly<{ signal: AbortSignal; clear: () => void }>;
}>;

type Question = Readonly<{
  key: RiskAnswerKey;
  base: string;
  baseCommit?: string | undefined;
  pr: number | undefined;
  askedBy: StoredRiskAnswer["askedBy"];
  /** The round named no commit, so the pull request's head stands for it. */
  fromHead?: boolean;
  reportRetry?: true;
}>;

function timer(milliseconds: number) {
  const controller = new AbortController();
  const handle = setTimeout(() => controller.abort(new Error("Risk calculation ran out of time")), milliseconds);
  return { signal: controller.signal, clear: () => clearTimeout(handle) };
}

// A request that ignores its signal must not keep the calculation's place.
function untilAborted<Value>(work: Promise<Value>, signal: AbortSignal): Promise<Value> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason as Error);
    if (signal.aborted) return abort();
    signal.addEventListener("abort", abort, { once: true });
    void work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

const commitIn = (target: string) => /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/iu.exec(target)?.[0].toLowerCase();
const fullCommit = (target: string) => /(?:^|@)([0-9a-f]{40})$/iu.exec(target)?.[1]?.toLowerCase();

async function presentHead(request: (endpoint: string) => Promise<unknown>, repository: string, pr: number): Promise<string | undefined> {
  const { head } = await request(`repos/${repository}/pulls/${pr}`) as { head?: { sha?: unknown } };
  return typeof head?.sha === "string" ? fullCommit(head.sha) : undefined;
}

async function readFastSeatIds({ settingsDirectory, report }: ReviewRiskOptions) {
  if (settingsDirectory === undefined) return defaultReviewFastSeatIds;
  try {
    const file = join(settingsDirectory, REVIEW_MODEL_SETTINGS_FILE_NAME);
    const { document } = reviewModelSettingsFileSchema.parse(JSON.parse(await readFile(file, "utf8")));
    return document === null ? defaultReviewFastSeatIds : enabledReviewSeats(resolveReviewRoster(document.fast, document.conventions)).map(seat => seat.id);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return defaultReviewFastSeatIds;
    report("Fast review settings could not be read", error instanceof Error ? error.name : "Unknown error");
    return undefined;
  }
}

export async function createReviewRisk(options: ReviewRiskOptions) {
  const { assessReview, botRound, riskCausePasses, RISK_RULES, SCORE_VERSION } = await (options.load ?? (() => import("@cairn/review-store/risk")))();
  const now = options.now ?? (() => new Date());
  const picksPanel = options.picksPanel === true;
  const said = { picksPanel, note: picksPanel ? PICKS_NOTE : NOTE };
  const waiting = new Map<string, Question>();
  const running = new Set<string>();
  const closing = new AbortController();

  const keyOf = (repository: string, commit: string): RiskAnswerKey =>
    ({ repository: repository.toLowerCase(), commit, scoreVersion: SCORE_VERSION, rulesVersion: RISK_RULES.version });

  const kept = { trees: new Map<string, unknown>(), blobs: new Map<string, unknown>() };
  const keep = (endpoint: string, answer: unknown) => {
    const kind = fixedObject.exec(endpoint)?.[1] as keyof typeof KEPT | undefined;
    if (kind === undefined) return answer;
    if (kept[kind].size >= KEPT[kind]) kept[kind].delete(kept[kind].keys().next().value!);
    kept[kind].set(endpoint, answer);
    return answer;
  };

  function github(repository: string, signal: AbortSignal) {
    const owner = repository.split("/")[0]!;
    let token: Promise<GitHubTokenResult> | undefined;
    return async (endpoint: string): Promise<unknown> => {
      const held = kept.trees.has(endpoint) ? kept.trees : kept.blobs;
      if (held.has(endpoint)) return held.get(endpoint);
      const access = await untilAborted(token ??= options.requestToken(owner, signal), signal);
      if (access.kind !== "available") throw new Error(`No GitHub token for ${owner}: ${access.kind}`);
      const response = await untilAborted((options.fetch ?? fetch)(`${GITHUB_API_ORIGIN}/${endpoint}`, {
        signal, redirect: "error",
        headers: { accept: "application/vnd.github+json", authorization: `Bearer ${access.token}`, "user-agent": "cairn" },
      }), signal);
      // A 403 that is a rate limit passes; any other one is a refusal.
      const limited = response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after"));
      if (!response.ok) throw new Error(`GitHub answered ${response.status}${limited ? " (rate limit)" : ""}`);
      return keep(endpoint, await untilAborted(response.json(), signal));
    };
  }

  async function calculate(question: Question): Promise<void> {
    const { key } = question;
    const limit = (options.deadline ?? timer)(BUDGET_MS);
    const done = new AbortController();
    const signal = AbortSignal.any([limit.signal, closing.signal, done.signal]);
    try {
      const stored = options.read((reader) => reader.readRiskAnswer(key));
      if (!canCalculate(stored, key.scope !== undefined, question.reportRetry)) return;
      // An unread row is tried again with its own cut-off, so later rounds never count. The caller names none.
      const at = stored?.cutOff ?? options.read((reader) => reader.earliestRoundTime(key.commit)) ?? now().toISOString();
      const base = stored?.base ?? question.base;
      const pr = stored?.pr ?? question.pr;
      const askedBy = stored?.askedBy ?? question.askedBy;
      const baseCommit = question.baseCommit ?? stored?.answer.baseCommit;
      const history: RoundHistory = { readTransaction: (run) => options.read((reader) => reader.readTransaction(run)) };
      const request = github(key.repository, signal);
      const read = (headSha: string) => assessReview({ repository: key.repository, pr, base: base || undefined, baseCommit, headSha, at,
        mergeBase: key.scope?.mergeBase }, request, history);
      let answer = await read(key.commit);
      // A commit GitHub no longer has is judged at the pull request's present head, and the answer says so.
      const gone = key.scope === undefined && answer.missing !== undefined && pr !== undefined && answer.causes.some((cause) => /GitHub answered (404|422)/u.test(String(cause)));
      // A head that is the asked commit is not read twice. A head that can't be read is the cause kept.
      let head: string | undefined;
      if (gone) {
        try {
          const present = await presentHead(request, key.repository, pr);
          if (present !== key.commit) head = present;
        } catch (cause) {
          options.report("The pull request's head was not read", cause);
          answer = { ...answer, causes: [cause] };
        }
      }
      const fromHead = question.fromHead === true || stored?.answer.fromHead === true || head !== undefined;
      if (head !== undefined) answer = await read(head);
      if (closing.signal.aborted) return;
      const level = answer.level === "could-not-decide" ? null : answer.level;
      const input = answer.reasons.find((reason) => reason.startsWith("unread-") || (reason.startsWith("map-") && reason !== "map-changed"));
      const attempts = (stored?.answer.attempts ?? 0) + 1;
      const answeredAt = now();
      const retry = level === null && key.scope !== undefined && canRetry(answer.causes, fromHead, attempts);
      options.write({
        // A number GitHub didn't name is dropped. Where nothing was read it stays, to be checked on the retry.
        ...key, base, mergeBase: key.scope?.mergeBase ?? answer.mergeBaseSha ?? null,
        pr: key.scope?.pr ?? (answer.missing ? pr : answer.pr) ?? null, cutOff: at, askedBy,
        answeredAt: answeredAt.toISOString(), level,
        answer: {
          reasons: answer.reasons, ...(answer.score === undefined ? {} : { score: answer.score, facts: answer.facts }),
          places: answer.places.map(({ path, kind, reason }) => ({ path, kind, reason })),
          ...(baseCommit && { baseCommit }), ...(fromHead && { fromHead: true as const }),
          ...(level === null && input !== undefined ? { input } : {}), causes: answer.causes.map(String),
          ...(key.scope !== undefined && { attempts }),
          ...(retry && { retryAt: new Date(answeredAt.getTime() + RETRY_DELAY_MS * attempts).toISOString() }),
        },
      });
    } finally {
      // A failed request leaves others running.
      done.abort();
      limit.clear();
    }
  }

  function canRetry(causes: readonly unknown[], fromHead: boolean, attempts: number): boolean {
    return attempts < MAX_ATTEMPTS && (fromHead || riskCausePasses(causes.map(String)));
  }

  function canCalculate(stored: StoredRiskAnswer | undefined, exact: boolean, reportRetry = false): boolean {
    if (stored === undefined) return true;
    if (!exact) return stored.level === null;
    return reportRetry ? reportRetryDue(stored) : stored.answer.retryAt !== undefined && stored.answer.retryAt <= now().toISOString();
  }

  function reportRetryDue(stored: StoredRiskAnswer | undefined): boolean {
    return stored?.level === null && riskCausePasses(stored.answer.causes) &&
      (stored.scope === undefined || (stored.answer.attempts ?? 0) >= MAX_ATTEMPTS &&
        now().getTime() - Date.parse(stored.answeredAt) >= RETRY_DELAY_MS * MAX_ATTEMPTS);
  }

  function pump(): void {
    for (const [id, question] of waiting) {
      if (running.size >= AT_ONCE) return;
      if (running.has(id)) continue;
      waiting.delete(id);
      running.add(id);
      void calculate(question)
        .catch((cause: unknown) => options.report("Risk answer was not calculated", cause))
        .finally(() => {
          running.delete(id);
          pump();
        });
    }
  }

  // Started on the next turn, so the caller's reply is sent first.
  function start(question: Question): void {
    const id = JSON.stringify(question.key);
    if (closing.signal.aborted || running.has(id) || waiting.has(id)) return;
    if (waiting.size >= MAX_WAITING) return options.report("Risk answer was dropped, too many are waiting", question.key.commit);
    waiting.set(id, question);
    setImmediate(pump);
  }

  return {
    attach(review: MergeReview, read: Reader["readRiskAnswer"], afterRead: (() => void)[]): MergeReview {
      const { repository, number: pr, head, targetBranch, mergeBase, baseTip } = review;
      if (mergeBase === undefined || baseTip === undefined) return review;
      const key = { ...keyOf(repository, head), scope: { pr, targetBranch, mergeBase } };
      const stored = read(key);
      const reportRetry = reportRetryDue(stored);
      if (canCalculate(stored, true) || reportRetry) {
        afterRead.push(() => start({ key, base: targetBranch, baseCommit: baseTip, pr, askedBy: "panel-start", ...(reportRetry && { reportRetry: true }) }));
      }
      const risk = stored === undefined || stored.answer.retryAt !== undefined || reportRetry
        ? { state: "calculating" as const, reasons: [...stored?.answer.reasons ?? []] }
        : stored.level === null || stored.answer.fromHead === true
          ? { state: "could-not-decide" as const, reasons: [...stored.answer.reasons] }
          : { state: "answered" as const, level: stored.level, reasons: [...stored.answer.reasons] };
      return { ...review, risk };
    },
    /** The stored answer or "calculating", at once. An unread answer is shown and calculated again. */
    async ask(input: RiskReadInput): Promise<Record<string, unknown>> {
      const commit = fullCommit(input.commit);
      if (commit === undefined) return { state: "could-not-decide", input: "no commit", ...said };
      const baseCommit = input.baseCommit?.toLowerCase();
      const mergeBase = input.mergeBase?.toLowerCase();
      const { base, pr } = input;
      const scope = mergeBase !== undefined && base !== undefined && pr !== undefined && baseCommit !== undefined
        ? { pr, targetBranch: base, mergeBase } : undefined;
      const key = { ...keyOf(input.repo, commit), ...(scope && { scope }) };
      const stored = options.read((reader) => reader.readRiskAnswer(key));
      if (canCalculate(stored, scope !== undefined)) start({ key, base: base ?? "", baseCommit, pr, askedBy: "panel-start" });
      if (stored === undefined) return { state: "calculating", ...said };
      const quickSeats = await readFastSeatIds(options);
      return {
        state: stored.level === null ? "could-not-decide" : "answered", ...(stored.level === null ? {} : { level: stored.level }),
        ...stored.answer, commit: stored.commit, answeredAt: stored.answeredAt, pr: stored.pr, mergeBase: stored.mergeBase, quickSeats,
        scoreVersion: key.scoreVersion, rulesVersion: key.rulesVersion, ...said,
      };
    },
    /** A round was recorded; a review bot's rounds are no panel and start nothing. */
    recorded(round: Pick<ReviewRoundInput, "repo" | "correlationId" | "targetRef" | "pr">): void {
      if (botRound.test(round.correlationId)) return;
      const named = commitIn(round.targetRef);
      const ask = (commit: string, fromHead?: boolean) =>
        start({ key: keyOf(round.repo, commit), base: "", pr: round.pr, askedBy: "recording", ...(fromHead && { fromHead }) });
      if (named !== undefined) return ask(named);
      const { repo, pr } = round;
      if (pr === undefined) return options.report("Risk answer: unread, no commit", round.targetRef);
      const limit = (options.deadline ?? timer)(BUDGET_MS);
      void presentHead(github(repo.toLowerCase(), AbortSignal.any([limit.signal, closing.signal])), repo.toLowerCase(), pr)
        .then((head) => head ? ask(head, true) : options.report("Risk answer: unread, no commit", round.targetRef),
          (cause: unknown) => options.report("The pull request's head was not read", cause))
        .finally(() => limit.clear());
    },
    /** Asks again for answers that failed on something that can pass, the longest waiting first. */
    retryUnread(): void {
      const unread = options.read((reader) => reader.readRiskAnswers()).filter((stored) => reportRetryDue(stored) &&
        stored.scoreVersion === SCORE_VERSION && stored.rulesVersion === RISK_RULES.version);
      unread.sort((left, right) => left.answeredAt.localeCompare(right.answeredAt));
      for (const stored of unread.slice(0, RETRY_AT_ONCE)) {
        start({ key: { ...keyOf(stored.repository, stored.commit), ...(stored.scope && { scope: stored.scope }) }, base: stored.base,
          pr: stored.pr ?? undefined, baseCommit: stored.answer.baseCommit, askedBy: stored.askedBy, reportRetry: true });
      }
    },
    close(): void {
      closing.abort(new Error("The connector is closing"));
      waiting.clear();
    },
  };
}

const FILE_KIND_REASONS = new Set([
  "auth-place", "permission-place", "dangerous-place", "build-file", "instruction-file",
  "map-changed", "production-file", "test-removed", "no-line-counts", "link", "mode-change",
]);

type RoundRiskReader = Pick<ReturnType<typeof openReviewHistory>, "queryRounds" | "readRound" | "queryPanelRuns" | "readRiskAnswers">;
export type DecideReviewFn = (input: DecideInput) => ReviewDecision;

function fileCategories(paths: readonly string[], decideReview: DecideReviewFn,
  places?: readonly { kind: string }[], reasons?: readonly string[]): Set<string> {
  const categories = new Set<string>();
  for (const path of paths) {
    const decision = decideReview({ files: [{ filename: path, status: "modified", additions: 1, deletions: 0 }], score: 0.1, recentRound: true });
    if (!decision.reasons.includes("harmless-text")) categories.add("code");
    for (const reason of decision.reasons) if (FILE_KIND_REASONS.has(reason)) categories.add(reason);
    for (const place of decision.places) categories.add(`place:${place.kind}`);
  }
  for (const place of places ?? []) categories.add(`place:${place.kind}`);
  for (const reason of reasons ?? []) if (FILE_KIND_REASONS.has(reason)) categories.add(reason);
  return categories;
}

function pullRunRefs(review: MergeReview, reader: RoundRiskReader) {
  const refs = new Map<string, { machine: string; runId: string }>();
  const add = (run: { machine: string; runId: string }) => refs.set(`${run.machine}\0${run.runId}`, run);
  for (const run of [...review.proof?.runs ?? [], ...review.basisProof?.runs ?? [], ...review.headCount.unrecordedRuns, ...review.headCount.openHolds]) add(run);
  const queried = reader.queryRounds({ repo: review.repository, pr: review.number, limit: 500 }, new Date().toISOString());
  const roundRows = Array.isArray(queried) ? queried : queried.rounds;
  const seenKeys = new Set<string>();
  for (const round of roundRows) {
    if (seenKeys.has(round.roundKey)) continue;
    seenKeys.add(round.roundKey);
    const detail = reader.readRound(round.roundKey);
    const payload = detail ? JSON.parse(detail.round.payload_json) as { runs?: { machine: string; runId: string }[] } : undefined;
    for (const run of payload?.runs ?? []) add(run);
  }
  const headRuns = reader.queryPanelRuns({ repository: review.repository, commit: review.head, targetBranch: review.targetBranch });
  if ("runs" in headRuns) for (const run of headRuns.runs) add({ machine: run.machine, runId: run.runId });
  return [...refs.values()];
}

function storedRunRisk(commit: string, asked: RoundRisk | undefined): RoundRisk {
  if (asked === undefined) return { state: "unknown", commit };
  if (asked.commit === commit) return asked;
  return { state: "no-answer", cause: "stored risk answer was for another commit", commit,
    askedAt: asked.state === "no-answer" ? asked.askedAt : asked.state === "unknown" ? new Date().toISOString() : asked.answeredAt };
}

function shouldAdoptRunRisk(governing: RoundRisk | undefined, runRisk: RoundRisk, covered: ReadonlySet<string> | undefined, categories: ReadonlySet<string>): boolean {
  if (governing === undefined) return true;
  if (covered !== undefined && [...categories].some((category) => !covered.has(category))) return true;
  return (governing.state === "no-answer" || governing.state === "unknown")
    && (runRisk.state === "answered" || runRisk.state === "could-not-decide");
}

function resolvePullRoundRisk(review: MergeReview, reader: RoundRiskReader, decideReview: DecideReviewFn,
  answers: () => readonly StoredRiskAnswer[]): RoundRisk | undefined {
  const runs = pullRunRefs(review, reader)
    .flatMap((ref) => {
      const result = reader.queryPanelRuns(ref);
      return "run" in result && result.run !== null && result.run.targetBranch === review.targetBranch && result.run.seats.length > 0
        ? [result.run] : [];
    })
    .map((run) => ({ run, firstSeatAt: Math.min(...run.seats.map((seat) => Date.parse(seat.startedAt))) }))
    .sort((left, right) => left.firstSeatAt - right.firstSeatAt || left.run.receivedAt.localeCompare(right.run.receivedAt)
      || left.run.machine.localeCompare(right.run.machine) || left.run.runId.localeCompare(right.run.runId));
  if (runs.length === 0) return undefined;
  const repoLower = review.repository.toLowerCase();
  const placesFor = (commit: string) => answers().find((answer) =>
    answer.repository === repoLower && answer.commit === commit && answer.answer.places !== undefined)?.answer.places;
  let governing: RoundRisk | undefined;
  let covered: Set<string> | undefined;
  for (const { run } of runs) {
    const runRisk = storedRunRisk(run.commit, run.askedRisk);
    const reasons = runRisk.state === "answered" || runRisk.state === "could-not-decide" ? runRisk.reasons : undefined;
    const categories = fileCategories(run.changedFiles, decideReview, placesFor(run.commit), reasons);
    if (shouldAdoptRunRisk(governing, runRisk, covered, categories)) {
      governing = runRisk;
      covered = covered === undefined ? categories : new Set([...covered, ...categories]);
    }
  }
  if (review.headFiles !== undefined && covered !== undefined) {
    const headCategories = fileCategories(review.headFiles, decideReview, placesFor(review.head));
    if ([...headCategories].some((category) => !covered.has(category))) return undefined;
  }
  return governing;
}

/** Attaches each reviewed pull request's governing pre-round risk ask from its stored runs. */
export function attachRoundRisks(reviews: readonly MergeReview[], reader: RoundRiskReader, decideReview: DecideReviewFn): MergeReview[] {
  let cached: StoredRiskAnswer[] | undefined;
  const answers = () => cached ??= reader.readRiskAnswers();
  return reviews.map((review) => {
    const roundRisk = resolvePullRoundRisk(review, reader, decideReview, answers);
    return roundRisk === undefined ? review : { ...review, roundRisk };
  });
}
