import { createHash } from "node:crypto";

const CARD_DIGEST_CHARS = 16;
const WORK_ITEM_PATTERN = /^CAI-\d+$/;
// eslint-disable-next-line no-control-regex -- Ruling text and session IDs reject stored control characters.
export const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f\u2028\u2029]/;
const LINE_BREAK_PATTERN = /[\r\n\u2028\u2029]/;
const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
export const MAX_HORIZON_DAYS = 14;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const ONE_LINE_TEXT_CHARS = 160;
const MAX_NAME_CHARS = 64;
const GLOBAL_SCOPE = "global";
const OFFSET_TIMESTAMP_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-](\d{2}):(\d{2}))$/;

export type RulingKind = "temporary" | "standing" | "work-bound";
type WordsRecord = { words: string; at: string; session: string };
type Confirmation = WordsRecord & { card: string };

export type OverrideEntry = {
  id: string;
  kind: RulingKind;
  rule: string;
  // words is what the operator typed; option is the text of an option they clicked. At least one is present.
  raw: { words?: string | undefined; option?: string | undefined; at: string; session: string | null };
  until?: string | undefined;
  work?: string[] | undefined;
  setAt: string;
  setBy: string;
  unavailable?: string[] | undefined;
  scope?: string[] | undefined;
  clearedAt?: string | undefined;
  clearedReason?: string | undefined;
  confirmed?: Confirmation | undefined;
  earlierScopes?: Array<{ scope?: string[] | undefined; confirmed: Confirmation }> | undefined;
  retired?: WordsRecord | undefined;
  legacy?: true | undefined;
};

export type LegacyEntry = Omit<OverrideEntry, "kind" | "rule" | "raw" | "until" | "work" | "confirmed" | "earlierScopes" | "retired" | "legacy"> & {
  text: string;
  until: string;
};

function calendarInstant(year: number, month: number, day: number, hour: number, minute: number, second: number): number | undefined {
  const instant = Date.UTC(year, month - 1, day, hour, minute, second);
  const roundTrip = new Date(instant);
  const matches =
    roundTrip.getUTCFullYear() === year &&
    roundTrip.getUTCMonth() === month - 1 &&
    roundTrip.getUTCDate() === day &&
    roundTrip.getUTCHours() === hour &&
    roundTrip.getUTCMinutes() === minute &&
    roundTrip.getUTCSeconds() === second;
  return matches ? instant : undefined;
}

function parseOffsetTimestamp(value: string): Date | undefined {
  const match = OFFSET_TIMESTAMP_PATTERN.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second = "0", , offsetHour, offsetMinute] = match;
  if (calendarInstant(Number(year), Number(month), Number(day), Number(hour), Number(minute), Number(second)) === undefined) return undefined;
  if (offsetHour !== undefined && (Number(offsetHour) > 14 || Number(offsetMinute) > 59)) return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function isBlank(value: unknown): boolean {
  return typeof value !== "string" || value.trim() === "";
}

function isTimestamp(value: unknown): boolean {
  return typeof value === "string" && parseOffsetTimestamp(value) !== undefined;
}

export function legacyEntryProblem(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "is not an object";
  const entry = value as Record<string, unknown>;
  for (const field of ["id", "text", "setBy"]) {
    if (isBlank(entry[field])) return `has no ${field}`;
  }
  if (!(entry.text as string).isWellFormed()) return "has text that is not well-formed";
  return sharedProblem(entry) ?? untilProblem(entry);
}

function wordsRecordProblem(value: unknown): boolean {
  if (!value || typeof value !== "object") return true;
  const record = value as Record<string, unknown>;
  const session = record.session;
  const badSession = isBlank(session) || CONTROL_CHARACTER_PATTERN.test(session as string);
  return isBlank(record.words) || !(record.words as string).isWellFormed() || !isTimestamp(record.at) || badSession;
}

