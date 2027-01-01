import { harmlessPath } from "./risk/decide.ts";
import { generalRiskEntries } from "./risk/risk-map.ts";
import { PRODUCED } from "./risk/diff-facts.ts";
import { GEMINI_HELIUM_MODEL, modelName, parseReviewSeatId } from "@cairn/contract";
import { oneCompanyLine, REVIEW_COMPANY_NAMES, type ReviewCompany } from "@cairn/contract/review-panel";
import type { CompaniesNow, FindingMarks, ReviewSetUpAnswer } from "@cairn/contract/review-history-tools";
import { optInReviewSeatIds, pausedSeatIds, reviewPanelRoster, type ReviewPanelSeat } from "@cairn/critic-harness";
import type { ReviewCountResult } from "@cairn/contract/tracked-work";

/** Raise it with every change that can count the same stored runs another way. */
const REVIEW_COUNT_VERSION = 9;

const GEMINI_HYDROGEN_MODEL = "gemini-4-hydrogen";
const GEMINI_HYDROGEN_SEAT = "hydrogen-agy";
export const GOOGLE_REPAIR_AUTHOR_MODELS = [GEMINI_HYDROGEN_MODEL, GEMINI_HELIUM_MODEL];
export function heliumReviewer(id: string, recordedModel?: unknown): typeof GEMINI_HELIUM_MODEL | undefined {
  if (id === GEMINI_HYDROGEN_SEAT) {
    return typeof recordedModel === "string" && modelName(recordedModel) === GEMINI_HELIUM_MODEL ? GEMINI_HELIUM_MODEL : undefined;
  }
  const parsed = parseReviewSeatId(id, "review");
  return parsed?.name === GEMINI_HELIUM_MODEL ? GEMINI_HELIUM_MODEL : undefined;
}

function reviewerOf(id: string): string | undefined {
  const parsed = parseReviewSeatId(id);
  if (parsed?.kind === "reviewer" && parsed.family === "approach") return undefined;
  return parsed?.name;
}

