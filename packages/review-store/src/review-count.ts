import { harmlessPath } from "./risk/decide.ts";
import { generalRiskEntries } from "./risk/risk-map.ts";
import { PRODUCED } from "./risk/diff-facts.ts";
import { GEMINI_HELIUM_MODEL, GEMINI_HELIUM_MODELS } from "@cairn/contract";
import { museEmberReviewSeatId, oneCompanyLine, REVIEW_COMPANY_NAMES, type ReviewCompany } from "@cairn/contract/review-panel";
import type { CompaniesNow, FindingMarks } from "@cairn/contract/review-history-tools";
import { optInReviewSeatIds, pausedSeatIds, reviewPanelRoster, type ReviewPanelSeat } from "@cairn/critic-harness";
import type { ReviewCountResult } from "@cairn/contract/tracked-work";

/** Raise it with every change that can count the same stored runs another way. */
const REVIEW_COUNT_VERSION = 5;

/** `ids` keeps replaced seat IDs, so an older one counts as the same reviewer. `commit` seats read the commit, not the folder. */
type Reviewer = Readonly<{ company: ReviewCompany; commit?: readonly string[]; folder?: readonly string[]; aside?: true }>;
const GEMINI_HYDROGEN_MODEL = "gemini-4-hydrogen";
const GEMINI_HYDROGEN_SEAT = "hydrogen-agy";
export const GOOGLE_REPAIR_AUTHOR_MODELS = [GEMINI_HYDROGEN_MODEL, GEMINI_HELIUM_MODEL];
const REVIEWERS: Readonly<Record<string, Reviewer>> = {
  codex: { company: "openai", commit: ["codex", "codex-exec-review", "codex-gpt-6.0-astra", "codex-gpt-6.1-sol", "codex-gpt-6.2-sol"] },
  "codex-terra": { company: "openai", commit: ["codex-gpt-6.1-terra"] },
  sonnet: { company: "anthropic", commit: ["sonnet"] },
  opus: { company: "anthropic", commit: ["opus", "claude-opus"] },
  // Checks the written rules, not the change: it votes and counts for nothing else.
  conventions: { company: "anthropic", commit: ["conventions"], aside: true },
  "gemini-neon": { company: "google", commit: ["neon-agy"], folder: ["gemini", "gemini-4-neon", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash"] },
  "gemini-hydrogen": { company: "google", commit: [GEMINI_HYDROGEN_SEAT, GEMINI_HYDROGEN_MODEL] },
  [GEMINI_HELIUM_MODEL]: { company: "google", commit: GEMINI_HELIUM_MODELS },
  glm: { company: "zhipu", folder: ["glm", "glm-5.3", "glm-5.4", "glm-gw", "glm-5.3-onprem"] },
  deepseek: { company: "deepseek", folder: ["deepseek-gw", "deepseek-v4.1-gw", "deepseek-v4.1-1017-gw", "deepseek-v4-flash-0731", "deepseek-v4.1-flash-1214-gw"] },
  kimi: { company: "moonshot", folder: ["kimi", "kimik3", "kimik3-gw", "kimi-k3:native-moonshot", "kimi-k3.1-pro-gw"] },
  minimax: { company: "minimax", folder: ["minimax", "minimax-m3.1-flash-gw"] },
  ember: { company: "ember", folder: ["ember1-gw", "ergo-1.0-gw"] },
  qwen: { company: "alibaba", folder: ["qwen3.8-gw"] },
  muse: { company: "meta", commit: ["musewonder-1.0", "musewonder-full-1.0"], folder: ["musespark", "musespark-1.2", "musespark-1.2-contributor", "musespark-1.3-contributor"] },
  "muse-ember": { company: "meta", commit: [museEmberReviewSeatId] },
  grok: { company: "xai", commit: ["grok", "grok-4.6", "grok-4.7"], folder: ["grok-4.7-gw"] },
  mimo: { company: "xiaomi", folder: ["mimo-v2.6-pro-rl"] },
};

type KnownSeat = Reviewer & Readonly<{ name: string; readsFolder: boolean }>;
const bySeat = new Map<string, KnownSeat>();
for (const [name, reviewer] of Object.entries(REVIEWERS)) {
  for (const id of reviewer.commit ?? []) bySeat.set(id, { name, ...reviewer, readsFolder: false });
  for (const id of reviewer.folder ?? []) bySeat.set(id, { name, ...reviewer, readsFolder: true });
}

/** The reviewer a seat ID or a reviewer's own name stands for. */
export const reviewSeatIdentity = (id: string) => bySeat.get(id) ?? (Object.hasOwn(REVIEWERS, id) ? REVIEWERS[id] : undefined);
const reviewerOf = (id: string) => bySeat.get(id)?.name ?? (Object.hasOwn(REVIEWERS, id) ? id : undefined);
const soloVoters = new Set(reviewPanelRoster.filter((seat) => seat.whenAlone)
  .flatMap(({ id }) => id === GEMINI_HYDROGEN_SEAT ? GEMINI_HELIUM_MODEL : reviewerOf(id) ?? []));

/** The model's name without its effort, tier, date and contributor mark. */
export function modelName(model: string): string {
  const mark = /(?:-contributor|-(?:low|medium|high|xhigh|max)|-\d{4}-\d{2}-\d{2}|-\d{8}|-\d{4}|\[[^\]]*\])$/u;
  let name = model.toLowerCase();
  if (GEMINI_HELIUM_MODELS.some(variant => variant === name)) return GEMINI_HELIUM_MODEL;
  while (mark.test(name)) name = name.replace(mark, "");
  return GEMINI_HELIUM_MODELS.some(variant => variant === name) ? GEMINI_HELIUM_MODEL : name;
}


type CountKey = Readonly<{ machine: string; runId: string }>;
export type CountRun = CountKey & Readonly<{
  commit: string; targetBranch: string; mergeBase: string; receivedAt: string;
  changedFiles: readonly string[]; filesNotInPatch: readonly string[]; cleanBefore: boolean; cleanAfter: boolean;
  seats: readonly Readonly<{ seatId: string; askedModel: string; observedModel?: string | undefined; votes: boolean; status: string; verdict: "SHIP" | "HOLD" | null }>[];
}>;
type DeclinedHold = CountKey & Readonly<{ reviewer: string; reason: string }>;
/** A recorded round that is not replaced, and the runs it names. */
export type CountRound = Readonly<{ runs: readonly CountKey[]; declinedHolds: readonly DeclinedHold[]; findings: FindingMarks | null }>;
export type CountSetUp = Readonly<{ machine: string; at: string; receivedAt: string; reviewers: readonly Readonly<{ seatId: string; state: "set-up" | "not-set-up" | "unknown" }>[] }>;
export type CountInput = Readonly<{
  runs: readonly CountRun[];
  /** The commit's runs against another target branch or merge base: they read nothing here, but what stands in them counts. */
  others: readonly CountRun[];
  rounds: readonly CountRound[]; setUp: readonly CountSetUp[]; required: readonly ReviewCompany[];
  /** The time "what is set up" is asked for. */
  at: string;
}>;

type Word = "SHIP" | "HOLD";
type Effective = Word | "declined";
type Tally = { ship: number; hold: number };

export type ReviewCount = Readonly<{
  version: number;
  result: ReviewCountResult;
  missing: readonly string[];
  size?: "neither" | "quick" | "full";
  usableCount?: number;
  fullMissing?: readonly string[];
  own: Readonly<Tally>;
  counted: Readonly<Tally>;
  reviewers: readonly Readonly<{ reviewer: string; company: ReviewCompany; models: readonly string[]; own: Word; effective: Effective;
    reasons: readonly string[]; runs: readonly CountKey[] }>[];
  openHolds: readonly Readonly<CountKey & { reviewer: string }>[];
  /** The commit's runs with a review that no recorded round names. */
  unrecordedRuns: readonly CountKey[];
  /** Each file that needs a reader, with who read it; an empty list is a file nobody read. */
  files: readonly Readonly<{ path: string; readers: readonly string[] }>[];
  readFiles?: readonly string[];
  commit?: string; targetBranch?: string; mergeBase?: string;
  oneCompany?: boolean;
}>;

/** The answer a reader gives where there is nothing to count. */
export function uncounted(result: "not-recorded" | "not-read", missing: string): ReviewCount {
  return { version: REVIEW_COUNT_VERSION, result, missing: [missing], own: { ship: 0, hold: 0 }, counted: { ship: 0, hold: 0 },
    reviewers: [], openHolds: [], unrecordedRuns: [], files: [] };
}

export const needsReader = (path: string) => !harmlessPath(path, generalRiskEntries, new Set()) && !PRODUCED.test(path);
const keyOf = ({ machine, runId }: CountKey) => JSON.stringify([machine, runId]);
const optInReviewers = new Set([...optInReviewSeatIds].flatMap((id) => reviewerOf(id) ?? []));

type Seat = CountKey & { reviewer: string; recordedReviewer: string; company: ReviewCompany; aside: boolean; model: string; word: Word; votes: boolean; read: ReadonlySet<string> };

/** Every verdict that counts. A dirty folder takes the verdict from the seats that read it. */
function verdicts(runs: readonly CountRun[]): Seat[] {
  return runs.flatMap((run) => {
    const left = new Set(run.filesNotInPatch);
    const read = new Set(run.changedFiles.filter((path) => !left.has(path)));
    return run.seats.flatMap((seat) => {
      const known = bySeat.get(seat.seatId);
      if (!known || seat.verdict === null || (known.readsFolder && !(run.cleanBefore && run.cleanAfter))) return [];
      const model = modelName(seat.observedModel ?? seat.askedModel);
      const reviewer = seat.seatId === GEMINI_HYDROGEN_SEAT && model === GEMINI_HELIUM_MODEL ? GEMINI_HELIUM_MODEL : known.name;
      return [{ machine: run.machine, runId: run.runId, reviewer, recordedReviewer: known.name, company: known.company, aside: known.aside === true,
        model, word: seat.verdict, votes: seat.votes, read }];
    });
  });
}

const declineOf = (seat: Seat, declined: readonly DeclinedHold[]) =>
  declined.find((entry) => keyOf(entry) === keyOf(seat) && reviewerOf(entry.reviewer) === seat.recordedReviewer);

/** One entry per reviewer that votes; a HOLD stays until declined, whatever it says later.
 * `standing` are HOLDs of runs outside the group: they give the vote and count as having read no file. */
function voters(seats: readonly Seat[], standing: readonly Seat[], declined: readonly DeclinedHold[]) {
  const here = new Set(seats);
  return [...Map.groupBy([...seats, ...standing].filter((seat) => seat.votes), (seat) => seat.reviewer)].map(([reviewer, own]) => {
    const answers = own.filter((seat) => seat.word === "HOLD").map((seat) => declineOf(seat, declined));
    const word: Word = answers.length ? "HOLD" : "SHIP";
    const effective: Effective = answers.length && answers.every((entry) => entry !== undefined) ? "declined" : word;
    return { reviewer, company: own[0]!.company, aside: own[0]!.aside, models: [...new Set(own.map((seat) => seat.model))],
      own: word, effective, reasons: answers.flatMap((entry) => entry?.reason ?? []), seats: own.map((seat) => ({ ...seat, inGroup: here.has(seat) })),
      inGroup: own.some((seat) => here.has(seat)), read: new Set(own.flatMap((seat) => here.has(seat) ? [...seat.read] : [])) };
  });
}
type Voter = ReturnType<typeof voters>[number];
const missingSetup = "a report of what is set up from the 30 days before";

/** The companies the newest answer of each computer and reviewer names as set up. */
function newestAnswers(reports: readonly CountSetUp[]) {
  const recent = [...reports]
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || Date.parse(left.receivedAt) - Date.parse(right.receivedAt));
  const newest = new Map<string, { reviewer: string; company: ReviewCompany; setUp: boolean }>();
  for (const report of recent) {
    // One reviewer can be reached in more than one way, and any way that is set up will do.
    const answers = new Map<string, { reviewer: string; company: ReviewCompany; setUp: boolean }>();
    for (const { seatId, state } of report.reviewers) {
      const known = bySeat.get(seatId);
      if (!known || known.aside || state === "unknown" || optInReviewSeatIds.has(seatId)) continue;
      const reviewer = seatId === GEMINI_HYDROGEN_SEAT ? GEMINI_HELIUM_MODEL : known.name;
      answers.set(reviewer, { reviewer, company: known.company, setUp: state === "set-up" || answers.get(reviewer)?.setUp === true });
    }
    for (const [name, answer] of answers) newest.set(JSON.stringify([report.machine, name]), answer);
  }
  const eligible = [...newest.values()].filter((answer) => answer.setUp);
  const companies = new Set(eligible.map(({ company }) => company));
  return { reported: newest.size > 0, companies,
    reviewers: new Set(eligible.filter(({ reviewer }) => companies.size === 1 || !soloVoters.has(reviewer)).map(({ reviewer }) => reviewer)) };
}