export function v2EntryProblem(value: unknown): string | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return "is not an object";
  const entry = value as Record<string, unknown>;
  for (const field of ["id", "setBy"]) {
    if (isBlank(entry[field])) return `has no ${field}`;
  }
  const problem = sharedProblem(entry);
  if (problem) return problem;
  const legacy = entry.legacy !== undefined;
  if (legacy && (entry.legacy !== true || entry.kind !== "temporary")) return "is legacy but not temporary";
  const kind = entry.kind;
  if (kind !== "temporary" && kind !== "standing" && kind !== "work-bound") return "has an invalid kind";
  return rulingTextProblem(entry, legacy) ?? rulingKindProblem(entry, kind) ?? rulingRecordsProblem(entry, kind, legacy);
}

function rulingTextProblem(entry: Record<string, unknown>, legacy: boolean): string | undefined {
  const rule = entry.rule;
  if (isBlank(rule) || !(rule as string).isWellFormed()) return "has an invalid rule";
  if (!legacy && (CONTROL_CHARACTER_PATTERN.test(rule as string) || (rule as string).length > ONE_LINE_TEXT_CHARS)) return "has an invalid rule";
  const raw = (entry.raw ?? {}) as Record<string, unknown>;
  const session = legacy && raw.session === null ? "legacy" : raw.session;
  const answers = [raw.words, raw.option].filter((answer) => answer !== undefined);
  const badAnswer = (answer: unknown) => isBlank(answer) || !(answer as string).isWellFormed();
  // Legacy words predate the one-line rule; no legacy record predates it for an option.
  const oneLine = legacy ? [raw.option] : answers;
  const brokenLine = oneLine.some((answer) => answer !== undefined && LINE_BREAK_PATTERN.test(answer as string));
  if (answers.length === 0 || answers.some(badAnswer) || brokenLine || !isTimestamp(raw.at) || isBlank(session)) return "has invalid raw words";
  if (!legacy && CONTROL_CHARACTER_PATTERN.test(raw.session as string)) return "has invalid raw words";
  return undefined;
}

function rulingKindProblem(entry: Record<string, unknown>, kind: RulingKind): string | undefined {
  if (kind === "temporary") {
    const problem = untilProblem(entry);
    if (problem) return problem;
  } else if (entry.until !== undefined) {
    return `has an until on a ${kind} entry`;
  }
  if (kind !== "work-bound" && entry.work !== undefined) return `has work on a ${kind} entry`;
  const work = entry.work;
  const validItem = (item: unknown) => typeof item === "string" && (WORK_ITEM_PATTERN.test(item) || NAME_PATTERN.test(item));
  if (kind === "work-bound" && (!Array.isArray(work) || work.length === 0 || !work.every(validItem))) return "has an invalid work list";
  return undefined;
}

function rulingRecordsProblem(entry: Record<string, unknown>, kind: RulingKind, legacy: boolean): string | undefined {
  if (entry.confirmed === undefined && !legacy) return "has no confirmed record";
  const card = (entry.confirmed as Record<string, unknown> | undefined)?.card;
  if (entry.confirmed !== undefined && confirmationProblem(entry.confirmed)) return "has an invalid confirmed record";
  if (entry.retired !== undefined && kind !== "standing") return `has retired on a ${kind} entry`;
  if (entry.retired !== undefined && wordsRecordProblem(entry.retired)) return "has an invalid retired record";
  if (!legacy && !cardMatches(entry as unknown as OverrideEntry, card as string)) return "has a card that does not match its fields";
  if (entry.earlierScopes !== undefined && (legacy || earlierScopesProblem(entry))) return "has an invalid earlier scope list";
  return undefined;
}

function confirmationProblem(value: unknown): boolean {
  if (wordsRecordProblem(value)) return true;
  const card = (value as Record<string, unknown>).card;
  return typeof card !== "string" || !/^[0-9a-f]{16}$/.test(card);
}