function knownSeat(id: string) {
  const parsed = parseReviewSeatId(id);
  if (parsed === undefined || parsed.kind === "name" || (parsed.kind === "reviewer" && parsed.family === "approach")) return undefined;
  return { name: parsed.name, company: parsed.company ?? null, aside: parsed.kind === "conventions",
    whenAlone: parsed.kind !== "conventions" && parsed.whenAlone, readsFolder: parsed.kind !== "conventions" && parsed.readsFolder,
    optionalWithoutVerdict: parsed.kind === "reviewer" && parsed.optionalWithoutVerdict === true };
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
export type CountSetUp = Readonly<{ machine: string; at: string; receivedAt: string; enabledOnly?: true;
  reviewers: readonly Readonly<ReviewSetUpAnswer>[] }>;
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
  reviewers: readonly Readonly<{ reviewer: string; company: ReviewCompany | null; models: readonly string[]; own: Word; effective: Effective;
    reasons: readonly string[]; runs: readonly CountKey[] }>[];
  openHolds: readonly Readonly<CountKey & { reviewer: string }>[];
  /** The commit's runs with a review that no recorded round names. */
  unrecordedRuns: readonly CountKey[];
  /** Each file that needs a reader, with who read it; an empty list is a file nobody read. */
  files: readonly Readonly<{ path: string; readers: readonly string[] }>[];
  creditedRuns?: readonly CountKey[];
  excludedPaths?: readonly string[];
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
const optInCompanies = new Set([...optInReviewSeatIds].flatMap((id) => knownSeat(id)?.company ?? []));
const optInSetup = ({ company }: { company: ReviewCompany | null }) => company !== null && optInCompanies.has(company);

type Seat = CountKey & { seatId: string; reviewer: string; recordedReviewer: string; company: ReviewCompany | null; aside: boolean;
  optionalWithoutVerdict: boolean; model: string; word: Word; votes: boolean; read: ReadonlySet<string> };

/** Every verdict that counts. A dirty folder takes the verdict from the seats that read it. */
function verdicts(runs: readonly CountRun[]): Seat[] {
  return runs.flatMap((run) => {
    const left = new Set(run.filesNotInPatch);
    const read = new Set(run.changedFiles.filter((path) => !left.has(path)));
    return run.seats.flatMap((seat) => {
      const known = knownSeat(seat.seatId);
      if (!known || seat.verdict === null || (known.readsFolder && !(run.cleanBefore && run.cleanAfter))) return [];
      const model = modelName(seat.observedModel ?? seat.askedModel);
      const reviewer = heliumReviewer(seat.seatId, model) ?? known.name;
      return [{ machine: run.machine, runId: run.runId, seatId: seat.seatId, reviewer, recordedReviewer: known.name, company: known.company, aside: known.aside === true,
        optionalWithoutVerdict: known.optionalWithoutVerdict, model, word: seat.verdict, votes: seat.votes, read }];
    });
  });
}

/** Resolve a decline to a seat in its own run. Older declines may name a single reviewer by family. */
export function heldSeatId(seats: readonly { seatId: string; verdict: Word | null; askedModel?: string | undefined }[], reviewer: string): string | undefined {
  const parsed = parseReviewSeatId(reviewer, "review");
  if (parsed === undefined) return undefined;
  const exact = seats.find(seat => seat.seatId === reviewer);
  if (exact) return exact.verdict === "HOLD" ? exact.seatId : undefined;
  const namedModel = reviewer.startsWith("review.") && parsed.kind === "reviewer" ? parsed.model : undefined;
  const family = seats.filter(seat => seat.verdict === "HOLD" && sameReviewer(seat.seatId, reviewer) &&
    (namedModel === undefined || seat.askedModel === namedModel));
  return family.length === 1 ? family[0]?.seatId : undefined;
}

const holdKey = (run: CountKey, seatId: string) => JSON.stringify([run.machine, run.runId, seatId]);

/** One entry per reviewer that votes; a HOLD stays until declined, whatever it says later.
 * `standing` are HOLDs of runs outside the group: they give the vote and count as having read no file. */
function voters(seats: readonly Seat[], standing: readonly Seat[], declined: ReadonlyMap<string, DeclinedHold>) {
  const here = new Set(seats);
  return [...Map.groupBy([...seats, ...standing].filter((seat) => seat.votes), (seat) => seat.reviewer)].map(([reviewer, own]) => {
    const answers = own.filter(seat => seat.word === "HOLD").map(seat => declined.get(holdKey(seat, seat.seatId)));
    const word: Word = answers.length ? "HOLD" : "SHIP";
    const effective: Effective = answers.length && answers.every((entry) => entry !== undefined) ? "declined" : word;
    return { reviewer, company: own[0]!.company, aside: own[0]!.aside, optionalWithoutVerdict: own[0]!.optionalWithoutVerdict,
      models: [...new Set(own.map((seat) => seat.model))],
      own: word, effective, reasons: answers.flatMap((entry) => entry?.reason ?? []), seats: own.map((seat) => ({ ...seat, inGroup: here.has(seat) })),
      inGroup: own.some((seat) => here.has(seat)), read: new Set(own.flatMap((seat) => here.has(seat) ? [...seat.read] : [])) };
  });
}
type Voter = ReturnType<typeof voters>[number];
const missingSetup = "a report of what is set up from the 30 days before";
type SetupAnswer = { machine: string; reviewer: string; company: ReviewCompany | null; whenAlone: boolean; setUp: boolean };
function votingSetupSeats(report: CountSetUp) {
  return report.reviewers.filter(({ seatId }) => {
    const known = knownSeat(seatId);
    return known !== undefined && !known.aside && (report.enabledOnly === true || !optInSetup(known));
  });
}
const setupReviewer = (id: string) => heliumReviewer(id, GEMINI_HELIUM_MODEL) ?? reviewerOf(id);
function setupAnswers(report: CountSetUp): Map<string, SetupAnswer> {
  const answers = new Map<string, SetupAnswer>();
  for (const { seatId, state } of votingSetupSeats(report)) {
    const known = knownSeat(seatId);
    if (!known || state === "unknown") continue;
    const reviewer = heliumReviewer(seatId, GEMINI_HELIUM_MODEL) ?? known.name;
    answers.set(reviewer, { machine: report.machine, reviewer, company: known.company, whenAlone: known.whenAlone,
      setUp: state === "set-up" || answers.get(reviewer)?.setUp === true });
  }
  return answers;
}
function newestAnswers(reports: readonly CountSetUp[]) {
  // A seat that counts only when it votes cannot change what a machine's setup requires.
  const recent = reports.map((report) => ({ ...report,
    reviewers: report.reviewers.filter(({ seatId }) => !knownSeat(seatId)?.optionalWithoutVerdict) }))
    .sort((left, right) => Date.parse(left.at) - Date.parse(right.at) || Date.parse(left.receivedAt) - Date.parse(right.receivedAt));
  const newest = new Map<string, SetupAnswer>();
  const configured = new Map<string, CountSetUp>();
  const uncertain = new Set<string>();
  for (const report of recent) {
    const answers = setupAnswers(report);
    const onlyUnknown = report.reviewers.length > 0 && votingSetupSeats(report).every(({ state }) => state === "unknown");
    if (report.enabledOnly === true && !onlyUnknown) {
      for (const [key, answer] of newest) if (answer.machine === report.machine) newest.delete(key);
      configured.set(report.machine, report);
    }
    if (answers.size > 0 || (report.enabledOnly === true && !onlyUnknown)) uncertain.delete(report.machine);
    else if (report.enabledOnly === true && onlyUnknown && !configured.has(report.machine) && ![...newest.values()].some((answer) => answer.machine === report.machine))
      uncertain.add(report.machine);
    for (const [name, answer] of answers) newest.set(JSON.stringify([report.machine, name]), answer);
  }
  const eligible = [...newest.values()].filter((answer) => answer.setUp);
  const companies = new Set(eligible.flatMap(({ company }) => company === null ? [] : [company]));
  const unknownCompany = eligible.some(({ company }) => company === null) || uncertain.size > 0;
  const selected = [...configured.values()];
  const enabled = selected.length === 0 ? undefined : new Set(selected.flatMap((report) => votingSetupSeats(report).flatMap(({ seatId }) => setupReviewer(seatId) ?? [])));
  return { reported: newest.size > 0 || selected.some((report) => report.reviewers.length === 0), companies, unknownCompany, recent, enabled, selected,
    reviewers: new Set(eligible.filter(({ whenAlone }) => companies.size === 1 || !whenAlone).map(({ reviewer }) => reviewer)) };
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
    .map((seat) => knownSeat(seat.id)?.company));
  return (Object.keys(REVIEW_COMPANY_NAMES) as ReviewCompany[])
    .filter((company) => REVIEW_COMPANY_NAMES[company].add !== undefined && voting.has(company));
}

