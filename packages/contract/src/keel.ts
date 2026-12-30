import { fromMarkdown } from "mdast-util-from-markdown";
import { isNode, parseDocument } from "yaml";
import { z as zod } from "zod";
import { planKeel, walkDependenciesFirst, type KeelMember, type KeelPlan } from "./keel-plan.ts";
import {
  CLASS_CHANGE_ACTOR_MAX, CLASS_CHANGE_REASON_MAX, KEEL_SECTION_TITLE_MAX, KEEL_TASK_TEXT_MAX, KEEL_TASK_TITLE_CUT, KEEL_TICKET_KEY, KEEL_WAITS_FOR_MAX, ticketClassSchema, type TicketClass,
} from "./tracked-work.ts";

export type { KeelMember } from "./keel-plan.ts";
export { earlierTasks, orderReadyTasks, splitWaves } from "./keel-plan.ts";

/** Plans tasks stored by an earlier read against the members known now, as `readKeel` plans a fresh read. */
export function planKeelTasks(...args: Parameters<typeof planKeel>): KeelPlan {
  return planKeel(...args);
}

const TASK_ID = /^\d+(?:\.\d+)*(?:[a-z](?:-[a-z]+)?)?$/u;
/** Every line OpenSpec 1.6.0 counts as a task, or reads as one in `instructions apply`. */
const OPENSPEC_ROW = /^[-*]\s*\[[\sxX]\]/u;
const TASK_ROW = /^- \[( |x)\] (\S+) (.*)$/su;
const SECTION_HEADING = /^(\d+)\.\s+(\S.*)$/u;
/** The line endings CommonMark recognizes, so line numbers agree with the parser's positions. */
const LINE_ENDING = /\r\n|\r|\n/u;

// Line breaks are checked before trimming, which would otherwise remove leading or trailing ones undetected.
const oneLine = (max: number) => zod.string().regex(/^[^\r\n]*$/u).trim().min(1).max(max);
const taskId = zod.string().regex(TASK_ID);
export const isTriggerWaitsFor = (value: string): boolean => /^(?:\*\*(?:its[ \t]+)?trigger(?::\*\*|\*\*:)|(?:its[ \t]+)?trigger:)/iu.test(value.trim());
const keelBlockSchema = zod.strictObject({
  version: zod.literal(1),
  next: zod.array(taskId).nullish().transform((next) => next ?? []),
  tasks: zod.array(zod.strictObject({
    task: taskId,
    ticket: zod.string().regex(KEEL_TICKET_KEY).nullable(),
    noPr: zod.enum(["OPS", "SPIKE"]).nullable(),
    dependsOn: zod.array(taskId),
    complexity: ticketClassSchema.nullable(),
    gate: zod.enum(["mutation", "none"]).nullable(),
    waitsFor: oneLine(KEEL_WAITS_FOR_MAX).refine((value) => !isTriggerWaitsFor(value), {
      message: "trigger-gated tickets belong in the Known issues project",
    }).nullish(),
  }).transform(({ waitsFor, ...row }): typeof row & { waitsFor?: string } => (waitsFor == null ? row : { ...row, waitsFor }))),
});
type KeelBlockTask = zod.output<typeof keelBlockSchema>["tasks"][number];

/** `historical` is derived, never stored: a checked task with no ticket. Only `missing` is a gap to fix. */
type KeelTicketStatus = "ticketed" | "historical" | "no-pr" | "missing";

type KeelTask = KeelBlockTask & Readonly<{ line: number; checked: boolean; ticketStatus: KeelTicketStatus; section: number; title: string; text: string }>;

/** A section with at least one task; `section` is the first segment of its tasks' IDs. */
type KeelSection = Readonly<{ section: number; title: string }>;

type KeelRejection =
  | "mistagged-block" | "duplicate-section" | "duplicate-block" | "missing-block" | "unclosed-block" | "misplaced-block"
  | "malformed-row" | "row-outside-list" | "invalid-json" | "duplicate-key" | "invalid-block"
  | "duplicate-task" | "duplicate-ticket" | "task-without-row" | "row-without-task"
  | "repeated-dependency" | "self-dependency" | "unknown-dependency" | "dependency-cycle"
  | "repeated-next" | "unknown-next";

