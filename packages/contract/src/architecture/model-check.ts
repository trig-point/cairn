import { z } from "zod";
import { drawLevel, MAX_BOXES_PER_SCREEN, type DrawnLevel } from "./level-rule.ts";
import type { ArchitectureModel, BoxKind, ConnectionKind, GroupedArchitectureModel } from "./model.ts";

/** Returns a file's text by repository path (forward slashes), or undefined when there is no such file. */
export type ArchitectureFileReader = (path: string) => string | undefined;

/** A well-formed pointer whose file is not there, or does not hold its text. */
export type OutdatedLink = Readonly<{ path: string; symbol: string }>;

/** `link` is set when the problem is only that a link is outdated. */
type PointerProblem = Readonly<{ line: string; link?: OutdatedLink }>;

/** The one parent kind each box kind may sit in; null means the box has no parent. */
export const PARENT_KIND_BY_BOX_KIND = {
  person: null,
  system: null,
  "outside-service": null,
  program: "system",
  store: "system",
  part: "program",
} as const satisfies Record<BoxKind, BoxKind | null>;

export const CONNECTION_KINDS = ["http", "websocket", "socket", "process", "file", "call"] as const satisfies readonly ConnectionKind[];

export const MAX_LABEL_LENGTH = 60;
export const MAX_DESCRIPTION_LENGTH = 120;
export const MAX_DETAILS_LENGTH = 600;

/** The most boxes, connections and pointers a map may hold, several times what Cairn's own map uses. Only counts are limited here; a reader of another repository caps the bytes. */
export const MAX_BOXES = 200;
export const MAX_CONNECTIONS = 400;
export const MAX_POINTERS = 1000;

/** A part in a program in a system. */
const MAX_PARENT_DEPTH = 3;
const MAX_QUOTED_LENGTH = 200;

const pointersSchema = z.array(z.strictObject({ path: z.string(), symbol: z.string() }));

/** The shape of a map, shared by the check and the map response so the two cannot drift. */
export const architectureModelSchema: z.ZodType<GroupedArchitectureModel> = z.strictObject({
  boxes: z.array(z.strictObject({
    id: z.string(), kind: z.enum(Object.keys(PARENT_KIND_BY_BOX_KIND) as BoxKind[]), name: z.string(),
    technology: z.string(), description: z.string(), details: z.string(), parent: z.string().nullable(),
    libraries: z.array(z.string()).exactOptional(), pointers: pointersSchema,
  })),
  connections: z.array(z.strictObject({
    id: z.string(), from: z.string(), to: z.string(), kind: z.enum(CONNECTION_KINDS), label: z.string(), pointers: pointersSchema,
  })),
  levels: z.array(z.strictObject({
    level: z.string().nullable(),
    groups: z.array(z.strictObject({ name: z.string(), boxes: z.array(z.string()) })),
  })),
});

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoxKind(kind: unknown): kind is BoxKind {
  return typeof kind === "string" && Object.hasOwn(PARENT_KIND_BY_BOX_KIND, kind);
}

/** Never converts an object to text: parsed JSON can carry a `toString` that is not a function. */
function quoted(value: unknown): string {
  if (typeof value === "string") return value.length > MAX_QUOTED_LENGTH ? `"${value.slice(0, MAX_QUOTED_LENGTH)}..."` : `"${value}"`;
  if (Array.isArray(value)) return "(a list)";
  return isFields(value) ? "(an object)" : String(value);
}

/** Separate tests rather than one pattern: a repeated group overflows the stack on a very long id. */
function isKebabCase(id: string): boolean {
  return /^[a-z0-9-]+$/.test(id) && !id.startsWith("-") && !id.endsWith("-") && !id.includes("--");
}

function listOf(value: unknown): unknown[] {
  return Array.isArray(value) ? (value as unknown[]) : [];
}

function fieldOf(value: unknown, field: string): unknown {
  return isFields(value) ? value[field] : undefined;
}