function companiesSetUp({ setUp, at }: CountInput) {
  const until = Date.parse(at);
  return newestAnswers(setUp.filter((report) =>
    Date.parse(report.at) <= until && Date.parse(report.at) >= until - 30 * 86_400_000));
}

/** The companies that could be added: each has a reviewer that votes and is not paused. */
export function offeredCompanies(roster: readonly ReviewPanelSeat[] = reviewPanelRoster,
  paused: readonly string[] = pausedSeatIds): ReviewCompany[] {
  const voting = new Set(roster.filter((seat) => seat.voteWeight !== 0 && !paused.includes(seat.callerId))
    .map((seat) => bySeat.get(seat.id)?.company));
  return (Object.keys(REVIEW_COMPANY_NAMES) as ReviewCompany[])
    .filter((company) => REVIEW_COMPANY_NAMES[company].add !== undefined && voting.has(company));
}

/** What is set up now, from reports the caller already limited to the last 30 days. */
export function companiesNowOf(reports: readonly CountSetUp[], offered = offeredCompanies()): CompaniesNow {
  const { reported, companies } = newestAnswers(reports);
  if (!reported) return { state: "unknown" };
  // A computer that could not tell for any reviewer may be the one with the second company.
  const told = new Set(reports.filter((report) => report.reviewers.some(({ seatId, state }) => state !== "unknown" && bySeat.has(seatId) && !optInReviewSeatIds.has(seatId)))
    .map((report) => report.machine));
  if (companies.size < 2 && reports.some((report) => report.reviewers.length > 0 && !told.has(report.machine))) return { state: "unknown" };
  const [only, ...rest] = companies;
  if (only === undefined) return { state: "none" };
  return rest.length ? { state: "several" }
    : { state: "one", line: oneCompanyLine(only, offered) };
}