export type KeelRead =
  | Readonly<{ status: "read"; tasks: readonly KeelTask[]; sections: readonly KeelSection[]; plan: KeelPlan; next: readonly string[] }>
  | Readonly<{ status: "unavailable"; reason: "no-keel-block" }>
  | Readonly<{ status: "rejected"; reason: KeelRejection; line: number | null; task: string | null; detail: string }>;

type Rejected = Extract<KeelRead, { status: "rejected" }>;
type MarkdownNode = Readonly<{
  type: string; lang?: string | null; meta?: string | null; value?: string; depth?: number;
  children?: readonly MarkdownNode[]; position?: Readonly<{ start: Readonly<{ line: number; column: number }>; end: Readonly<{ line: number }> }>;
}>;
type Row = Readonly<{ task: string; checked: boolean; line: number; text: string }>;

class KeelRejected extends Error {
  readonly rejection: Rejected;
  constructor(reason: KeelRejection, detail: string, where: Readonly<{ line?: number; task?: string }>) {
    super(detail);
    this.rejection = { status: "rejected", reason, line: where.line ?? null, task: where.task ?? null, detail };
  }
}

/**
 * Reads an OpenSpec change's tasks.md: task IDs and checked state from the checkbox rows, everything
 * else from the one `json keel` block that ends the file, then plans it. `members` is null when no
 * complete, current membership read exists. Any defect rejects the whole file and returns no tasks.
 */
export function readKeel(document: string, members: readonly KeelMember[] | null): KeelRead {
  try {
    const root = fromMarkdown(document) as MarkdownNode;
    const lines = document.split(LINE_ENDING);
    const fence = findBlock(root, lines);
    if (fence === null) return { status: "unavailable", reason: "no-keel-block" };
    const rows = readRows(lines, listItemLines(root));
    const block = parseBlock(fence);
    const tasks = joinRows(rows, block.tasks);
    checkGraph(block.tasks);
    checkNext(block);
    return { status: "read", tasks, sections: sectionsOf(tasks, root), plan: planKeel(tasks, members), next: block.next };
  } catch (error) {
    if (error instanceof KeelRejected) return error.rejection;
    throw error;
  }
}

export type KeelSectionName = Readonly<{ line: number; title: string }>;

const BRACKETED = /\([^()]*\)|\[[^[\]]*\]/gu;
const DATE = /\b(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\.? +\d{1,2}(?:st|nd|rd|th)?\b|\b\d{4}-\d{2}-\d{2}\b/iu;
const WAITING = /\bthat (?:waits?|are waiting)\W*$/iu;
const FILLER_WORDS = new Set(["the", "a", "all", "of", "and", "some", "more", "open", "new", "remaining", "this", "that", "keel", "plan", "work", "tickets", "ticket", "tasks", "items", "things", "rows"]);
const CATCH_ALL_WORDS = new Set(["later", "other", "others", "rest", "misc", "miscellaneous", "additions", "added", "kept", "leftovers", "waiting"]);

/** The sections holding an open task whose name is a date or a catch-all. An unreadable keel gives none; `readKeel` refuses it. */
export function refusedSectionNames(document: string): readonly KeelSectionName[] {
  const result = readKeel(document, null);
  if (result.status !== "read") return [];
  const open = new Set(result.tasks.filter((task) => !task.checked).map((task) => task.section));
  return [...sectionHeadings(fromMarkdown(document) as MarkdownNode)]
    .filter(([section, { title }]) => open.has(section) && saysNothing(title))
    .map(([, heading]) => heading);
}

export function sectionNameRefusal({ line, title }: KeelSectionName): string {
  return `line ${line}: section "${title}" names no work; move each open ticket to the section of its work`;
}

function saysNothing(title: string): boolean {
  let name = title;
  for (let before = ""; before !== name;) {
    before = name;
    name = name.replace(BRACKETED, " ");
  }
  name = name.trim().replace(/\s+/gu, " ");
  const words = (name.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((word) => !FILLER_WORDS.has(word));
  return DATE.test(name) || WAITING.test(name) || (words.length > 0 && words.every((word) => CATCH_ALL_WORDS.has(word)));
}

const reclassifiedSchema = zod.strictObject({
  version: zod.literal(1),
  from: ticketClassSchema,
  to: ticketClassSchema,
  actor: oneLine(CLASS_CHANGE_ACTOR_MAX),
  reason: oneLine(CLASS_CHANGE_REASON_MAX),
  at: zod.iso.datetime({ offset: true }),
}).refine((record) => record.from !== record.to);

export type ReclassifiedComment =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "unreadable" }>
  | Readonly<{ kind: "record"; from: TicketClass; to: TicketClass; actor: string; reason: string }>;

/**
 * A Linear comment's reclassification record. The trimmed body must be exactly one closed fence tagged `json reclassified`
 * holding the strict record; a comment with no fence naming reclassified is not a reclassification record. Its `at` is checked, never used.
 */
export function readReclassifiedComment(body: string): ReclassifiedComment {
  const unreadable = { kind: "unreadable" } as const;
  const trimmed = body.trim();
  const root = fromMarkdown(trimmed) as MarkdownNode;
  if (!descendants(root).some((node) => node.type === "code" && /reclassified/iu.test(`${node.lang ?? ""} ${node.meta ?? ""}`))) return { kind: "none" };
  const [fence, ...rest] = root.children ?? [];
  if (fence?.type !== "code" || rest.length > 0 || fence.lang !== "json" || fence.meta !== "reclassified" || !fenceClosed(fence, trimmed.split(LINE_ENDING))) return unreadable;
  const text = (fence.value ?? "").replace(/\r\n?/gu, "\n");
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return unreadable;
  }
  if (parseDocument(text, { schema: "json", uniqueKeys: true, prettyErrors: false }).errors.length > 0) return unreadable;
  const parsed = reclassifiedSchema.safeParse(value);
  if (!parsed.success) return unreadable;
  const { from, to, actor, reason } = parsed.data;
  return { kind: "record", from, to, actor, reason };
}

