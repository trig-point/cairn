import { readKeel, type KeelRead } from "./keel.ts";

const REASONS = ["split", "operator", "bug", "review", "missed", "moved", "other"];
const CHANGES = ["added", "removed", "renumbered", "dependency", "out-of-order", "stalled"];
const LIST_LINE = /^\s*(?:[-*+]|\d+[.)])(?:\s|$)/u;
const ENTRY = /^- (\d{4}-\d{2}-\d{2}) \| ([^|]+) \| ([^|]+) \| ([^|]+) \| ([^|]{1,200})$/u;
const TASK_LIST = /^\d[0-9a-z.-]*(?:, \d[0-9a-z.-]*)*$/u;

type Task = Extract<KeelRead, { status: "read" }>["tasks"][number];
type Entry = Readonly<{ line: string; tasks: readonly string[]; what: string }>;

type MissingKeelLine = Readonly<{ task: string; what: "added" | "removed" | "renumbered" | "dependency" | "out-of-order"; formerTask?: string }>;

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
  const missing = changesBetween(base.tasks, current.status === "read" ? current.tasks : []);
  const added = newEntries(log, oldLog ?? "");
  const unlogged = missing.filter(({ task, what, formerTask }) => !added.some(entry =>
    entry.what === what && (entry.tasks.includes(task) || (formerTask !== undefined && entry.tasks.includes(formerTask)))));
  return unlogged.length === 0 ? { status: "passed" } : { status: "missing", missing: unlogged };
}

/** The text of a refusal: each missing line ready to paste, then the reasons to choose from. */
export function keelLogRefusal(result: Exclude<KeelLogResult, { status: "passed" }>, date: string): readonly string[] {
  if (result.status === "refused") return [result.detail];
  return [
    "keel-log.md needs these lines:",
    ...result.missing.map(({ task, what }) => `- ${date} | ${task} | ${what} | <reason> | <words>`),
    `Reasons: ${REASONS.join(", ")}`,
  ];
}

/** All log entries, or the error message for the first invalid list line. */
function parseLog(log: string): readonly Entry[] | string {
  const entries: Entry[] = [];
  for (const [index, raw] of log.split(/\r\n|\r|\n/u).entries()) {
    if (!LIST_LINE.test(raw)) continue;
    const entry = parseEntry(raw.trimEnd());
    if (entry === null) return `keel-log.md line ${index + 1} is not "- YYYY-MM-DD | tasks | what | reason | words"`;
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
  if (!realDate || !TASK_LIST.test(tasks) || !CHANGES.includes(what) || !REASONS.includes(reason)) return null;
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

function changesBetween(before: readonly Task[], after: readonly Task[]): readonly MissingKeelLine[] {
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
  return changes;
}

/** Old dependencies are read under their new ids, so renumbering a task changes nobody's dependencies. */
function dependenciesChanged(old: Task, task: Task, newId: ReadonlyMap<string, string>): boolean {
  const earlier = new Set(old.dependsOn.map(id => newId.get(id) ?? `removed ${id}`));
  return earlier.size !== task.dependsOn.length || task.dependsOn.some(id => !earlier.has(id));
}