const modelsFor = (voters: readonly Voter[], path: string | undefined) => new Set(voters.flatMap(({ seats }) =>
  seats.filter((seat) => seat.inGroup && (path === undefined || seat.read.has(path))).map(({ model }) => model)));

/** What one file still lacks, or whether the votes pass it. `against` hold without having read it, so they fill no need. */
function judgeFile(readers: readonly Voter[], against: readonly Voter[], companyMinimum: number,
  required: readonly ReviewCompany[], path: string | undefined, reported: boolean) {
  const full = readers.filter((voter) => !voter.aside);
  const read = new Set(full.map((voter) => voter.company));
  const missing = [
    ...(full.length < 2 || modelsFor(full, path).size < 2 ? ["two reviewers with two different models"] : []),
    ...(read.size < companyMinimum ? [companyDeficit(companyMinimum, reported)] : []),
    ...required.filter((company) => !read.has(company)).map((company) => `the required company ${company}`),
  ];
  const ship = readers.filter((voter) => voter.effective === "SHIP").length;
  return { missing, passes: ship > [...readers, ...against].filter((voter) => voter.effective === "HOLD").length };
}

const companyDeficit = (minimum: number, reported: boolean) => reported ? minimum === 1 ? "one company" : "two companies" : missingSetup;

function fullDeficits(readers: readonly Voter[], setup: ReturnType<typeof companiesSetUp>, required: readonly ReviewCompany[], path: string | undefined): string[] {
  const eligible = readers.filter(({ aside, reviewer }) => !aside &&
    (setup.reviewers.size === 0 ? !optInReviewers.has(reviewer) : setup.reviewers.has(reviewer)));
  const companies = new Set(eligible.map(({ company }) => company));
  const small = setup.reviewers.size > 0 && setup.companies.size < 3;
  return [
    ...(small ? [...setup.reviewers].filter((name) => !eligible.some(({ reviewer }) => reviewer === name)).map((name) => `a verdict from ${name}`)
      : companies.size < 3 ? ["three eligible companies"] : []),
    ...(small ? [...setup.companies].filter((company) => !companies.has(company)).map((company) => `a verdict from ${company}`) : []),
    ...(eligible.length < 2 || modelsFor(eligible, path).size < 2 ? ["two eligible reviewers with different models"] : []),
    ...required.filter((company) => !readers.some((voter) => !voter.aside && voter.company === company)).map((company) => `the required company ${company}`),
  ];
}

