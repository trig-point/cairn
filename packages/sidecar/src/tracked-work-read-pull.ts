import { isDeepStrictEqual } from "node:util";
import { countsTowardPrSize, DEFAULT_MAX_PR_LINES, MAY_START_LIMIT_MS, READINESS_CONFIG_PATH, readinessConfigSchema,
  PULL_REQUEST_MERGE_MAX_REPLY_BYTES, pullTitleBodyDigest, PULL_REQUEST_MERGE_CHECK_DEADLINE_MS, READINESS_CHECK_NAMES,
  type MergeCheckAnswer, type LinearTicket, type MayMergeAnswer, type PullVerification, type ReadinessChecks } from "@cairn/contract";
import type { MergeReason, MergeStopSubject } from "@cairn/contract/lifted-stops";
import type { ExternalRef, ScopeFor, SourceSnapshot } from "@cairn/contract/tracked-work";
import { GITHUB_COMPARE_FILE_LIMIT, type MergeReview } from "@cairn/contract/review-history-tools";
import { DESIGN_MERGE_WAIT_MS, unreadDecision, type PullDesignDecisionReader } from "./design-decision-pull.ts";
export type { PullDesignDecisionReader } from "./design-decision-pull.ts";
import { readMergeReview, type HostReviewRead } from "./host-review-reads.ts";
import type { LeaseScheduler } from "./lease/index.ts";
import type { LiftedStopStore } from "./lifted-stops.ts";
import type { chooseTicketConnection, TicketRead } from "./linear-ticket-lookup.ts";
import { readReadinessChecks, type CommitAddress } from "./readiness-checks-reader.ts";
import type { ObserveCheckRuns } from "./readiness-checks.ts";
import { recordPullVerification, requiredCheckKey, type CheckRuns, type PullPacketInput } from "./readiness-packet-producers.ts";
import { evaluateMayMerge, readinessWait, type PrSizeReading } from "./may-merge.ts";
import { mergeEnforcement, mergePlan, mergeRepository, mergeRepositoryFields } from "./pull-request-merge-check.ts";
import { filedAddress, presentAddress, storedRepositoryNames } from "./repository-names.ts";
import type { KeptReads } from "./operator-lookup.ts";
import { READINESS_HEAD_QUERY, record, REVISION, type GitHubMergeReader } from "./tracked-work-github.ts";
import type { Meter } from "./tracked-work-may-start.ts";
import { PULL_REQUEST_REF } from "./tracked-work-page.ts";
import { readRequiredBranch } from "./tracked-work-required-checks.ts";
import { newestConfirmed, refKey } from "./tracked-work-state.ts";
import type { BranchChecks, TrackedWorkStore } from "./tracked-work-store.ts";

type NotRead = Readonly<{ kind: "not-read"; reason: string }>;
type Fact<Value> = NotRead | Readonly<{ kind: "read"; value: Value; readAt: string }>;
type ReviewRound = NonNullable<SourceSnapshot<"reviews">["pullRequests"][number]["round"]>;
type Review = Readonly<{ kind: "round"; round: ReviewRound }> | Readonly<{ kind: "none-for-this-commit"; olderCommit: string | null }>;
type Link = Readonly<{ key: string; readAt: string }>;
type Ticket = Readonly<{ kind: "no-stored-link" }> | Readonly<{ kind: "linked"; link: Link; state: Fact<LinearTicket>; otherLinksNotRead?: string }>;
type MergeCheck = Extract<MergeCheckAnswer, { kind: "reading" }>;
type Checks = Extract<BranchChecks, { checks: unknown }>["checks"];
type CheckFact = Fact<ReadinessChecks> & { runs?: CheckRuns; observedAt?: string };

type PendingMerge = Readonly<{ repositoryId: number; read: () => MergeCheck | NotRead }>;
export type FreshPullReading = NotRead
  | Readonly<{ kind: "changed"; firstCommit: string; lastCommit: string; firstBranch: string; lastBranch: string }>
  | Readonly<{ kind: "reading"; repository?: string; state?: string; commit: string; branch: string; headReadAt: string; verifiedAt: string;
      baseTip?: string;
      required: Fact<Checks>; checks: Fact<ReadinessChecks>; review: Fact<Review>; ticket: Fact<Ticket>;
      mayMerge: MayMergeAnswer; rawReasons?: readonly MergeReason[]; mergeCheck?: PendingMerge; verification?: PullVerification }>;

