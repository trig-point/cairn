import { readKeel, type KeelRead } from "./keel.ts";

export const KEEL_LOG_FILE = "keel-log.md";
const REASONS = new Map([
  ["split", "one task became several"],
  ["operator", "the owner asked for it"],
  ["bug", "a bug called for it"],
  ["review", "a review found it"],
  ["missed", "planning overlooked it"],
  ["moved", "it came from another project's plan"],
  ["urgent", "it cannot wait for its turn"],
  ["shared-files", "it touches the same files as running work"],
  ["other", "anything else"],
]);
const CHANGES = new Map([
  ["added", "a task new to the plan"],
  ["removed", "a task taken out of the plan"],
  ["renumbered", "a task with a new number"],
  ["dependency", "what a task depends on changed"],
  ["out-of-order", "a ticked task depends on one not ticked"],
  ["stalled", "work on a task stopped"],
  ["order", "the tasks that go first changed"],
]);
const REASON_PLACEHOLDER = "<reason>";
const WORDS_PLACEHOLDER = "<words>";
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/u;
const ENTRY = /^- (\d{4}-\d{2}-\d{2}) \| ([^|]+) \| ([^|]+) \| ([^|]+) \| ([^|]{1,200})$/u;
const TASK_LIST = /^\d[0-9a-z.-]*(?:, \d[0-9a-z.-]*)*$/u;

type Plan = Extract<KeelRead, { status: "read" }>;
type Task = Plan["tasks"][number];
type Entry = Readonly<{ line: string; tasks: readonly string[]; what: string }>;

type MissingKeelLine = Readonly<{ task: string; what: "added" | "removed" | "renumbered" | "dependency" | "out-of-order" | "order"; formerTask?: string }>;

export type KeelLogResult =
  | Readonly<{ status: "passed" }>
  | Readonly<{ status: "missing"; missing: readonly MissingKeelLine[] }>
  | Readonly<{ status: "refused"; detail: string }>;

/** `before` and `oldLog` are the files at the base; each is null where the file does not exist. */
export type KeelLogInput = Readonly<{ before: string | null; after: string; oldLog: string | null; newLog: string | null }>;

export function checkKeelLog({ before, after, oldLog, newLog }: KeelLogInput): KeelLogResult {
  const log = parseLog(newLog ?? "");
  if (typeof log === "string") return { status: "refused", detail: log };
  const current = readKeel(after, null);
  if (current.status === "rejected") {
    const where = [current.line === null ? "" : `line ${current.line}`, current.task === null ? "" : `task ${current.task}`].filter(Boolean).join(", ");
    return { status: "refused", detail: `the keel cannot be read: ${current.reason}${where === "" ? "" : ` at ${where}`}: ${current.detail}` };
  }
  const base = before === null ? null : readKeel(before, null);
  // A base without a readable keel has nothing to compare with.
  if (base?.status !== "read") return { status: "passed" };
  const missing = changesBetween(base, current.status === "read" ? current : { tasks: [], next: [] });
  const added = newEntries(log, oldLog ?? "");
  const unlogged = missing.filter(({ task, what, formerTask }) => !added.some(entry =>
    entry.what === what && (entry.tasks.includes(task) || (formerTask !== undefined && entry.tasks.includes(formerTask)))));
  return unlogged.length === 0 ? { status: "passed" } : { status: "missing", missing: unlogged };
}

/** For a log whose keel did not change: it needs no new line, only to be readable. */
export function checkKeelLogAlone(log: string): KeelLogResult {
  const entries = parseLog(log);
  return typeof entries === "string" ? { status: "refused", detail: entries } : { status: "passed" };
}

/** The text of a refusal: each missing line ready to paste, then what the printed words mean. */
export function keelLogRefusal(result: Exclude<KeelLogResult, { status: "passed" }>, date: string): readonly string[] {
  if (result.status === "refused") return [result.detail];
  const printed = new Set<string>(result.missing.map(({ what }) => what));
  return [
    `${KEEL_LOG_FILE} needs these lines:`,
    ...result.missing.map(({ task, what }) => `- ${date} | ${task} | ${what} | ${REASON_PLACEHOLDER} | ${WORDS_PLACEHOLDER}`),
    ...[...CHANGES].filter(([what]) => printed.has(what)).map(([what, meaning]) => `${what}: ${meaning}`),
    "Reasons:",
    ...[...REASONS].map(([reason, meaning]) => `${reason}: ${meaning}`),
  ];
}