/** What is set up now, from reports the caller already limited to the last 30 days. */
export function companiesNowOf(reports: readonly CountSetUp[], offered?: readonly ReviewCompany[]): CompaniesNow {
  const { reported, companies, unknownCompany, recent, selected } = newestAnswers(reports);
  if (!reported) return { state: "unknown" };
  if (unknownCompany && companies.size < 2) return { state: "unknown" };
  // A computer that could not tell for any reviewer may be the one with the second company.
  const told = new Set(recent.filter((report) => report.enabledOnly === true
    ? report.reviewers.length === 0 || votingSetupSeats(report).some(({ state }) => state !== "unknown")
    : report.reviewers.some(({ seatId, state }) => {
      const known = knownSeat(seatId);
      return state !== "unknown" && known !== undefined && !optInSetup(known);
    })).map((report) => report.machine));
  if (companies.size < 2 && recent.some((report) => report.reviewers.length > 0 && !told.has(report.machine))) return { state: "unknown" };
  const [only, ...rest] = companies;
  if (only === undefined) return { state: "none" };
  const available = selected.length === 0 ? offeredCompanies() : [...new Set(selected.flatMap((report) =>
    votingSetupSeats(report).flatMap(({ seatId }) => knownSeat(seatId)?.company ?? [])))];
  return rest.length ? { state: "several" }
    : { state: "one", line: oneCompanyLine(only, offered ?? available) };
}

const modelsFor = (voters: readonly Voter[], path: string | undefined) => new Set(voters.flatMap(({ seats }) =>
  seats.filter((seat) => seat.inGroup && (path === undefined || seat.read.has(path))).map(({ model }) => model)));

/** What one file still lacks, or whether the votes pass it. `against` hold without having read it, so they fill no need. */
function judgeFile(readers: readonly Voter[], against: readonly Voter[], companyMinimum: number,
  required: readonly ReviewCompany[], path: string | undefined, reported: boolean) {
  const full = readers.filter((voter) => !voter.aside);
  const read = new Set(full.flatMap((voter) => voter.company === null ? [] : [voter.company]));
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
  const eligible = readers.filter((voter) => !voter.aside &&
    (voter.optionalWithoutVerdict || (setup.reviewers.size === 0
      ? setup.enabled?.has(voter.reviewer) ?? !optInSetup(voter) : setup.reviewers.has(voter.reviewer))));
  const companies = new Set(eligible.flatMap(({ company }) => company === null ? [] : [company]));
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
  const unknownCompany = setup.unknownCompany || seats.some((seat) => seat.votes && !seat.aside && seat.company === null);
  const companies = new Set([...setup.companies, ...input.required, ...seats.filter((seat) => seat.votes && !seat.aside)
    .flatMap(({ company }) => company === null ? [] : [company])]);
  const changed = [...new Set(input.runs.flatMap((run) => run.changedFiles))].sort();
  const paths = changed.filter(needsReader);
  const files = paths.map((path) => ({ path, readers: voted.filter((voter) => voter.read.has(path)) }));
  // Text-only and generated changes still need a quorum when a panel is required.
  const subjects = files.length ? files : [{ path: undefined, readers: voted.filter((voter) => voter.inGroup) }];
  const idle = voted.filter((voter) => !subjects.some(({ readers }) => readers.includes(voter)));
  const minimum = setup.reviewers.size === 0 || unknownCompany || companies.size >= 2 ? 2 : 1;
  const judged = subjects.map(({ readers, path }) => judgeFile(readers, idle, minimum, input.required, path, setup.reported));
  const deficits = subjects.flatMap(({ path, readers }) => fullDeficits(readers, setup, input.required, path).map((reason) => `${path ?? "whole change"}: ${reason}`));
  const size = judged.some(({ missing }) => missing.length > 0) ? "neither" as const : deficits.length > 0 ? "quick" as const : "full" as const;
  const fullMissing = [...deficits, ...(setup.reviewers.size === 0 ? [missingSetup] : [])];
  return { files, judged, size, fullMissing, excludedPaths: changed.filter((path) => !needsReader(path)),
    ...(setup.reported && (!unknownCompany || companies.size >= 2) && { oneCompany: companies.size <= 1 }) };
}