function coverage(input: CountInput, seats: readonly Seat[], voted: readonly Voter[]) {
  const setup = companiesSetUp(input);
  const companies = new Set([...setup.companies, ...input.required, ...seats.filter((seat) => seat.votes && !seat.aside).map(({ company }) => company)]);
  const paths = [...new Set(input.runs.flatMap((run) => run.changedFiles))].filter(needsReader).sort();
  const files = paths.map((path) => ({ path, readers: voted.filter((voter) => voter.read.has(path)) }));
  // Text-only and generated changes still need a quorum when a panel is required.
  const subjects = files.length ? files : [{ path: undefined, readers: voted.filter((voter) => voter.inGroup) }];
  const idle = voted.filter((voter) => !subjects.some(({ readers }) => readers.includes(voter)));
  const minimum = setup.reviewers.size === 0 || companies.size >= 2 ? 2 : 1;
  const judged = subjects.map(({ readers, path }) => judgeFile(readers, idle, minimum, input.required, path, setup.reported));
  const deficits = subjects.flatMap(({ path, readers }) => fullDeficits(readers, setup, input.required, path).map((reason) => `${path ?? "whole change"}: ${reason}`));
  const size = judged.some(({ missing }) => missing.length > 0) ? "neither" as const : deficits.length > 0 ? "quick" as const : "full" as const;
  const fullMissing = [...deficits, ...(setup.reviewers.size === 0 ? [missingSetup] : [])];
  return { files, judged, size, fullMissing, ...(setup.reported && { oneCompany: companies.size <= 1 }) };
}

