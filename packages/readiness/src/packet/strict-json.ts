export type StrictJsonValue = string | StrictJsonObject;

export interface StrictJsonObject {
  readonly [key: string]: StrictJsonValue;
}

export type StrictJsonFailure =
  | "unparsable-json"
  | "duplicate-json-key"
  | "unsupported-json-value"
  | "excessive-nesting";

const MAX_NESTING_DEPTH = 8;

export type StrictJsonResult =
  | {readonly ok: true; readonly value: StrictJsonObject}
  | {readonly ok: false; readonly failure: StrictJsonFailure; readonly detail: string};

class StrictJsonError extends Error {
  readonly failure: StrictJsonFailure;

  constructor(failure: StrictJsonFailure, message: string) {
    super(message);
    this.name = "StrictJsonError";
    this.failure = failure;
  }
}

interface Cursor {
  readonly text: string;
  offset: number;
}

const WHITESPACE = new Set([" ", "\t", "\n", "\r"]);

const SIMPLE_ESCAPES = new Map([
  ['"', '"'],
  ["\\", "\\"],
  ["/", "/"],
  ["b", "\b"],
  ["f", "\f"],
  ["n", "\n"],
  ["r", "\r"],
  ["t", "\t"],
]);

const UNICODE_ESCAPE_PATTERN = /^[0-9a-fA-F]{4}$/;

function skipWhitespace(cursor: Cursor): void {
  while (cursor.offset < cursor.text.length && WHITESPACE.has(cursor.text[cursor.offset]!)) {
    cursor.offset += 1;
  }
}

function expectCharacter(cursor: Cursor, character: string): void {
  if (cursor.text[cursor.offset] !== character) {
    throw new StrictJsonError("unparsable-json", `expected ${character} at offset ${cursor.offset}`);
  }
  cursor.offset += 1;
}

function readEscape(cursor: Cursor): string {
  const marker = cursor.text[cursor.offset];
  if (marker === undefined) {
    throw new StrictJsonError("unparsable-json", "unterminated escape sequence");
  }
  cursor.offset += 1;

  const simple = SIMPLE_ESCAPES.get(marker);
  if (simple !== undefined) return simple;
  if (marker !== "u") {
    throw new StrictJsonError("unparsable-json", `unknown escape \\${marker}`);
  }

  const codeUnit = cursor.text.slice(cursor.offset, cursor.offset + 4);
  if (!UNICODE_ESCAPE_PATTERN.test(codeUnit)) {
    throw new StrictJsonError("unparsable-json", `malformed unicode escape at offset ${cursor.offset}`);
  }
  cursor.offset += 4;
  return String.fromCharCode(Number.parseInt(codeUnit, 16));
}

function readString(cursor: Cursor): string {
  expectCharacter(cursor, '"');
  let value = "";
  for (;;) {
    const character = cursor.text[cursor.offset];
    if (character === undefined) {
      throw new StrictJsonError("unparsable-json", "unterminated string");
    }
    cursor.offset += 1;

    if (character === '"') return value;
    if (character === "\\") {
      value += readEscape(cursor);
      continue;
    }
    if (character < " ") {
      throw new StrictJsonError("unparsable-json", `unescaped control character at offset ${cursor.offset - 1}`);
    }
    value += character;
  }
}

function readValue(cursor: Cursor, depth: number): StrictJsonValue {
  const character = cursor.text[cursor.offset];
  if (character === '"') return readString(cursor);
  if (character === "{") return readObject(cursor, depth + 1);
  throw new StrictJsonError("unsupported-json-value", `only strings and objects are allowed; found ${character ?? "end of input"} at offset ${cursor.offset}`);
}

function readMember(
  cursor: Cursor,
  members: Map<string, StrictJsonValue>,
  depth: number,
): void {
  skipWhitespace(cursor);
  // Compare decoded names so Unicode escapes cannot hide a duplicate key.
  const key = readString(cursor);
  if (members.has(key)) {
    throw new StrictJsonError("duplicate-json-key", `duplicate key ${JSON.stringify(key)}`);
  }
  skipWhitespace(cursor);
  expectCharacter(cursor, ":");
  skipWhitespace(cursor);
  members.set(key, readValue(cursor, depth));
}

function readObject(cursor: Cursor, depth: number): StrictJsonObject {
  if (depth > MAX_NESTING_DEPTH) {
    throw new StrictJsonError("excessive-nesting", `nesting deeper than ${MAX_NESTING_DEPTH} at offset ${cursor.offset}`);
  }
  expectCharacter(cursor, "{");
  const members = new Map<string, StrictJsonValue>();

  skipWhitespace(cursor);
  if (cursor.text[cursor.offset] === "}") {
    cursor.offset += 1;
    return Object.freeze(Object.fromEntries(members));
  }

  for (;;) {
    readMember(cursor, members, depth);
    skipWhitespace(cursor);
    const separator = cursor.text[cursor.offset];
    if (separator === ",") {
      cursor.offset += 1;
      continue;
    }
    if (separator === "}") {
      cursor.offset += 1;
      return Object.freeze(Object.fromEntries(members));
    }
    throw new StrictJsonError("unparsable-json", `expected , or } at offset ${cursor.offset}`);
  }
}

export function parseStrictJsonObject(text: string): StrictJsonResult {
  const cursor: Cursor = {text, offset: 0};
  try {
    skipWhitespace(cursor);
    const value = readObject(cursor, 1);
    skipWhitespace(cursor);
    if (cursor.offset !== text.length) {
      throw new StrictJsonError("unparsable-json", `trailing content at offset ${cursor.offset}`);
    }
    return {ok: true, value};
  } catch (error) {
    if (error instanceof StrictJsonError) {
      return {ok: false, failure: error.failure, detail: error.message};
    }
    throw error;
  }
}