/** Whether a reviewer said something that a recorded round has to judge. */
export const gaveAnswer = (seat: Readonly<{ status: string }>) => seat.status === "reviewed" || seat.status === "under_delivered";
/** Whether a run gave a review that a recorded round has to judge. */
export type ReviewAnswer = Pick<CountRun["seats"][number], "seatId" | "status" | "verdict">;
export const gaveReview = (run: { readonly seats: readonly ReviewAnswer[] }) => run.seats.some((seat) =>
  gaveAnswer(seat) && (seat.verdict === "SHIP" || seat.verdict === "HOLD" ||
    typeof seat.seatId !== "string" || !knownSeat(seat.seatId)?.optionalWithoutVerdict));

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

function declinesBySeat(rounds: readonly CountRound[], runSeats: ReadonlyMap<string, CountRun["seats"]>) {
  const declined = new Map<string, DeclinedHold>();
  for (const entry of rounds.flatMap(round => round.declinedHolds)) {
    const id = heldSeatId(runSeats.get(keyOf(entry)) ?? [], entry.reviewer);
    if (id !== undefined && !declined.has(holdKey(entry, id))) declined.set(holdKey(entry, id), entry);
  }
  return declined;
}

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
  const runSeats = new Map(all.map(run => [keyOf(run), run.seats]));
  const declined = declinesBySeat(input.rounds, runSeats);
  const voted = voters(seats, standing, declined);
  const { files, judged, size, fullMissing, excludedPaths, oneCompany } = coverage(input, seats, voted);
  const findings = findingsOf(all, input.rounds);
  const unknown = [...new Set(all.flatMap((run) => run.seats)
    .filter((seat) => seat.verdict !== null && knownSeat(seat.seatId) === undefined).map((seat) => `${seat.seatId} answered and is not on the reviewer list`))];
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
    openHolds: voted.filter(voter => voter.effective === "HOLD").flatMap(voter => voter.seats
      .filter(seat => seat.word === "HOLD" && !declined.has(holdKey(seat, seat.seatId)))
      .map(seat => ({
        machine: seat.machine, runId: seat.runId,
        reviewer: heldSeatId(runSeats.get(keyOf(seat)) ?? [], seat.recordedReviewer) === seat.seatId
          ? seat.recordedReviewer : seat.seatId,
      }))),
    unrecordedRuns: findings.unrecordedRuns,
    files: files.map(({ path, readers }) => ({ path, readers: readers.filter((voter) => !voter.aside).map((voter) => voter.reviewer) })),
    creditedRuns: [...new Map(voted.flatMap(({ seats: voters }) => voters.filter(({ inGroup }) => inGroup)
      .map(({ machine, runId }) => ({ machine, runId }))).map((run) => [keyOf(run), run])).values()],
    excludedPaths,
    readFiles: [...new Set(voted.filter(({ aside }) => !aside).flatMap(({ read }) => [...read]))],
    ...(first && { commit: first.commit, targetBranch: first.targetBranch, mergeBase: first.mergeBase }),
    ...(oneCompany !== undefined && { oneCompany }),
  };
}

/** Whether this seat ID and that one are the same reviewer. */
export const reviewSeatCompany = (id: string) => knownSeat(id)?.company ?? undefined;
export const sameReviewer = (left: string, right: string) => reviewerOf(left) !== undefined && reviewerOf(left) === reviewerOf(right);