type BackgroundRead = Readonly<{
  review: { value: MergeReview; readAt: string };
  prSize: PrSizeReading;
  required: { value: BranchChecks; readAt: string };
  ownApp: number | null;
  signal: AbortSignal;
}>;
export type ReadPullNow = (repository: string, number: number, meter?: Meter, background?: BackgroundRead, expectedHead?: string) => Promise<FreshPullReading>;
type Options = Readonly<{
  github: Pick<GitHubMergeReader, "freshSource" | "verifyPullHead"> | undefined;
  reviews: HostReviewRead | undefined;
  store: () => TrackedWorkStore | undefined;
  lifts?: Pick<LiftedStopStore, "list"> | undefined;
  onReading?: ((repository: string, number: number, reading: FreshPullReading) => void) | undefined;
  linkScopesToRead: (project: ExternalRef) => readonly { issueRef: ExternalRef; scope: ScopeFor<"links" | "open-links"> }[];
  ticketReads: KeptReads<TicketRead>;
  choose: (teamKey: string) => ReturnType<typeof chooseTicketConnection>;
  schedule: LeaseScheduler;
  shutdown: AbortSignal;
  diagnostics: (error: unknown) => void;
  now?: () => Date;
  omitLinear?: boolean;
  designDecision?: PullDesignDecisionReader | undefined;
  verificationPackets?: (() => Parameters<typeof recordPullVerification>[0]) | undefined;
  merge?: Readonly<{ app: (owner: string, accountId: unknown) => Promise<number | null>; switchEnabled: (repositoryId: number) => boolean;
    kept: (subject: MergeStopSubject) => MergeCheck["keptAnswer"]; decisionsHash?: () => string }>;
}>;

const MAX_IN_FLIGHT = 2;
export const BACKGROUND_PULL_DISPLACED = "Displaced by an interactive read";
const VERIFY_RESERVE_MS = 2_000;
const notRead = (reason: string): NotRead => ({ kind: "not-read", reason });
const read = <Value>(value: Value, readAt: string): Fact<Value> => ({ kind: "read", value, readAt });
function waitWithin(schedule: LeaseScheduler, milliseconds: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cancel = schedule(milliseconds, () => {
      signal.removeEventListener("abort", stop);
      resolve(true);
    });
    const stop = () => {
      cancel();
      resolve(false);
    };
    signal.addEventListener("abort", stop, { once: true });
  });
}
type GitHub = ReturnType<GitHubMergeReader["freshSource"]>;
type HeadReading = CommitAddress & Readonly<{ state?: string; baseTip?: string; titleBodyDigest?: string; pullText?: { title: string; body: string };
  repository?: NonNullable<ReturnType<typeof mergeRepository>>; mergeable?: string; inQueue?: boolean }>;
type VerifiedHead = Extract<Fact<HeadReading>, { kind: "read" }>;

function compareVerifiedHead(first: VerifiedHead, last: VerifiedHead, background: BackgroundRead | undefined) {
  const { head, base, baseTip } = first.value;
  const current = last.value;
  if (head !== current.head || base !== current.base) {
    return { kind: "changed" as const, firstCommit: head, lastCommit: current.head, firstBranch: base, lastBranch: current.base };
  }
  return {
    kind: "verified" as const,
    reuseReview: baseTip === current.baseTip && (background === undefined ||
      (background.review.value.baseTip === current.baseTip && background.review.value.head === head && background.review.value.targetBranch === base)),
  };
}
async function head(github: Pick<GitHub, "query">, owner: string, name: string, number: number, merge: boolean, decision: boolean): Promise<Fact<HeadReading>> {
  const query = (merge ? READINESS_HEAD_QUERY.replace("nameWithOwner", mergeRepositoryFields).replace("baseRefOid state", "baseRefOid state mergeable isInMergeQueue") : READINESS_HEAD_QUERY)
    .replace("baseRefOid", decision ? "baseRefOid title body" : "baseRefOid");
  const reply = await github.query({ query, variables: { owner, name, number } });
  if ("failure" in reply) return notRead(reply.failure);
  if (reply.errors.length > 0) return notRead("GitHub could not read the pull request");
  const repository = record(reply.data.repository);
  const pull = record(repository?.pullRequest);
  const commit = pull?.headRefOid;
  const branch = pull?.baseRefName;
  const baseTip = typeof pull?.baseRefOid === "string" && REVISION.test(pull.baseRefOid) ? pull.baseRefOid : undefined;
  const state = typeof pull?.state === "string" && pull.state.length > 0 ? pull.state : undefined;
  if (typeof repository?.nameWithOwner !== "string" || repository.nameWithOwner.toLowerCase() !== `${owner}/${name}` ||
    typeof commit !== "string" || !REVISION.test(commit) || typeof branch !== "string" || branch.length === 0) {
    return notRead("GitHub did not identify the pull request and its head");
  }
  const identity = merge ? mergeRepository(repository, `${owner}/${name}`) : undefined;
  if (merge && typeof identity?.accountId !== "number") return notRead("GitHub repository identity could not be read");
  const titleBodyDigest = decision ? await pullTitleBodyDigest(pull?.title, pull?.body) : undefined;
  return read({ owner, name, number, head: commit, base: branch, ...(baseTip && { baseTip }), ...(state && { state }),
    ...(titleBodyDigest && { titleBodyDigest, pullText: { title: pull!.title as string, body: (pull!.body as string | null) ?? "" } }),
    ...(identity && { repository: identity, mergeable: String(pull?.mergeable), inQueue: pull?.isInMergeQueue === true }) }, reply.readAt.toISOString());
}