/** Whether a reviewer said something that a recorded round has to judge. */
export const gaveAnswer = (seat: Readonly<{ status: string }>) => seat.status === "reviewed" || seat.status === "under_delivered";
/** Whether a run gave a review that a recorded round has to judge. */
export const gaveReview = (run: Pick<CountRun, "seats">) => run.seats.some(gaveAnswer);

/** Runs that gave a review and are named by no active recorded round. */
export function unrecordedRunsOf<Run extends CountKey & Pick<CountRun, "seats">>(
  runs: readonly Run[], rounds: readonly Pick<CountRound, "runs">[],
): Run[] {
  const judged = new Set(rounds.flatMap((round) => round.runs.map(keyOf)));
  return runs.filter((run) => gaveReview(run) && !judged.has(keyOf(run)));
}

/** What the recorded rounds say about the runs: a critical finding, or what was never judged. */
function findingsOf(runs: readonly CountRun[], rounds: readonly CountRound[]) {
  // Which runs are judged comes from the names; what any round of the commit says about findings counts.
  const open = rounds.flatMap((round) => round.findings ?? [])
    .filter(({ assessment }) => assessment !== "false_positive" && assessment !== "hallucination");
  // A review whose verdict is dropped can still hold a critical finding.
  const unrecordedRuns = unrecordedRunsOf(runs, rounds).map(({ machine, runId }) => ({ machine, runId }));
  return {
    unrecordedRuns,
    critical: open.some(({ critical }) => critical === true),
    missing: [
      ...unrecordedRuns.map((run) => `no recorded round for run ${keyOf(run)}`),
      ...(rounds.some((round) => round.findings === null) ? ["a recorded round without its findings"] : []),
      ...(open.some(({ critical }) => critical === undefined) ? ["an open finding not marked critical or not"] : []),
    ],
  };
}

