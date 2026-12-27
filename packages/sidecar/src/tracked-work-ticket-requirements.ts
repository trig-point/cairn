import { approachRecordInput } from "@cairn/contract/review-history-tools";
import type { ApproachCheck, StoredSnapshot, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { ReadCost } from "./tracked-work-drivers.ts";
import { tooOld } from "./tracked-work-outside-tickets.ts";

type Seat = NonNullable<ApproachCheck["requirements"]>[number];
type UncountedSeat = Readonly<{ seatId: string; count: "not-numbered" | "not-recorded" }>;

type ReadVerdict = Readonly<
  | { outcome: "in-ticket" | "older-run"; headingRun: string; uncounted: readonly UncountedSeat[] }
  | { outcome: "not-in-ticket"; headingRun: string | null; emptyList: boolean; missing: readonly string[]; uncounted: readonly UncountedSeat[] }
  | { outcome: "not-read"; reason: string; earlier?: Readonly<{ readAt: string; verdict: ReadVerdict }> }
>;

/** Whether a ticket's description holds the requirements of one approach check. Carries no description text. */
export type RequirementsVerdict = ReadVerdict;

type StoredAnswer = Readonly<{ readAt: string; checkRun: string; verdict: RequirementsVerdict }>;
/** A failure is kept beside the last answer and never replaces it. */
type RequirementsEntry = Readonly<{ answer: StoredAnswer | null; failure: Readonly<{ at: string; reason: string }> | null }>;
/** One connection's entries by Linear's issue id. */
export type RequirementsEntries = ReadonlyMap<string, RequirementsEntry>;

/** `found` is false when Linear has no such ticket. */
type DescriptionAnswer = Readonly<{ kind: "answered"; found: boolean; description: string | null }> | Readonly<{ kind: "failed"; reason: string }>;
export type DescriptionReads = Readonly<{ reads: ReadonlyMap<string, DescriptionAnswer>; cost: ReadCost }>;
export type DescriptionReader = Readonly<{ readDescriptions(issueIds: readonly string[], signal: AbortSignal): Promise<DescriptionReads> }>;

export const readsDescriptions = <Driver extends object>(driver: Driver): driver is Driver & DescriptionReader => "readDescriptions" in driver;

/** A ticket whose description is wanted: its last check approved with requirements. */
export type RequirementsTicket = Readonly<{ issueId: string; updatedAt: string; check: ApproachCheck }>;

const NOT_STARTED: ReadonlySet<WorkflowCategory> = new Set(["triage", "backlog", "unstarted"]);

type BoardMember = StoredSnapshot<"membership">["members"][number];

/** The only tickets whose descriptions are read: judgment, not started, and last approved with requirements. */
export function ticketsWithRequirements(members: readonly BoardMember[], checks: ReadonlyMap<string, ApproachCheck | null>): RequirementsTicket[] {
  return members.flatMap((member) => {
    if (member.presence !== "present" || !NOT_STARTED.has(member.category) || !member.classLabels?.includes("judgment")) return [];
    const check = checks.get(member.identifier);
    return check?.result === "approved-with-requirements" ? [{ issueId: member.issueRef.externalId, updatedAt: member.sourceChangedAt, check }] : [];
  });
}

const HEADING = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/u;
const FENCE = /^\s*(`{3,}|~{3,})(.*)$/u;
const ITEM = /^\s*(?:[-*+]|\d{1,9}[.)])[ \t]+(.*)$/u;
const REQUIREMENTS_HEADING = /^Approach requirements, run ([^\s:]+):?$/u;

/** Without the code marks, bold, task boxes and backslash escapes that Linear may add around the words that count. */
const plain = (line: string): string => line.replace(/\\(?=\p{P})/gu, "").replace(/\*\*|`|~~/gu, "").replace(/^\s*\[[ xX]\]\s*/u, "").trim();

/** An entry's emphasis marks; an underscore or star inside a word stays. */
export const unmarked = (entry: string): string => plain(entry).replace(/(?<![\p{L}\p{N}])[*_]+|[*_]+(?![\p{L}\p{N}])/gu, "");

/** The run a heading names. Only marks around the whole heading go, because a run ID may hold underscores. */
function headingRun(text: string): string | undefined {
  let title = plain(text);
  for (let wrapped = /^([*_]+)(.*)\1(:?)$/u.exec(title); wrapped !== null; wrapped = /^([*_]+)(.*)\1(:?)$/u.exec(title)) title = `${wrapped[2]!}${wrapped[3]!}`;
  const run = REQUIREMENTS_HEADING.exec(title)?.[1];
  return approachRecordInput.shape.runId.safeParse(run).success ? run : undefined;
}

/** The lines outside code fences; a fence leaves an empty line in its place. */
function linesOutsideFences(description: string): string[] {
  let fence: string | undefined;
  return description.split(/\r?\n/u).map((line) => {
    const mark = FENCE.exec(line);
    if (fence === undefined) {
      fence = mark?.[1];
      return mark === null ? line : "";
    }
    if (mark !== null && mark[1]!.startsWith(fence) && mark[2]!.trim() === "") fence = undefined;
    return "";
  });
}

/** Each heading that names a run, with the list entries of its section. */
function requirementSections(description: string): { run: string; entries: string[] }[] {
  const sections: { run: string; level: number; entries: string[] }[] = [];
  let open: (typeof sections)[number] | undefined;
  let inItem = false;
  for (const line of linesOutsideFences(description)) {
    const heading = HEADING.exec(line);
    const item = heading === null ? ITEM.exec(line) : null;
    if (heading !== null) {
      const level = heading[1]!.length;
      if (open !== undefined && level <= open.level) open = undefined;
      const run = headingRun(heading[2]!);
      if (run !== undefined) sections.push(open = { run, level, entries: [] });
      inItem = false;
    } else if (item !== null) {
      open?.entries.push(unmarked(item[1]!));
      inItem = open !== undefined;
    } else if (inItem && /^\s+\S/u.test(line)) {
      open!.entries.push(`${open!.entries.pop()!} ${unmarked(line)}`);
    } else inItem = false;
  }
  return sections;
}

const escaped = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/** The `<seat> <number>` names an entry starts with, comma separated; a bare number belongs to the seat before it. */
function namesOf(entry: string, seats: readonly Seat[]): string[] {
  const names: string[] = [];
  const seat = seats.map(({ seatId }) => escaped(seatId)).sort((left, right) => right.length - left.length).join("|");
  const next = new RegExp(`^\\s*(${seat})(?![\\w-])(?:[ \\t]+(\\d+)(?![\\w-]|\\.\\d))?`, "iu");
  let rest = entry;
  let seatBefore: string | undefined;
  for (;;) {
    const match = next.exec(rest);
    const bare = match === null && seatBefore !== undefined ? /^\s*(\d+)(?![\w-]|\.\d)/u.exec(rest) : null;
    if (match !== null) {
      const name = match[1]!.toLowerCase();
      names.push(name, ...match[2] === undefined ? [] : [`${name} ${Number(match[2])}`]);
      seatBefore = match[2] === undefined ? undefined : name;
    } else if (bare !== null) names.push(`${seatBefore!} ${Number(bare[1])}`);
    else break;
    rest = rest.slice((match ?? bare)![0].length);
    if (!rest.startsWith(",")) break;
    rest = rest.slice(1);
  }
  return names;
}

/** The answer for one description against the ticket's last check. */
export function requirementsIn(description: string | null, check: ApproachCheck): RequirementsVerdict {
  const seats = check.requirements ?? [];
  if (seats.length === 0) return { outcome: "not-read", reason: "seats-not-recorded" };
  const uncounted = seats.flatMap(({ seatId, count }) => typeof count === "number" ? [] : [{ seatId, count }]);
  const sections = requirementSections(description ?? "");
  const section = sections.find(({ run }) => run === check.runId) ?? sections[0];
  if (section !== undefined && section.run !== check.runId) return { outcome: "older-run", headingRun: section.run, uncounted };
  const named = new Set(section?.entries.flatMap((entry) => namesOf(entry, seats)));
  const required = seats.flatMap(({ seatId, count }) => typeof count === "number" ? Array.from({ length: count }, (_, index) => `${seatId} ${index + 1}`) : [seatId]);
  const missing = required.filter((name) => !named.has(name.toLowerCase()));
  return section !== undefined && missing.length === 0 ? { outcome: "in-ticket", headingRun: section.run, uncounted }
    : { outcome: "not-in-ticket", headingRun: section?.run ?? null, emptyList: section?.entries.length === 0, missing, uncounted };
}

/** The tickets to read now: never read, failed, changed in Linear since the read, checked again, or `aged`. */
export function dueRequirements(tickets: readonly RequirementsTicket[], entries: RequirementsEntries, aged: (readAt: string) => boolean): RequirementsTicket[] {
  return tickets.filter(({ issueId, updatedAt, check }) => {
    const entry = entries.get(issueId);
    if (entry === undefined || entry.failure !== null || entry.answer === null) return true;
    const { readAt, checkRun } = entry.answer;
    return checkRun !== check.runId || Date.parse(updatedAt) > Date.parse(readAt) || aged(readAt);
  });
}

/** The entries after a read that began at `at`, only for the tickets still wanted. */
export function withRequirementReads(entries: RequirementsEntries, tickets: readonly RequirementsTicket[], reads: DescriptionReads["reads"], at: string): RequirementsEntries {
  return new Map(tickets.flatMap(({ issueId, check }): [string, RequirementsEntry][] => {
    const read = reads.get(issueId);
    const before = entries.get(issueId);
    if (read === undefined) return before === undefined ? [] : [[issueId, before]];
    if (read.kind === "failed") return [[issueId, { answer: before?.answer ?? null, failure: { at, reason: read.reason } }]];
    const verdict: RequirementsVerdict = read.found ? requirementsIn(read.description, check) : { outcome: "not-read", reason: "not-found" };
    return [[issueId, { answer: { readAt: at, checkRun: check.runId, verdict }, failure: null }]];
  }));
}

/**
 * The one reader of the stored answers: a ticket without a current one is `not-read`, with the reason and any earlier
 * answer. An answer read before the ticket last changed is not current.
 */
export function requirementsOfTickets(entries: RequirementsEntries, tickets: readonly Readonly<{ issueId: string; updatedAt: string; checkRun: string }>[], now: number, staleAfterMs: number | null): ReadonlyMap<string, RequirementsVerdict> {
  return new Map(tickets.map(({ issueId, updatedAt, checkRun }): [string, RequirementsVerdict] => {
    const { answer, failure } = entries.get(issueId) ?? { answer: null, failure: null };
    if (answer === null) return [issueId, { outcome: "not-read", reason: failure?.reason ?? "never-read" }];
    const { readAt, verdict } = answer;
    const outdated = answer.checkRun !== checkRun ? "another-check" : Date.parse(updatedAt) > Date.parse(readAt) ? "changed-since-read" : null;
    const reason = outdated !== null ? failure?.reason ?? outdated : tooOld(readAt, now, staleAfterMs) ? failure?.reason ?? "too-old" : null;
    return [issueId, reason === null ? verdict : { outcome: "not-read", reason, earlier: { readAt, verdict } }];
  }));
}

export const encodeRequirementsEntries = (entries: RequirementsEntries): string => JSON.stringify(Object.fromEntries(entries));

/** Only this module writes the row, so this checks only its outline. */
export function decodeRequirementsEntries(json: string): RequirementsEntries {
  const entries = Object.entries(JSON.parse(json) as Record<string, RequirementsEntry>);
  if (entries.some(([, entry]) => typeof entry?.answer !== "object" || typeof entry.failure !== "object")) throw new Error("Tracked work ticket requirements unreadable");
  return new Map(entries);
}