type LineCount = { kind: "read"; value: number } | NotRead;
type PullDiff = Readonly<{ mergeBase: string; headFiles?: string[]; lines: LineCount }>;
const lineCount = (value: number): LineCount => ({ kind: "read", value });
const validLineCount = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function changedLines(files: unknown): LineCount {
  if (!Array.isArray(files)) return notRead("GitHub did not return comparison files");
  if (files.length >= GITHUB_COMPARE_FILE_LIMIT) return notRead("GitHub may have truncated the comparison files");
  let lines = 0;
  for (const row of files as unknown[]) {
    const file = record(row);
    if (typeof file?.filename !== "string" || !file.filename) return notRead("GitHub returned an invalid comparison file");
    const previous = file.previous_filename;
    if (file.status === "renamed" && (typeof previous !== "string" || !previous)) return notRead("GitHub did not name a renamed file");
    if (!countsTowardPrSize(file.filename) && !(file.status === "renamed" && typeof previous === "string" && countsTowardPrSize(previous))) continue;
    if (!validLineCount(file.additions) || !validLineCount(file.deletions)) return notRead("GitHub returned invalid line counts");
    lines += file.additions + file.deletions;
  }
  return validLineCount(lines) ? lineCount(lines) : notRead("GitHub returned an invalid line total");
}
export async function pullDiff(github: Pick<GitHub, "rest">, repository: string, head: string, baseTip: string | undefined): Promise<PullDiff | undefined> {
  if (baseTip === undefined || !REVISION.test(baseTip) || !REVISION.test(head)) return undefined;
  const answer = await github.rest(`/repos/${repository}/compare/${baseTip}...${head}`);
  if ("failure" in answer) return undefined;
  const body = record(answer.body);
  const base = record(body?.merge_base_commit)?.sha;
  if (record(body?.base_commit)?.sha !== baseTip || typeof base !== "string" || !REVISION.test(base)) return undefined;
  const rows: unknown[] | undefined = Array.isArray(body?.files) && body.files.length < GITHUB_COMPARE_FILE_LIMIT ? body.files : undefined;
  const files = rows?.flatMap((row) => {
    const file = record(row);
    if (typeof file?.filename !== "string" || !file.filename) return [null];
    if (file.status !== "renamed") return [file.filename];
    return typeof file.previous_filename === "string" && file.previous_filename ? [file.filename, file.previous_filename] : [null];
  });
  return { mergeBase: base, lines: changedLines(body?.files), ...(files?.every((file) => file !== null) && { headFiles: [...new Set(files)].sort() }) };
}