/** All log entries, or the error message for the first invalid list line. */
function parseLog(log: string): readonly Entry[] | string {
  const entries: Entry[] = [];
  for (const [index, raw] of log.split(/\r\n|\r|\n/u).entries()) {
    if (!LIST_LINE.test(raw)) continue;
    const entry = parseEntry(raw.trimEnd());
    if (entry === null) return `${KEEL_LOG_FILE} line ${index + 1} is not "- YYYY-MM-DD | tasks | what | reason | words"`;
    entries.push(entry);
  }
  return entries;
}

function parseEntry(line: string): Entry | null {
  const match = ENTRY.exec(line);
  if (match === null) return null;
  const [, date = "", tasks = "", what = "", reason = ""] = match;
  const day = new Date(`${date}T00:00:00Z`);
  const realDate = !Number.isNaN(day.getTime()) && day.toISOString().startsWith(date);
  if (!realDate || !TASK_LIST.test(tasks) || !CHANGES.has(what) || !REASONS.has(reason)) return null;
  if (line.includes(REASON_PLACEHOLDER) || line.includes(WORDS_PLACEHOLDER)) return null;
  return { line, tasks: tasks.split(", "), what };
}

/** The entries the base log did not already hold, counted line for line. */
function newEntries(entries: readonly Entry[], oldLog: string): readonly Entry[] {
  const old = oldLog.split(/\r\n|\r|\n/u).map(line => line.trimEnd());
  return entries.filter(entry => {
    const at = old.indexOf(entry.line);
    if (at === -1) return true;
    old.splice(at, 1);
    return false;
  });
}

/** Pairs each new task with its old version: by ticket key first, then by id. */
function pairTasks(before: readonly Task[], after: readonly Task[]): ReadonlyMap<Task, Task> {
  const pairs = new Map<Task, Task>();
  const paired = new Set<Task>();
  const pairBy = (key: (task: Task) => string | null): void => {
    const old = new Map(before.filter(task => !paired.has(task)).map(task => [key(task), task]));
    for (const task of after) {
      const match = key(task) === null || pairs.has(task) ? undefined : old.get(key(task));
      if (match === undefined || paired.has(match)) continue;
      pairs.set(task, match);
      paired.add(match);
    }
  };
  pairBy(task => task.ticket);
  pairBy(task => task.task);
  return pairs;
}

function outOfOrder(task: Task, tasks: ReadonlyMap<string, Task>): boolean {
  return task.checked && task.dependsOn.some(id => !tasks.get(id)!.checked);
}

function changesBetween(base: Pick<Plan, "tasks" | "next">, current: Pick<Plan, "tasks" | "next">): readonly MissingKeelLine[] {
  const before = base.tasks;
  const after = current.tasks;
  const pairs = pairTasks(before, after);
  const newId = new Map([...pairs].map(([task, old]) => [old.task, task.task]));
  const oldById = new Map(before.map(task => [task.task, task]));
  const newById = new Map(after.map(task => [task.task, task]));
  const changes: MissingKeelLine[] = [];
  for (const task of after) {
    const old = pairs.get(task);
    if (old === undefined) changes.push({ task: task.task, what: "added" });
    else if (old.task !== task.task) changes.push({ task: task.task, what: "renumbered", formerTask: old.task });
    if (outOfOrder(task, newById) && !(old !== undefined && outOfOrder(old, oldById))) changes.push({ task: task.task, what: "out-of-order" });
    else if (old !== undefined && dependenciesChanged(old, task, newId)) changes.push({ task: task.task, what: "dependency" });
  }
  const kept = new Set(pairs.values());
  for (const task of before) if (!kept.has(task)) changes.push({ task: task.task, what: "removed" });
  const reordered = firstReordered(base.next, current.next, newId, newById);
  if (reordered !== undefined) changes.push({ task: reordered, what: "order" });
  return changes;
}

/** Only tasks still open and still in the plan count, so finishing or dropping one is not a new order. */
function firstReordered(before: readonly string[], after: readonly string[], newId: ReadonlyMap<string, string>, tasks: ReadonlyMap<string, Task>): string | undefined {
  const open = (ids: readonly string[]): readonly string[] => ids.filter(id => tasks.get(id)?.checked === false);
  const earlier = open(before.flatMap(id => newId.get(id) ?? []));
  const later = open(after);
  const at = later.findIndex((id, index) => id !== earlier[index]);
  return at === -1 ? earlier[later.length] : later[at];
}

/** Old dependencies are read under their new ids, so renumbering a task changes nobody's dependencies. */
function dependenciesChanged(old: Task, task: Task, newId: ReadonlyMap<string, string>): boolean {
  const earlier = new Set(old.dependsOn.map(id => newId.get(id) ?? `removed ${id}`));
  return earlier.size !== task.dependsOn.length || task.dependsOn.some(id => !earlier.has(id));
}