function findBlock(root: MarkdownNode, lines: readonly string[]): MarkdownNode | null {
  const codes = descendants(root).filter((node) => node.type === "code");
  const isKeel = (node: MarkdownNode): boolean => node.lang === "json" && node.meta === "keel";
  const mistagged = codes.find((node) => !isKeel(node) && /keel/iu.test(`${node.lang ?? ""} ${node.meta ?? ""}`));
  if (mistagged) throw new KeelRejected("mistagged-block", "a fence naming keel must be tagged exactly `json keel`", at(mistagged));
  const children = root.children ?? [];
  const sections = children.filter((node) => node.type === "heading" && node.depth === 2 && headingText(node) === "Keel");
  const fences = codes.filter(isKeel);
  if (sections.length === 0 && fences.length === 0) return null;
  if (sections.length > 1) throw new KeelRejected("duplicate-section", "more than one `## Keel` section", at(sections[1]!));
  if (fences.length > 1) throw new KeelRejected("duplicate-block", "more than one `json keel` block", at(fences[1]!));
  const section = sections[0];
  const fence = fences[0];
  if (fence === undefined) {
    const next = children[children.indexOf(section!) + 1];
    if (next?.type === "code") throw new KeelRejected("mistagged-block", "the `## Keel` block must be tagged exactly `json keel`", at(next));
    throw new KeelRejected("missing-block", "the `## Keel` section has no `json keel` block", at(section!));
  }
  if (!fenceClosed(fence, lines)) throw new KeelRejected("unclosed-block", "the `json keel` block has no closing fence", at(fence));
  if (section === undefined || children.at(-1) !== fence || children.at(-2) !== section) {
    throw new KeelRejected("misplaced-block", "the `json keel` block must be the only content of the final `## Keel` section", at(fence));
  }
  return fence;
}

