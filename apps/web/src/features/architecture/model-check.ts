import { drawLevel } from "./levels.ts";
import type { ArchitectureModel, BoxKind, ConnectionKind, GroupedArchitectureModel } from "./model.ts";

/** Returns a file's text by repository path (forward slashes), or undefined when there is no such file. */
export type ArchitectureFileReader = (path: string) => string | undefined;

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

const MAX_LABEL_LENGTH = 60;
const MAX_DESCRIPTION_LENGTH = 120;
const MAX_DETAILS_LENGTH = 600;
/** Most boxes one group may draw, its own boxes plus the stand-ins for the boxes they connect to. */
const MAX_GROUP_SIZE = 12;

const KEBAB_CASE = /^[a-z0-9]+(-[a-z0-9]+)*$/;

type Fields = Record<string, unknown>;

function isFields(value: unknown): value is Fields {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoxKind(kind: unknown): kind is BoxKind {
  return typeof kind === "string" && Object.hasOwn(PARENT_KIND_BY_BOX_KIND, kind);
}

function quoted(value: unknown): string {
  return typeof value === "string" ? `"${value}"` : String(value);
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

type BoxIndex = {
  readonly boxById: ReadonlyMap<string, Fields>;
  readonly boxesWithParts: ReadonlySet<string>;
};

/**
 * Validates an architecture model and resolves each code pointer through `readFile`.
 * Returns one line per problem, each naming the box, connection or group; an empty list means the model passes.
 * Line endings never change the result: file text and symbols are compared with CRLF read as LF.
 */
export function checkArchitectureModel(model: unknown, readFile: ArchitectureFileReader): string[] {
  if (!isFields(model) || !Array.isArray(model.boxes) || !Array.isArray(model.connections)) {
    return ["the model is not an object with boxes and connections lists"];
  }
  const boxes = (model.boxes as unknown[]).map((box) => (isFields(box) ? box : {}));
  const connections = (model.connections as unknown[]).map((connection) => (isFields(connection) ? connection : {}));
  const index = indexBoxes(boxes);
  const checkPointers = pointerChecker(readFile);
  const levels = (Array.isArray(model.levels) ? (model.levels as unknown[]) : []).map((level) => (isFields(level) ? level : {}));
  return [
    ...checkIds(boxes, connections),
    ...boxes.flatMap((box) => checkBox(box, index)),
    ...connections.flatMap((connection) => checkConnection(connection, index)),
    ...checkGroupMembership(boxes, levels),
    // The level rule walks parents to the top, which never ends on a loop; checkBox already reports a loop as a wrong parent kind.
    ...(parentsLoop(index) ? [] : checkGroupSizes({ boxes, connections } as unknown as ArchitectureModel, levels)),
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

function parentsLoop(index: BoxIndex): boolean {
  return [...index.boxById.keys()].some((start) => {
    const seen = new Set<unknown>();
    for (let id: unknown = start; typeof id === "string" && index.boxById.has(id); id = index.boxById.get(id)?.parent) {
      if (seen.has(id)) return true;
      seen.add(id);
    }
    return false;
  });
}

function checkIds(boxes: readonly Fields[], connections: readonly Fields[]): string[] {
  const problems: string[] = [];
  const seenIds = new Set<string>();
  const items = [...boxes.map((box) => ["box", box.id] as const), ...connections.map((connection) => ["connection", connection.id] as const)];
  for (const [where, id] of items) {
    if (typeof id !== "string" || !KEBAB_CASE.test(id)) problems.push(`${where} id ${quoted(id)} is not kebab-case`);
    if (typeof id === "string") {
      if (seenIds.has(id)) problems.push(`${where} id "${id}" is repeated`);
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
    else if (index.boxesWithParts.has(end)) problems.push(`${where}: end "${end}" has parts, so the connection belongs on one of them`);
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
  for (const group of groupEntries(levels)) {
    const levelBox = group.level === null ? null : model.boxes.find((box) => box.id === group.level);
    if (levelBox === undefined) continue;
    const own = new Set(group.boxIds.filter((id): id is string => typeof id === "string" && model.boxes.some((box) => box.id === id && box.parent === group.level)));
    const standIns = new Set<string>();
    for (const line of drawLevel(model, levelBox).lines) {
      if (own.has(line.source) && !own.has(line.target)) standIns.add(line.target);
      if (own.has(line.target) && !own.has(line.source)) standIns.add(line.source);
    }
    const size = own.size + standIns.size;
    if (size > MAX_GROUP_SIZE) {
      problems.push(`${group.where}: draws ${size} boxes (${own.size} own, ${standIns.size} stand-ins), over ${MAX_GROUP_SIZE}`);
    }
  }
  return problems;
}

/** Returns a pointer check that reads each file once, with CRLF read as LF. */
function pointerChecker(readFile: ArchitectureFileReader): (where: string, pointers: unknown) => string[] {
  const fileCache = new Map<string, string | undefined>();
  const readNormalized = (path: string): string | undefined => {
    if (!fileCache.has(path)) {
      const text = readFile(path);
      fileCache.set(path, text === undefined ? undefined : normalizeLineEndings(text));
    }
    return fileCache.get(path);
  };
  return (where, pointers) => {
    if (!Array.isArray(pointers) || pointers.length === 0) return [`${where}: has no code pointer`];
    return (pointers as unknown[]).flatMap((pointer): string[] => {
      const fields = isFields(pointer) ? pointer : {};
      if (typeof fields.path !== "string" || fields.path.trim() === "") return [`${where}: a pointer has no path`];
      if (typeof fields.symbol !== "string" || fields.symbol.trim() === "") {
        return [`${where}: the pointer to ${fields.path} has an empty symbol`];
      }
      const text = readNormalized(fields.path);
      if (text === undefined) return [`${where}: ${fields.path} does not exist`];
      if (!text.includes(normalizeLineEndings(fields.symbol))) return [`${where}: ${fields.path} does not contain "${fields.symbol}"`];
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