/** One line per list over its limit. Only lengths are read, before any work that grows faster than the map. */
function limitProblems(model: unknown): string[] {
  const boxes = listOf(fieldOf(model, "boxes"));
  const connections = listOf(fieldOf(model, "connections"));
  const levels = listOf(fieldOf(model, "levels"));
  const total = (items: readonly unknown[], field: string) => items.reduce<number>((sum, item) => sum + listOf(fieldOf(item, field)).length, 0);
  const counts: [string, number, number][] = [
    ["boxes", boxes.length, MAX_BOXES],
    ["connections", connections.length, MAX_CONNECTIONS],
    ["pointers", total(boxes, "pointers") + total(connections, "pointers"), MAX_POINTERS],
    ["library names", total(boxes, "libraries"), MAX_BOXES],
    // One level per box with parts, plus the system level.
    ["level entries", levels.length, MAX_BOXES + 1],
  ];
  // Counted only once the levels are few enough to walk.
  if (levels.length <= MAX_BOXES + 1) {
    const groups = levels.flatMap((level) => listOf(fieldOf(level, "groups")));
    counts.push(["groups", groups.length, MAX_BOXES]);
    if (groups.length <= MAX_BOXES) counts.push(["boxes listed in groups", total(groups, "boxes"), MAX_BOXES]);
  }
  return counts.flatMap(([what, count, limit]) => (count > limit ? [`the model has ${count} ${what}, over ${limit}`] : []));
}