export async function readPrLineLimit(github: Pick<GitHub, "rest">, repository: string, baseTip: string): Promise<LineCount> {
  const answer = await github.rest(`/repos/${repository}/contents/${READINESS_CONFIG_PATH}?ref=${baseTip}`);
  if ("failure" in answer) return answer.failure === "http-404" ? lineCount(DEFAULT_MAX_PR_LINES)
    : notRead(`Could not read ${READINESS_CONFIG_PATH}: ${answer.failure}`);
  const file = record(answer.body);
  if (file?.type !== "file" || file.encoding !== "base64" || typeof file.content !== "string") return notRead(`Could not read ${READINESS_CONFIG_PATH} as a file`);
  try {
    const parsed = readinessConfigSchema.safeParse(JSON.parse(Buffer.from(file.content, "base64").toString("utf8")));
    if (parsed.success) return lineCount(parsed.data.maxPrLines);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return notRead(`Invalid ${READINESS_CONFIG_PATH}`);
}

export function prSizeReading(diff: PullDiff | undefined, limit: LineCount | undefined): PrSizeReading {
  if (diff === undefined) return notRead("Could not verify the GitHub comparison");
  if (diff.lines.kind === "not-read") return diff.lines;
  if (limit === undefined) return notRead(`Could not read ${READINESS_CONFIG_PATH}`);
  return limit.kind === "not-read" ? limit : { kind: "read", lines: diff.lines.value, limit: limit.value };
}

async function review(options: Options, diff: PullDiff | undefined, repository: string, address: HeadReading, now: () => Date, signal: AbortSignal) {
  if (options.reviews === undefined) return notRead("Review store is not configured");
  const result = await readMergeReview(options.reviews, { repository, number: address.number, head: address.head, targetBranch: address.base,
    ...(address.baseTip && { baseTip: address.baseTip }), ...(diff && { mergeBase: diff.mergeBase }), ...(diff?.headFiles && { headFiles: diff.headFiles }) }, signal);
  return "reason" in result ? notRead(result.reason) : read(result.value, now().toISOString());
}

function displayReview(fact: Awaited<ReturnType<typeof review>>): Fact<Review> {
  if (fact.kind === "not-read") return fact;
  const { round, head } = fact.value;
  return read(round?.commit === head ? { kind: "round", round }
    : { kind: "none-for-this-commit", olderCommit: round?.commit ?? null }, fact.readAt);
}

async function pullChecks(github: GitHub, options: Options, address: HeadReading, required: Fact<Checks>,
  ownApp: number | null, signal: AbortSignal, now: () => Date): Promise<CheckFact> {
  const observedAt = now().toISOString();
  const runs = new Map<string, Parameters<ObserveCheckRuns>[1]>();
  const answer = await readReadinessChecks(
    { ...github, wait: (milliseconds) => waitWithin(options.schedule, milliseconds, signal) },
    address, required.kind === "read" ? { checks: required.value } : { failure: required.reason }, ownApp,
    options.verificationPackets && ((check, observed) => runs.set(requiredCheckKey(check), observed)),
  );
  return answer.answer === "list-not-read" ? notRead(answer.reason) : { ...read(answer, now().toISOString()), runs, observedAt };
}

function finalCheckFacts(head: VerifiedHead, checks: Fact<ReadinessChecks>): Fact<ReadinessChecks> {
  if (checks.kind !== "read" || checks.value.answer === "conflict" || checks.value.answer === "list-not-read") return checks;
  const { mergeable, inQueue } = head.value;
  if (mergeable === "CONFLICTING") return read({ answer: "conflict" }, head.readAt);
  const current = { ...checks.value };
  delete current.inQueue; delete current.conflictUnknown;
  return read({ ...current, ...(inQueue && { inQueue: true }), ...(mergeable !== "MERGEABLE" && { conflictUnknown: true }) }, head.readAt);
}

function verifiedFields({ state, baseTip }: HeadReading, previousState: string | undefined) {
  const currentState = state ?? previousState;
  return { ...(currentState !== undefined && { state: currentState }), ...(baseTip && { baseTip }) };
}

function verifyReread(pinned: VerifiedHead, verified: Fact<HeadReading>) {
  if (verified.kind === "not-read") return verified;
  const change = compareVerifiedHead(pinned, verified, undefined);
  if (change.kind === "changed") return change;
  return change.reuseReview ? verified : notRead("The target moved while rereading the checks");
}

function knownTickets(store: TrackedWorkStore, project: ExternalRef, members: SourceSnapshot<"membership">["members"], expected: readonly ExternalRef[]) {
  const known = new Map(members.flatMap((member) => member.presence === "present"
    ? [[refKey(member.issueRef), { issueRef: member.issueRef, identifier: member.identifier }] as const] : []));
  const outside = new Map([...store.outsideTickets(project.connectionId).values()].flatMap(({ answer }) =>
    answer?.ticket ? [[answer.ticket.issueId, answer.ticket.key] as const] : []));
  for (const issueRef of expected) {
    const key = refKey(issueRef);
    if (!known.has(key)) known.set(key, { issueRef, identifier: outside.get(issueRef.externalId) ?? issueRef.externalId });
  }
  return known.values();
}

function linkedTickets(store: TrackedWorkStore, address: string, linkScopesToRead: Options["linkScopesToRead"]) {
  const names = storedRepositoryNames(store);
  const filed = filedAddress(address, names).toLowerCase();
  const links = new Map<string, Link>();
  let reason: string | undefined;
  let oldest: string | undefined;
  const include = (at: string) => { if (oldest === undefined || at < oldest) oldest = at; };
  store.withObservationRows(() => {
    for (const { projectRef } of store.listItems()) {
      const membership = store.readObservation(projectRef, { role: "membership" });
      const confirmed = "confirmed" in membership ? membership.confirmed : null;
      if (confirmed === null || !("latest" in membership) || membership.latest.outcome === "failed") {
        reason ??= `Membership of ${projectRef.externalId} was not read`;
      } else include(confirmed.readAt);
      const expected = linkScopesToRead(projectRef);
      const known = [...knownTickets(store, projectRef, confirmed?.snapshot?.members ?? [], expected.map(({ issueRef }) => issueRef))];
      for (const { issueRef, scope } of expected) {
        const row = store.readObservation(issueRef, scope);
        if (!("latest" in row) || row.latest.outcome !== "read" || row.confirmed?.outcome !== "read") {
          const identifier = known.find((ticket) => refKey(ticket.issueRef) === refKey(issueRef))?.identifier ?? issueRef.externalId;
          reason ??= `Pull request links of ${identifier} were not read`;
        } else include(row.confirmed.readAt);
      }
      for (const { issueRef, identifier } of known) {
        const key = refKey(issueRef);
        const rows = [...store.listObservations("open-links", issueRef), ...store.listObservations("links", issueRef)];
        const newest = newestConfirmed<"open-links" | "links">(rows);
        if (newest?.outcome === "read" && newest.snapshot.links.some(({ prRef }) =>
          filedAddress(prRef.externalId, names).toLowerCase() === filed)) {
          links.set(key, { key: identifier, readAt: newest.readAt });
        }

      }
    }
  });
  return { links: [...links.values()], reason, oldest };
}

export function createReadPullNow(options: Options): ReadPullNow {
  const now = options.now ?? (() => new Date());
  let running = 0;
  let asked = 0;
  let backgroundRun: { stop: AbortController; done: PromiseWithResolvers<void> } | undefined;
  return async (repository, number, meter, background, expectedHead) => {
    const merge = expectedHead === undefined ? undefined : options.merge;
    if (running >= MAX_IN_FLIGHT || (background !== undefined && backgroundRun !== undefined)) return notRead("busy");
    const githubReader = options.github;
    if (githubReader === undefined) return notRead("GitHub reader is not configured");
    const runMetered = <Value>(work: () => Value): Value => (meter === undefined ? work() : meter(work));
    const names = runMetered(() => storedRepositoryNames(merge === undefined ? options.store() : undefined));
    const match = PULL_REQUEST_REF.exec(presentAddress(`${repository}#${number}`, names).toLowerCase());
    if (match === null || Number(match[3]) !== number) return notRead("Invalid pull request");
    const owner = match[1]!;
    const name = match[2]!;
    const present = `${owner}/${name}`;
    const ownRun = background === undefined ? undefined : { stop: new AbortController(), done: Promise.withResolvers<void>(), signal: background.signal };
    if (ownRun === undefined) running++;
    else backgroundRun = ownRun;
    if (ownRun === undefined && running === MAX_IN_FLIGHT && backgroundRun !== undefined) {
      const displaced = backgroundRun;
      displaced.stop.abort();
      await displaced.done.promise;
    }
    const limit = new AbortController();
    const sources = new AbortController();
    const mergeLimit = new AbortController();
    const cancelMerge = merge && options.schedule(PULL_REQUEST_MERGE_CHECK_DEADLINE_MS - VERIFY_RESERVE_MS, () => mergeLimit.abort());
    const mergeSignal = AbortSignal.any([options.shutdown, mergeLimit.signal]);
    const cancel = options.schedule(MAY_START_LIMIT_MS, () => limit.abort());
    const cancelSources = options.schedule(MAY_START_LIMIT_MS - VERIFY_RESERVE_MS, () => sources.abort());
    const backgroundSignals = ownRun === undefined ? [] : [ownRun.stop.signal, ownRun.signal];
    const signal = AbortSignal.any([limit.signal, options.shutdown, ...backgroundSignals]);
    const sourceSignal = AbortSignal.any([signal, sources.signal]);
    const sourcesScope = {}, mergeScope = {};
    const scopeOf = (phase: AbortSignal) => phase === sourceSignal || phase === signal || phase === limit.signal ? sourcesScope
      : phase === mergeSignal ? mergeScope : phase;
    const openSteps = new Map<object, string[]>(), timedOutSteps = new Map<object, string[]>();
    const joinStepNames = (steps: readonly string[]) => steps.length === 1 ? steps[0]!
      : steps.length === 2 ? `${steps[0]} and ${steps[1]}` : `${steps.slice(0, -1).join(", ")} and ${steps.at(-1)}`;
    const timeoutReason = (phase: AbortSignal, step?: string) => {
      const scope = scopeOf(phase);
      const open = [...new Set(openSteps.get(scope) ?? [])];
      const steps = timedOutSteps.get(scope) ?? (open.length > 0 ? open : step === undefined ? [] : [step]);
      if (!timedOutSteps.has(scope)) timedOutSteps.set(scope, steps);
      return notRead(steps.length === 0 ? "Read timed out" : `Read timed out during ${joinStepNames(steps)}`);
    };
    const stopReason = (step?: string, phase: AbortSignal = sourceSignal) => {
      if (ownRun?.stop.signal.aborted === true) return notRead(BACKGROUND_PULL_DISPLACED);
      if (options.shutdown.aborted) return notRead("Host stopped the read");
      return timeoutReason(phase, step);
    };
    const within = async <Value>(work: () => Promise<Fact<Value>>, phase = sourceSignal, step?: string): Promise<Fact<Value>> => {
      if (phase.aborted) return stopReason(step, phase);
      const scope = scopeOf(phase);
      if (step !== undefined) openSteps.set(scope, [...(openSteps.get(scope) ?? []), step]);
      const stopped = Promise.withResolvers<NotRead>();
      const stop = () => stopped.resolve(stopReason(step, phase));
      phase.addEventListener("abort", stop, { once: true });
      try {
        return await Promise.race([stopped.promise, work()]);
      } catch (error) {
        options.diagnostics(error);
        return notRead("Source read failed");
      } finally {
        phase.removeEventListener("abort", stop);
        if (step !== undefined) {
          const open = openSteps.get(scope) ?? [];
          open.splice(Math.max(0, open.indexOf(step)), 1);
        }
      }
    };
    const request = ++asked;
    const share = background === undefined ? "readiness" : "readiness-background";
    const initial = async () => {
      const github = githubReader.freshSource(owner, sourceSignal, share);
      const first = await within(() => head(github, owner, name, number, merge !== undefined, options.designDecision !== undefined), sourceSignal, "the pull request");
      if (first.kind === "not-read") return first;
      const address = first.value;
      if (merge !== undefined && (address.head !== expectedHead || address.state !== "OPEN")) return notRead("Pull request is closed or its head changed");
      const pullFacts = (source: GitHub, target: HeadReading, phase: AbortSignal) => {
        const diff = pullDiff(source, present, target.head, target.baseTip);
        return [
          within(async () => review(options, await diff, present, target, now, phase), phase, "the review"),
          within(async () => {
            const compared = await diff;
            const limit = compared?.lines.kind === "read" && target.baseTip !== undefined
              ? await readPrLineLimit(source, present, target.baseTip) : undefined;
            return read(prSizeReading(compared, limit), now().toISOString());
          }, phase, "the comparison"),
        ] as const;
      };
      const [readingReview, readingSize] = background === undefined ? pullFacts(github, address, sourceSignal)
        : [Promise.resolve(read(background.review.value, background.review.readAt)), Promise.resolve(read(background.prSize, first.readAt))];
      const readingTicket = (async (): Promise<Fact<Ticket>> => {
        if (background !== undefined || options.omitLinear === true) return notRead("Linear lookup omitted");
        const store = options.store();
        if (store === undefined) return notRead("Tracked work is unavailable");
        const { links, reason, oldest } = runMetered(() => linkedTickets(store, `${present}#${number}`, options.linkScopesToRead));
        const [link] = links;
        if (links.length > 1) return notRead("Two tracked tickets link the pull request");
        if (link === undefined) {
          return reason !== undefined ? notRead(reason) : oldest === undefined ? notRead("No tracked membership has been read")
            : read({ kind: "no-stored-link" }, oldest);
        }
        const state = await within(async (): Promise<Fact<LinearTicket>> => {
          const chosen = options.choose(link.key.slice(0, link.key.lastIndexOf("-")));
          if ("refusal" in chosen) return notRead(chosen.refusal);
          const answer = await options.ticketReads.read(chosen.scope, `fresh pull ${request}`,
            async (readSignal) => ({ value: await chosen.reader.readTicket(link.key, readSignal), keep: false }), sourceSignal);
          if (answer === undefined || answer.dropped()) return sourceSignal.aborted ? stopReason("the ticket", sourceSignal) : notRead("Linear connection changed");
          const result = answer.value;
          return result.kind === "read" ? read(result.ticket, now().toISOString()) : notRead("reason" in result ? result.reason : result.kind);
        }, sourceSignal, "the ticket");
        return read({ kind: "linked", link, state, ...(reason === undefined ? {} : { otherLinksNotRead: reason }) }, link.readAt);
      })().catch((error: unknown) => {
        options.diagnostics(error);
        return notRead("Tracked ticket links could not be read");
      });
      const required = await within(async () => {
        const answer = background?.required.value ?? await readRequiredBranch(github, present, number, address.base);
        return "failure" in answer ? notRead(answer.failure) : read(answer.checks, background?.required.readAt ?? now().toISOString());
      }, sourceSignal, "the branch rules");
      const app = merge && await within(async () => read(await merge.app(owner, address.repository?.accountId), now().toISOString()), sourceSignal, "the GitHub App");
      if (app?.kind === "not-read") return app.reason.startsWith("Read timed out") ? app : notRead("GitHub App ID could not be read");
      const ownApp = app?.value ?? background?.ownApp ?? null;
      const checks: CheckFact = merge !== undefined && required.kind === "read" && required.value.length === 0
        ? read({ answer: "nothing-required" } satisfies ReadinessChecks, now().toISOString())
        : await within(() => pullChecks(github, options, address, required, ownApp, sourceSignal, now), sourceSignal, "the last check");
      const [reviewFact, ticketFact, sizeFact] = await Promise.all([readingReview, readingTicket, readingSize]);
      return { kind: "facts" as const, first, required, ownApp, checks, reviewFact, ticketFact, sizeFact, pullFacts };
    };
    const readDecision = async (subject: MergeStopSubject, target: HeadReading, mode: "live" | "cached", phase: AbortSignal, warm = false) => {
      const provider = options.designDecision;
      if (provider === undefined) return mode === "cached" ? { reasons: [] } : unreadDecision("Design decision reader is unavailable");
      const { baseTip, titleBodyDigest, pullText } = target;
      const reading = await within(async () => read(await provider({ subject, mode, signal: phase,
        ...(baseTip && { baseTip }), ...(titleBodyDigest && { titleBodyDigest }), ...(pullText && { pullText }), warm }), now().toISOString()), phase, "the design decisions");
      return reading.kind === "read" ? reading.value : unreadDecision(`Design decisions could not be read (${reading.reason})`);
    };
    const finishMerge = async (merge: NonNullable<Options["merge"]>, result: Extract<FreshPullReading, { kind: "reading" }>,
      previous: VerifiedHead, first: VerifiedHead, required: Fact<Checks>, ownApp: number | null, subject: MergeStopSubject,
      verify: (phase?: AbortSignal) => Promise<Fact<HeadReading>>, reviewRead: Awaited<ReturnType<typeof review>>,
      judge: (head: VerifiedHead, lifts: ReturnType<LiftedStopStore["list"]>, reasons?: readonly MergeReason[]) => ReturnType<typeof evaluateMayMerge>,
      recordPackets: (head: VerifiedHead, need: PullPacketInput["need"], decisions: PullPacketInput["decisions"]) => PullVerification | undefined): Promise<FreshPullReading> => {
      const identity = previous.value.repository;
      if (identity === undefined) return notRead("Merge evidence could not be read");
      if (options.reviews !== undefined && reviewRead.kind !== "read")
        return reviewRead.reason.startsWith("Read timed out") ? reviewRead : notRead("Merge evidence could not be read");
      if (required.kind !== "read") return required.reason.startsWith("Read timed out") ? required : notRead("Merge evidence could not be read");
      const enabled = () => runMetered(() => merge.switchEnabled(identity.repositoryId));
      const readLifts = () => runMetered(() => options.lifts?.list(subject));
      const initialLifts = readLifts();
      if (initialLifts === undefined) return notRead("Lifted stops could not be read");
      const source = githubReader.freshSource(owner, mergeSignal, share);
      const plan = await within(async () => read(await mergePlan(source, identity, required.value), now().toISOString()), mergeSignal, "the merge plan");
      if (plan.kind === "not-read") return plan;
      const stopped = mergeEnforcement(plan.value, required.value, ownApp, enabled()).stops === "on"
        && judge(previous, initialLifts).answer.answer === "waits";
      const decisionsHash = stopped ? undefined : runMetered(() => merge.decisionsHash?.());
      const compliance = new AbortController();
      const cancelDecision = options.schedule(DESIGN_MERGE_WAIT_MS, () => compliance.abort());
      const decision = stopped ? undefined : await readDecision(subject, previous.value, "live",
        AbortSignal.any([mergeSignal, compliance.signal])).finally(cancelDecision);
      if (stopped) cancelDecision();
      // The merge limit firing during the design read must not be renamed by the final block that never ran.
      const decisionTimedOut = mergeSignal.aborted && decision?.reasons.some(reason => reason.kind === "design-decision-not-read"
        && reason.cause?.includes("Read timed out during the design decisions") === true);
      if (decisionTimedOut) return notRead("Read timed out during the design decisions");
      const final = await within(async () => {
        const rules = await readRequiredBranch(source, present, number, subject.targetBranch);
        if ("failure" in rules || !isDeepStrictEqual(required.value, rules.checks)) return notRead("Target branch rules changed or could not be read");
        return await merge.app(owner, identity.accountId) === ownApp ? read(await mergePlan(source, identity, rules.checks), now().toISOString())
          : notRead("GitHub App changed while reading readiness");
      }, mergeSignal, "the final re-reading");
      if (final.kind === "not-read") return final;
      const verified = verifyReread(previous, await verify(mergeSignal));
      if (verified.kind !== "read") return verified;
      if (verified.value.state !== "OPEN" || !isDeepStrictEqual(identity, verified.value.repository) ||
        !isDeepStrictEqual(identity, first.value.repository) || previous.value.titleBodyDigest !== verified.value.titleBodyDigest) return notRead("Pull request or repository changed");
      return { ...result, mergeCheck: { repositoryId: identity.repositoryId, read: () => {
        const enforcement = mergeEnforcement(final.value, required.value, ownApp, enabled());
        const lifts = readLifts();
        if (lifts === undefined) return notRead("Lifted stops could not be read");
        const currentHash = runMetered(() => merge.decisionsHash?.());
        const latest = decision === undefined ? unreadDecision("Design decisions were skipped because merge stops were holding")
          : decisionsHash !== currentHash || (decision.decisionsHash !== currentHash && (decision.decisionsHash !== undefined || decision.reasons[0]?.kind !== "design-decision-not-read"))
            ? unreadDecision("Design decisions changed during the merge check")
            : decision.stillEligible?.() === false ? unreadDecision("Model eligibility changed during the merge check") : decision;
        const { reasons, designDecisionAdvisories, designDecisionExcludedFiles } = latest;
        const judged = judge(verified, lifts, reasons);
        const answer = enforcement.diagnostic === undefined || reasons.length > 0 ? judged.answer : readinessWait(enforcement.diagnostic, judged.answer.factsAt);
        const mayMerge = { ...answer, ...(currentHash !== undefined && { decisionsHash: currentHash }) };
        const { baseTip, titleBodyDigest } = verified.value;
        const verification = recordPackets(verified, judged.answer.reviewNeed, decision === undefined ? undefined : latest);
        const displayed = enforcement.stops === "off" && judged.designDecision === "none" && baseTip && titleBodyDigest
          ? { ...mayMerge, answer: "may-merge" as const } : mayMerge;
        const reply: MergeCheck = { kind: "reading", repository: identity.repository, repositoryId: identity.repositoryId, pr: number,
          state: "OPEN", headSha: verified.value.head, targetBranch: subject.targetBranch, ...enforcement, designDecisionAdvisories, designDecisionExcludedFiles,
          baseTip, titleBodyDigest, designDecision: judged.designDecision,
          mayMerge, ...(verification === undefined ? {} : { verification }),
          rawReasons: judged.rawReasons, keptAnswer: runMetered(() => merge.kept(subject)) };
        if (Buffer.byteLength(JSON.stringify(reply)) >= PULL_REQUEST_MERGE_MAX_REPLY_BYTES - 1024) return notRead("Merge evidence is too large");
        options.onReading?.(repository, number, { ...result, mayMerge: displayed, rawReasons: judged.rawReasons, ...(verification === undefined ? {} : { verification }) });
        return reply;
      } } };
    };
    const finish = async (facts: Extract<Awaited<ReturnType<typeof initial>>, { kind: "facts" }>) => {
      const { first, required, ownApp, checks, reviewFact, ticketFact, sizeFact, pullFacts } = facts;
      const address = first.value;
      cancelSources();
      const verify = (phase = signal) => within(() => head({ query: (call) => githubReader.verifyPullHead(owner, call, phase, share) },
        owner, name, number, merge !== undefined, options.designDecision !== undefined), phase, "the final re-reading");
      const last = await verify();
      if (last.kind === "not-read") return last;
      const verification = compareVerifiedHead(first, last, background);
      if (verification.kind === "changed") return verification;
      const subject: MergeStopSubject = {
        kind: "merge", repository: present, number: address.number, targetBranch: address.base, commit: address.head.toLowerCase(),
      };
      const reread = async () => {
        const current = githubReader.freshSource(owner, signal, share);
        const [currentReview, currentSize, currentChecks]: [Awaited<ReturnType<typeof review>>, Fact<PrSizeReading>, CheckFact] = await Promise.all([
          ...pullFacts(current, last.value, signal),
          merge !== undefined && required.kind === "read" && required.value.length === 0 ? checks
            : within(() => pullChecks(current, options, last.value, required, ownApp, signal, now), signal, "the last check"),
        ]);
        return { currentReview, currentSize, currentChecks, verified: verifyReread(last, await verify()) };
      };
      const { currentReview, currentSize, currentChecks, verified } = verification.reuseReview
        ? { currentReview: reviewFact, currentSize: sizeFact, currentChecks: checks, verified: last } : await reread();
      if (verified.kind !== "read") return verified;
      const judge = (head: VerifiedHead, lifts = readSubjectLifts(options.lifts, subject, options.diagnostics), designDecision: readonly MergeReason[] = []) => evaluateMayMerge({
        headReadAt: first.readAt, required, checks: merge === undefined ? currentChecks : finalCheckFacts(head, currentChecks), review: currentReview, ownCheckAppId: ownApp,
        lifts, designDecision, prSize: currentSize.kind === "read" ? currentSize.value : currentSize,
      });
      const lifts = merge === undefined ? readSubjectLifts(options.lifts, subject, options.diagnostics) : [];
      const warm = background !== undefined && judge(verified, lifts).answer.answer === "may-merge" && verified.value.state === "OPEN";
      const cached = merge === undefined ? await readDecision(subject, verified.value, "cached", signal, warm) : undefined;
      const evaluated = judge(verified, lifts, cached?.reasons);
      const decisionsHash = cached?.decisionsHash;
      const recordPackets = (pinned: VerifiedHead, need: PullPacketInput["need"], decisions: PullPacketInput["decisions"]) => {
        if (options.verificationPackets === undefined) return undefined;
        const { baseTip, head: headSha, base: targetBranch } = pinned.value;
        if (baseTip === undefined) return { kind: "evidence-unavailable" } as const;
        const observed = merge === undefined ? currentChecks : finalCheckFacts(pinned, currentChecks);
        return runMetered(() => recordPullVerification(options.verificationPackets?.(), {
          subject: { repository: present, pullNumber: number, headSha, baseTip, targetBranch },
          observedAt: now().toISOString(), checkObservedAt: currentChecks.observedAt ?? first.readAt,
          review: currentReview.kind === "read" ? currentReview.value : undefined, need,
          checks: observed.kind === "read" ? observed.value : undefined, runs: currentChecks.runs,
          size: currentSize.kind === "read" ? currentSize.value : currentSize,
          omitChecks: ownApp === null && required.kind === "read" &&
            required.value.some(check => READINESS_CHECK_NAMES.some(name => name === check.name)),
          excludedChecks: required.kind === "read" && ownApp !== null
            ? required.value.filter(check => check.app === ownApp && READINESS_CHECK_NAMES.some(name => name === check.name)).map(check => check.name) : [],
          decisions: decisions?.stillEligible?.() === false ? unreadDecision("Model eligibility changed") : decisions,
        }, options.diagnostics));
      };
      const packets = merge === undefined ? recordPackets(verified, evaluated.answer.reviewNeed, cached) : undefined;
      const reading = {
        kind: "reading", repository: present, ...verifiedFields(verified.value, last.value.state ?? address.state),
        commit: address.head, branch: address.base, headReadAt: first.readAt, verifiedAt: verified.readAt,
        required, checks: currentChecks, review: displayReview(currentReview), ticket: ticketFact,
        mayMerge: { ...evaluated.answer, ...(decisionsHash !== undefined && { decisionsHash }) }, rawReasons: evaluated.rawReasons,
        ...(packets === undefined ? {} : { verification: packets }),
      } as const;
      if (merge !== undefined) return finishMerge(merge, reading, verified, first, required, ownApp, subject, verify, currentReview, judge, recordPackets);
      options.onReading?.(repository, address.number, reading);
      return reading;
    };
    try {
      const facts = await initial();
      return facts.kind === "facts" ? await finish(facts) : facts;
    } finally {
      cancelSources();
      cancel();
      cancelMerge?.();
      limit.abort();
      if (ownRun === undefined) running--;
      else {
        backgroundRun = undefined;
        ownRun.done.resolve();
      }
    }
  };
}

/** Fail closed: an unreadable lifts store never lets a waiting commit merge. */
function readSubjectLifts(
  lifts: Options["lifts"],
  subject: MergeStopSubject,
  diagnostics: Options["diagnostics"],
) {
  if (lifts === undefined) return [];
  try {
    return lifts.list(subject);
  } catch (error: unknown) {
    diagnostics(error);
    return [];
  }
}