// Each earlier card must still match, so an imported list cannot claim a scope nobody confirmed.
function earlierScopesProblem(entry: Record<string, unknown>): boolean {
  const list = entry.earlierScopes;
  if (!Array.isArray(list)) return true;
  return !list.every((item: unknown) => {
    if (!item || typeof item !== "object") return false;
    const { scope, confirmed } = item as Record<string, unknown>;
    if ((scope !== undefined && !isScope(scope)) || confirmationProblem(confirmed)) return false;
    return cardMatches({ ...(entry as unknown as OverrideEntry), scope: scope as string[] | undefined }, (confirmed as Confirmation).card);
  });
}

function isScope(scope: unknown): boolean {
  const validCrew = (crew: unknown) => typeof crew === "string" && NAME_PATTERN.test(crew) && crew.length <= MAX_NAME_CHARS;
  if (!Array.isArray(scope) || scope.length === 0 || !scope.every(validCrew)) return false;
  return scope.length === 1 || !scope.includes(GLOBAL_SCOPE);
}

function untilProblem(entry: Record<string, unknown>): string | undefined {
  if (!isTimestamp(entry.until)) return "has an invalid until";
  if (Date.parse(entry.until as string) <= Date.parse(entry.setAt as string)) return "has an until at or before its setAt";
  if (Date.parse(entry.until as string) - Date.parse(entry.setAt as string) > MAX_HORIZON_DAYS * DAY_MS) {
    return `has an until more than ${MAX_HORIZON_DAYS} days after its setAt`;
  }
  return undefined;
}

function sharedProblem(entry: Record<string, unknown>): string | undefined {
  const id = entry.id as string;
  if (!NAME_PATTERN.test(id) || id.length > MAX_NAME_CHARS) return "has an invalid id";
  if (!isTimestamp(entry.setAt)) return "has an invalid setAt";
  if (entry.clearedAt !== undefined && (typeof entry.clearedAt !== "string" || !parseOffsetTimestamp(entry.clearedAt))) {
    return "has an invalid clearedAt";
  }
  const reason = entry.clearedReason;
  if (reason !== undefined && (entry.clearedAt === undefined || isBlank(reason) || CONTROL_CHARACTER_PATTERN.test(reason as string))) {
    return "has an invalid clearedReason";
  }
  if (entry.unavailable !== undefined) {
    const keys = entry.unavailable;
    if (!Array.isArray(keys) || !keys.every((key) => typeof key === "string" && NAME_PATTERN.test(key))) {
      return "has an invalid unavailable list";
    }
  }
  if (entry.scope !== undefined && !isScope(entry.scope)) return "has an invalid scope";
  return undefined;
}

export type CardFields = Pick<OverrideEntry, "id" | "kind" | "rule" | "raw"> & Partial<Pick<OverrideEntry, "until" | "scope" | "unavailable" | "work">>;

function digestOf(fields: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(fields)).digest("hex").slice(0, CARD_DIGEST_CHARS);
}

// Hash the stored fields to keep confirmation tied to their exact values.
export function cardDigest(card: CardFields): string {
  const { id, kind, rule, until, scope, unavailable, work, raw } = card;
  // Appended only when present, so a card without an option keeps its digest.
  const option = raw.option === undefined ? [] : [raw.option];
  return digestOf(["ruling-card-v2", id, kind, rule, until ?? null, scope ?? null, unavailable ?? null, work ?? null, raw.words ?? null, raw.at, raw.session, ...option]);
}

// Work-bound rulings and clicked options require v2, because v1 omits both.
export function cardMatches(entry: CardFields, card: string): boolean {
  if (card === cardDigest(entry)) return true;
  const { id, kind, rule, until, scope, unavailable, raw } = entry;
  const v1 = digestOf(["ruling-card-v1", id, kind, rule, until ?? null, scope ?? null, unavailable ?? null, raw.words, raw.at, raw.session]);
  return kind !== "work-bound" && raw.option === undefined && card === v1;
}