/** What the strict shape refuses, naming the box or connection by id. */
function shapeProblems(model: unknown): string[] {
  const parsed = architectureModelSchema.safeParse(model);
  if (parsed.success) return [];
  return parsed.error.issues.map((issue) => {
    const [list, position, ...rest] = issue.path;
    const item = typeof list === "string" && typeof position === "number" ? listOf(fieldOf(model, list))[position] : undefined;
    const named = list === "boxes" ? "box" : list === "connections" ? "connection" : undefined;
    const where = named !== undefined && item !== undefined ? `${named} ${quoted(fieldOf(item, "id"))}` : "the model";
    const field = (where === "the model" ? issue.path : rest).join(".");
    return `${where}: ${field === "" ? "" : `${field}: `}${issue.message.slice(0, MAX_QUOTED_LENGTH)}`;
  });
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

type BoxIndex = {
  readonly boxById: ReadonlyMap<string, Fields>;
  readonly boxesWithParts: ReadonlySet<string>;
};

/** Why a pointer path is not a plain repository path, or undefined when it is one. */
function pathProblem(path: string): string | undefined {
  if (/\p{Cc}/u.test(path)) return "has a control character";
  if (path.includes("\\")) return "has a backslash";
  if (path.startsWith("/")) return 'starts with "/"';
  if (path.endsWith("/")) return 'ends with "/"';
  const segments = path.split("/");
  if (segments.includes("")) return "has an empty segment";
  const dots = segments.find((segment) => segment === "." || segment === "..");
  return dots === undefined ? undefined : `has a "${dots}" segment`;
}

/**
 * The distinct safe file paths the model points at, so a caller can read them all before running the check
 * against them in memory. The check never asks its reader for any other path.
 */
export function architecturePointerPaths(model: unknown): string[] {
  if (!isFields(model) || limitProblems(model).length > 0) return [];
  const items = [model.boxes, model.connections].flatMap((list) => (Array.isArray(list) ? (list as unknown[]) : []));
  const paths = items.flatMap((item) => (isFields(item) && Array.isArray(item.pointers) ? (item.pointers as unknown[]) : []))
    .flatMap((pointer) => (isFields(pointer) && typeof pointer.path === "string" && pointer.path.trim() !== "" ? [pointer.path] : []));
  return [...new Set(paths)].filter((path) => pathProblem(path) === undefined);
}

/**
 * Validates an architecture model and resolves each code pointer through `readFile`.
 * Returns one line per problem, each naming the box, connection or group; an empty list means the model passes.
 * Line endings never change the result: file text and symbols are compared with CRLF read as LF.
 */
export function checkArchitectureModel(model: unknown, readFile: ArchitectureFileReader): string[] {
  const problems = modelProblems(model, readFile);
  return problems.length > 0 ? problems.map((problem) => problem.line) : shapeProblems(model);
}

/**
 * The same check for a reader that draws a map with outdated links: `faults` refuse the map, and each entry of
 * `outdated` is one link to mark. A map with no faults has the shape of a map.
 */
export function judgeArchitectureModel(model: unknown, readFile: ArchitectureFileReader): { faults: string[]; outdated: OutdatedLink[] } {
  const problems = modelProblems(model, readFile);
  const faults = problems.filter((problem) => problem.link === undefined).map((problem) => problem.line);
  return {
    faults: faults.length > 0 ? faults : shapeProblems(model),
    outdated: problems.flatMap((problem) => problem.link ?? []),
  };
}

function modelProblems(model: unknown, readFile: ArchitectureFileReader): PointerProblem[] {
  const fault = (line: string): PointerProblem => ({ line });
  if (!isFields(model) || !Array.isArray(model.boxes) || !Array.isArray(model.connections)) {
    return [fault("the model is not an object with boxes and connections lists")];
  }
  const overLimit = limitProblems(model);
  if (overLimit.length > 0) return overLimit.map(fault);
  const boxes = (model.boxes as unknown[]).map((box) => (isFields(box) ? box : {}));
  const connections = (model.connections as unknown[]).map((connection) => (isFields(connection) ? connection : {}));
  const index = indexBoxes(boxes);
  const checkPointers = pointerChecker(readFile);
  const levels = (Array.isArray(model.levels) ? (model.levels as unknown[]) : []).map((level) => (isFields(level) ? level : {}));
  return [
    ...[
      ...checkIds(boxes, connections),
      ...boxes.flatMap((box) => checkBox(box, index)),
      ...connections.flatMap((connection) => checkConnection(connection, index)),
      ...checkGroupMembership(boxes, levels),
      ...(parentsTooDeep(boxes) ? [] : checkGroupSizes({ boxes, connections } as unknown as ArchitectureModel, levels)),
    ].map(fault),
    ...boxes.flatMap((box) => checkPointers(`box ${quoted(box.id)}`, box.pointers)),
    ...connections.flatMap((connection) => checkPointers(`connection ${quoted(connection.id)}`, connection.pointers)),
  ];
}

function indexBoxes(boxes: readonly Fields[]): BoxIndex {
  const boxById = new Map<string, Fields>();
  const boxesWithParts = new Set<string>();
  for (const box of boxes) {
    if (typeof box.id === "string" && !boxById.has(box.id)) boxById.set(box.id, box);
    if (typeof box.parent === "string") boxesWithParts.add(box.parent);
  }
  return { boxById, boxesWithParts };
}

/**
 * Whether any box's parents run deeper than the kinds allow, a loop included. The level rule's cost grows with that
 * depth and never ends on a loop. Follows ids of any type, as the level rule does; checkBox reports the wrong parent.
 */
function parentsTooDeep(boxes: readonly Fields[]): boolean {
  const byId = new Map<unknown, Fields>();
  for (const box of boxes) if (!byId.has(box.id)) byId.set(box.id, box);
  const parentOf = (box: Fields) => (box.parent === null || box.parent === undefined ? undefined : byId.get(box.parent));
  return boxes.some((start) => {
    let box = parentOf(start);
    for (let depth = 1; box !== undefined && depth < MAX_PARENT_DEPTH; depth += 1) box = parentOf(box);
    return box !== undefined;
  });
}

function checkIds(boxes: readonly Fields[], connections: readonly Fields[]): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  const items = [...boxes.map((box) => ["box", box.id] as const), ...connections.map((connection) => ["connection", connection.id] as const)];
  for (const [where, id] of items) {
    if (typeof id !== "string" || !isKebabCase(id)) problems.push(`${where} id ${quoted(id)} is not kebab-case`);
    if (typeof id === "string") {
      if (seenIds.has(id)) problems.push(`${where} id ${quoted(id)} is repeated`);
      seenIds.add(id);
    }
  }
  return problems;
}