function fenceClosed(fence: MarkdownNode, lines: readonly string[]): boolean {
  const { start, end } = fence.position!;
  const opening = /^(`{3,}|~{3,})/u.exec(lines[start.line - 1]!.slice(start.column - 1));
  const closing = lines[end.line - 1]!.slice(start.column - 1).trim();
  return opening !== null && end.line > start.line && closing.length >= opening[1]!.length && [...closing].every((mark) => mark === opening[1]![0]);
}

function readRows(lines: readonly string[], listItems: ReadonlySet<number>): Row[] {
  return lines.flatMap((text, index) => {
    if (!OPENSPEC_ROW.test(text)) return [];
    const line = index + 1;
    const row = TASK_ROW.exec(text);
    if (row === null || !TASK_ID.test(row[2]!)) {
      throw new KeelRejected("malformed-row", "a checkbox row must start `- [ ] <id> ` or `- [x] <id> `", { line });
    }
    if (!listItems.has(line)) throw new KeelRejected("row-outside-list", "a checkbox row inside a code or HTML block", { line, task: row[2]! });
    return [{ task: row[2]!, checked: row[1] === "x", line, text: row[3]! }];
  });
}

function parseBlock(fence: MarkdownNode): zod.output<typeof keelBlockSchema> {
  // The YAML parser does not break lines on a bare CR, so both parsers read LF-only text.
  const text = (fence.value ?? "").replace(/\r\n?/gu, "\n");
  const lineAt = (offset: number): number => fence.position!.start.line + text.slice(0, offset).split("\n").length;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    const message = (error as Error).message;
    const offset = syntaxErrorOffset(text, message);
    throw new KeelRejected("invalid-json", message, offset === null ? {} : { line: lineAt(offset) });
  }
  const document = parseDocument(text, { schema: "json", uniqueKeys: true, prettyErrors: false });
  const duplicate = document.errors[0];
  if (duplicate) {
    throw new KeelRejected(duplicate.code === "DUPLICATE_KEY" ? "duplicate-key" : "invalid-json", duplicate.message, { line: lineAt(duplicate.pos[0]) });
  }
  const parsed = keelBlockSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const entry = issue.path[0] === "tasks" && typeof issue.path[1] === "number" ? (value as { tasks: unknown[] }).tasks[issue.path[1]] : null;
    const task = (entry as { task?: unknown } | null)?.task;
    const path = issue.code === "unrecognized_keys" ? [...issue.path, issue.keys[0]!] : issue.path;
    const line = lineAt(deepestRange(document, path)?.[0] ?? 0);
    throw new KeelRejected("invalid-block", `${issue.path.join(".")}: ${issue.message}`, { line, ...(typeof task === "string" ? { task } : {}) });
  }
  return parsed.data;
}

/**
 * Where JSON.parse failed: "at position N", or for an unexpected token the text it quotes (the whole
 * input when short, else up to 10 characters each side), placed back in `text`. Null when ambiguous.
 */
function syntaxErrorOffset(text: string, message: string): number | null {
  const position = /at position (\d+)/u.exec(message)?.[1];
  if (position !== undefined) return Number(position);
  const quoted = /^Unexpected token '(.)', (\.{3})?"(.*)"(\.{3})? is not valid JSON$/su.exec(message);
  if (quoted === null) return null;
  const [, token = "", cutBefore, context = "", cutAfter] = quoted;
  if (cutBefore !== undefined) {
    const start = cutAfter === undefined ? text.length - context.length : text.indexOf(context);
    return start >= 0 && text.lastIndexOf(context) === start ? start + 10 : null;
  }
  if (!text.startsWith(context)) return null;
  if (cutAfter !== undefined) return context.length - 10;
  const offset = text.indexOf(token);
  return offset >= 0 && offset === text.lastIndexOf(token) ? offset : null;
}

/** The source range of the deepest node along `path` that exists; a missing field falls back to its parent. */
function deepestRange(document: ReturnType<typeof parseDocument>, path: readonly PropertyKey[]): readonly number[] | undefined {
  for (let length = path.length; length > 0; length -= 1) {
    const node: unknown = document.getIn(path.slice(0, length), true);
    if (isNode(node) && node.range) return node.range;
  }
  return undefined;
}

function joinRows(rows: readonly Row[], block: readonly KeelBlockTask[]): KeelTask[] {
  const entries = new Map<string, KeelBlockTask>();
  const tickets = new Set<string>();
  for (const entry of block) {
    if (entries.has(entry.task)) throw new KeelRejected("duplicate-task", "a task appears twice in the block", { task: entry.task });
    if (entry.ticket !== null && tickets.has(entry.ticket)) throw new KeelRejected("duplicate-ticket", `${entry.ticket} is on two tasks`, { task: entry.task });
    entries.set(entry.task, entry);
    if (entry.ticket !== null) tickets.add(entry.ticket);
  }
  const seen = new Set<string>();
  const tasks = rows.map((row) => {
    if (seen.has(row.task)) throw new KeelRejected("duplicate-task", "a task has two checkbox rows", row);
    seen.add(row.task);
    const entry = entries.get(row.task);
    if (entry === undefined) throw new KeelRejected("row-without-task", "a checkbox row has no task in the block", row);
    const text = clip(row.text.trim(), KEEL_TASK_TEXT_MAX) || row.task;
    return {
      ...entry, line: row.line, checked: row.checked, ticketStatus: ticketStatusOf(entry, row.checked),
      section: Number.parseInt(row.task, 10), title: clip(text, KEEL_TASK_TITLE_CUT), text,
    };
  });
  const orphan = block.find((entry) => !seen.has(entry.task));
  if (orphan) throw new KeelRejected("task-without-row", "a block task has no checkbox row", { task: orphan.task });
  return tasks;
}

/** Over-long text keeps its first `limit - 1` characters, whole code points only, and ends in an ellipsis. */
function clip(text: string, limit: number): string {
  if (text.length <= limit) return text;
  return `${text.slice(0, limit - 1).replace(/[\uD800-\uDBFF]$/u, "").trimEnd()}…`;
}

/** Each section that has tasks, titled by its `## N.` heading, or "Section N" when it has none. Unnumbered headings are ignored. */
function sectionsOf(tasks: readonly KeelTask[], root: MarkdownNode): KeelSection[] {
  const headings = sectionHeadings(root);
  return [...new Set(tasks.map((task) => task.section))].sort((a, b) => a - b).map((section) => {
    const title = headings.get(section)?.title;
    return { section, title: title === undefined ? `Section ${section}` : clip(title, KEEL_SECTION_TITLE_MAX) };
  });
}

/** The first `## N.` heading of each number, with its whole title. */
function sectionHeadings(root: MarkdownNode): Map<number, KeelSectionName> {
  const headings = new Map<number, KeelSectionName>();
  for (const node of root.children ?? []) {
    const heading = node.type === "heading" && node.depth === 2 ? SECTION_HEADING.exec(headingText(node).trim().replace(/\s+/gu, " ")) : null;
    if (heading !== null && !headings.has(Number(heading[1]))) headings.set(Number(heading[1]), { ...at(node), title: heading[2]! });
  }
  return headings;
}

function ticketStatusOf(entry: KeelBlockTask, checked: boolean): KeelTicketStatus {
  if (entry.ticket !== null) return "ticketed";
  if (checked) return "historical";
  return entry.noPr === null ? "missing" : "no-pr";
}

function checkGraph(block: readonly KeelBlockTask[]): void {
  const edges = new Map(block.map((entry) => [entry.task, entry.dependsOn]));
  for (const entry of block) {
    const named = new Set<string>();
    for (const dependency of entry.dependsOn) {
      if (named.has(dependency)) throw new KeelRejected("repeated-dependency", `${dependency} is listed twice`, entry);
      if (dependency === entry.task) throw new KeelRejected("self-dependency", "a task depends on itself", entry);
      if (!edges.has(dependency)) throw new KeelRejected("unknown-dependency", `${dependency} is not a task`, entry);
      named.add(dependency);
    }
  }
  const cycle = walkDependenciesFirst(block.map((entry) => entry.task), edges, () => undefined);
  if (cycle !== null) throw new KeelRejected("dependency-cycle", cycle.join(" -> "), { task: cycle[0]! });
}

function checkNext({ tasks, next }: zod.output<typeof keelBlockSchema>): void {
  const known = new Set(tasks.map((entry) => entry.task));
  const named = new Set<string>();
  for (const task of next) {
    if (named.has(task)) throw new KeelRejected("repeated-next", `${task} is in next twice`, { task });
    if (!known.has(task)) throw new KeelRejected("unknown-next", `${task} in next is not a task`, { task });
    named.add(task);
  }
}

function listItemLines(root: MarkdownNode): Set<number> {
  return new Set(descendants(root).filter((node) => node.type === "listItem" && node.position?.start.column === 1)
    .map((node) => node.position!.start.line));
}

function descendants(node: MarkdownNode): MarkdownNode[] {
  return (node.children ?? []).flatMap((child) => [child, ...descendants(child)]);
}

function headingText(heading: MarkdownNode): string {
  return descendants(heading).map((node) => node.value ?? "").join("");
}

function at(node: MarkdownNode): Readonly<{ line: number }> {
  return { line: node.position!.start.line };
}