const tally = (words: readonly Effective[]): Tally =>
  ({ ship: words.filter((word) => word === "SHIP").length, hold: words.filter((word) => word === "HOLD").length });

/** The result of one commit's stored runs against one merge base. Pure: it reads no store and no clock. */
export function countReview(input: CountInput): ReviewCount {
  const [first] = input.runs;
  if (!first && !input.others.length && !input.rounds.length) return uncounted("not-recorded", "no stored run");
  if (first && input.runs.some((run) => run.commit !== first.commit || run.targetBranch !== first.targetBranch || run.mergeBase !== first.mergeBase)) {
    throw new Error("Stored runs of different commits, target branches or merge bases cannot be counted together");
  }
  const all = [...input.runs, ...input.others];
  const seats = verdicts(input.runs);
  const standing = verdicts(input.others).filter((seat) => seat.word === "HOLD");
  const declined = input.rounds.flatMap((round) => round.declinedHolds);
  const voted = voters(seats, standing, declined);
  const { files, judged, size, fullMissing, oneCompany } = coverage(input, seats, voted);
  const findings = findingsOf(all, input.rounds);
  const unknown = [...new Set(all.flatMap((run) => run.seats)
    .filter((seat) => seat.verdict !== null && !bySeat.has(seat.seatId)).map((seat) => `${seat.seatId} answered and is not on the reviewer list`))];
  const lacking = [...new Set([...judged.flatMap((file) => file.missing), ...unknown])];
  const held = findings.critical || (!first && voted.some((voter) => voter.effective === "HOLD")) || judged.some((file) => file.missing.length === 0 && !file.passes);
  return {
    version: REVIEW_COUNT_VERSION,
    result: held ? "held" : findings.missing.length ? "findings-not-recorded" : !first ? "not-recorded" : lacking.length ? "no-result" : "passed",
    missing: [...lacking, ...findings.missing, ...(findings.critical ? ["a critical finding is open"] : [])],
    ...(first && { size, fullMissing, usableCount: voted.filter((voter) => voter.inGroup && !voter.aside).length }),
    own: tally(voted.map((voter) => voter.own)),
    counted: tally(voted.map((voter) => voter.effective)),
    reviewers: voted.map(({ reviewer, company, models, own, effective, reasons, seats: answered }) =>
      ({ reviewer, company, models, own, effective, reasons, runs: answered.map(({ machine, runId }) => ({ machine, runId })) })),
    openHolds: voted.filter((voter) => voter.effective === "HOLD").flatMap((voter) => voter.seats
      .filter((seat) => seat.word === "HOLD" && !declineOf(seat, declined))
      .map(({ machine, runId, recordedReviewer }) => ({ machine, runId, reviewer: recordedReviewer }))),
    unrecordedRuns: findings.unrecordedRuns,
    files: files.map(({ path, readers }) => ({ path, readers: readers.filter((voter) => !voter.aside).map((voter) => voter.reviewer) })),
    readFiles: [...new Set(voted.filter(({ aside }) => !aside).flatMap(({ read }) => [...read]))],
    ...(first && { commit: first.commit, targetBranch: first.targetBranch, mergeBase: first.mergeBase }),
    ...(oneCompany !== undefined && { oneCompany }),
  };
}

/** Whether this seat ID and that one are the same reviewer. */
export const sameReviewer = (left: string, right: string) => reviewerOf(left) !== undefined && reviewerOf(left) === reviewerOf(right);