function checkBox(box: Fields, index: BoxIndex): string[] {
  const problems: string[] = [];
  const where = `box ${quoted(box.id)}`;
  checkRequiredText(problems, where, "name", box.name);
  checkRequiredText(problems, where, "technology", box.technology);
  checkText(problems, where, "description", box.description, MAX_DESCRIPTION_LENGTH);
  checkRequiredText(problems, where, "details", box.details);
  if (typeof box.details === "string" && box.details.trim() !== "") checkText(problems, where, "details", box.details, MAX_DETAILS_LENGTH);
  const librariesProblem = checkLibraries(box);
  if (librariesProblem !== undefined) problems.push(`${where}: ${librariesProblem}`);
  if (!isBoxKind(box.kind)) {
    problems.push(`${where}: kind ${quoted(box.kind)} is not one of ${Object.keys(PARENT_KIND_BY_BOX_KIND).join(", ")}`);
    return problems;
  }
  const neededParentKind = PARENT_KIND_BY_BOX_KIND[box.kind];
  if (box.parent === null || box.parent === undefined) {
    if (neededParentKind !== null) problems.push(`${where}: a ${box.kind} needs a parent of kind ${neededParentKind}`);
    // The page finds roots by a null parent, so an absent one would leave the box undrawn.
    else if (box.parent === undefined) problems.push(`${where}: a ${box.kind} needs its parent set to null`);
    return problems;
  }
  const parent = typeof box.parent === "string" ? index.boxById.get(box.parent) : undefined;
  if (parent === undefined) problems.push(`${where}: parent ${quoted(box.parent)} does not exist`);
  else if (neededParentKind === null) problems.push(`${where}: a ${box.kind} has no parent, but sits in ${quoted(box.parent)}`);
  else if (parent.kind !== neededParentKind) {
    problems.push(`${where}: a ${box.kind} needs a parent of kind ${neededParentKind}, not ${quoted(parent.kind)}`);
  }
  return problems;
}

function checkConnection(connection: Fields, index: BoxIndex): string[] {
  const problems: string[] = [];
  const where = `connection ${quoted(connection.id)}`;
  if (!(CONNECTION_KINDS as readonly unknown[]).includes(connection.kind)) {
    problems.push(`${where}: kind ${quoted(connection.kind)} is not one of ${CONNECTION_KINDS.join(", ")}`);
  }
  checkText(problems, where, "label", connection.label, MAX_LABEL_LENGTH);
  for (const end of [connection.from, connection.to]) {
    if (typeof end !== "string" || !index.boxById.has(end)) problems.push(`${where}: end ${quoted(end)} does not exist`);
    else if (index.boxesWithParts.has(end)) problems.push(`${where}: end ${quoted(end)} has parts, so the connection belongs on one of them`);
  }
  return problems;
}

type GroupEntry = { readonly where: string; readonly name: string; readonly level: unknown; readonly boxIds: readonly unknown[] };

function levelName(level: unknown): string {
  return level === null ? "the system level" : `level ${quoted(level)}`;
}

function groupEntries(levels: readonly Fields[]): GroupEntry[] {
  return levels.flatMap((entry) =>
    (Array.isArray(entry.groups) ? (entry.groups as unknown[]) : []).map((group) => {
      const fields = isFields(group) ? group : {};
      const name = typeof fields.name === "string" ? fields.name : "";
      return {
        where: `group ${quoted(name)} on ${levelName(entry.level)}`,
        name,
        level: entry.level,
        boxIds: Array.isArray(fields.boxes) ? (fields.boxes as unknown[]) : [],
      };
    }),
  );
}

/** Each box sits in exactly one group of the level that shows it, and a group lists only that level's own boxes, each once. */
function checkGroupMembership(boxes: readonly Fields[], levels: readonly Fields[]): string[] {
  const problems: string[] = [];
  const groups = groupEntries(levels);
  const listedLevels = levels.map((entry) => entry.level);
  // The page reads only a level's first entry.
  for (const level of new Set(listedLevels.filter((level, position) => listedLevels.indexOf(level) !== position))) {
    problems.push(`${levelName(level)} has more than one entry`);
  }
  for (const group of groups) {
    if (group.name.trim() === "") problems.push(`a group on ${levelName(group.level)} has no name`);
    if (group.boxIds.length === 0) problems.push(`${group.where}: lists no boxes`);
    for (const id of new Set(group.boxIds.filter((id, position) => group.boxIds.indexOf(id) !== position))) {
      problems.push(`${group.where}: lists ${quoted(id)} more than once`);
    }
    for (const id of group.boxIds) {
      const own = boxes.some((box) => box.id === id && box.parent === group.level);
      if (!own) problems.push(`${group.where}: ${quoted(id)} is not one of the level's own boxes`);
    }
  }
  for (const box of boxes) {
    if (typeof box.id !== "string") continue;
    const holders = groups.filter((group) => group.level === box.parent && group.boxIds.includes(box.id));
    if (holders.length === 0) problems.push(`box "${box.id}": is in no group on its level`);
    else if (holders.length > 1) {
      problems.push(`box "${box.id}": is in more than one group on its level: ${holders.map((group) => quoted(group.name)).join(", ")}`);
    }
  }
  return problems;
}

/** A group draws its own boxes plus one stand-in for each distinct box outside it that a drawn line reaches. */
function checkGroupSizes(model: ArchitectureModel, levels: readonly Fields[]): string[] {
  const problems: string[] = [];
  const drawnByLevel = new Map<unknown, DrawnLevel>();
  for (const group of groupEntries(levels)) {
    const levelBox = group.level === null ? null : model.boxes.find((box) => box.id === group.level);
    if (levelBox === undefined) continue;
    const own = new Set(group.boxIds.filter((id): id is string => typeof id === "string" && model.boxes.some((box) => box.id === id && box.parent === group.level)));
    const standIns = new Set<string>();
    const drawn = drawnByLevel.get(group.level) ?? drawLevel(model, levelBox);
    drawnByLevel.set(group.level, drawn);
    for (const line of drawn.lines) {
      if (own.has(line.source) && !own.has(line.target)) standIns.add(line.target);
      if (own.has(line.target) && !own.has(line.source)) standIns.add(line.source);
    }
    const size = own.size + standIns.size;
    if (size > MAX_BOXES_PER_SCREEN) {
      problems.push(`${group.where}: draws ${size} boxes (${own.size} own, ${standIns.size} stand-ins), over ${MAX_BOXES_PER_SCREEN}`);
    }
  }
  return problems;
}

/** Returns a pointer check that reads each file once, with CRLF read as LF. */
function pointerChecker(readFile: ArchitectureFileReader): (where: string, pointers: unknown) => PointerProblem[] {
  const fileCache = new Map<string, string | undefined>();
  const readNormalized = (path: string): string | undefined => {
    if (!fileCache.has(path)) {
      const text = readFile(path);
      fileCache.set(path, text === undefined ? undefined : normalizeLineEndings(text));
    }
    return fileCache.get(path);
  };
  return (where, pointers) => {
    if (!Array.isArray(pointers) || pointers.length === 0) return [{ line: `${where}: has no code pointer` }];
    return (pointers as unknown[]).flatMap((pointer): PointerProblem[] => {
      const fields = isFields(pointer) ? pointer : {};
      if (typeof fields.path !== "string" || fields.path.trim() === "") return [{ line: `${where}: a pointer has no path` }];
      const unsafe = pathProblem(fields.path);
      // Escaped so a control character in the path cannot reach a terminal or a log.
      if (unsafe !== undefined) return [{ line: `${where}: pointer path ${JSON.stringify(fields.path)} ${unsafe}` }];
      if (typeof fields.symbol !== "string" || fields.symbol.trim() === "") {
        return [{ line: `${where}: the pointer to ${fields.path} has an empty symbol` }];
      }
      const text = readNormalized(fields.path);
      const link = { path: fields.path, symbol: fields.symbol };
      if (text === undefined) return [{ line: `${where}: ${fields.path} does not exist`, link }];
      if (!text.includes(normalizeLineEndings(fields.symbol))) return [{ line: `${where}: ${fields.path} does not contain "${fields.symbol}"`, link }];
      return [];
    });
  };
}

function checkLibraries(box: Fields): string | undefined {
  if (box.libraries === undefined) return undefined;
  if (box.kind !== "program") return "only a program lists libraries";
  if (!Array.isArray(box.libraries)) return "libraries is not a list";
  if ((box.libraries as unknown[]).some((library) => typeof library !== "string" || library.trim() === "")) return "a library name is blank";
  return undefined;
}

function checkRequiredText(problems: string[], where: string, field: string, value: unknown): void {
  if (typeof value !== "string" || value.trim() === "") problems.push(`${where}: has no ${field}`);
}

function checkText(problems: string[], where: string, field: string, value: unknown, maxLength: number): void {
  if (typeof value !== "string") problems.push(`${where}: has no ${field}`);
  else if (value.length > maxLength) problems.push(`${where}: ${field} is ${value.length} characters, over ${maxLength}`);
}

/** The one line printed when the check passes. */
export function describeCheckedModel(model: GroupedArchitectureModel): string {
  const pointerCount = [...model.boxes, ...model.connections].reduce((total, item) => total + item.pointers.length, 0);
  return `Checked ${model.boxes.length} boxes, ${model.connections.length} connections and ${pointerCount} pointers: no problems.`;
}
