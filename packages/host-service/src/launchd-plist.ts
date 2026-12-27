const XML_TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>[]*>|<(\/?)([A-Za-z][\w.-]*)((?:\s+[\w:.-]+\s*=\s*"[^"]*")*)\s*(\/?)>|([^<]+)/uy;
const XML_ENTITY = /&(?:(amp|lt|gt|quot|apos)|#(\d+)|#x([\da-fA-F]+));/gu;
const NAMED_ENTITIES = new Map([["amp", "&"], ["lt", "<"], ["gt", ">"], ["quot", "\""], ["apos", "'"]]);
// plutil -lint refuses a scalar outside these forms, so a value it would reject reads as nothing here too.
const SCALAR_FORMS = new Map<string, RegExp>([
  ["string", /^/u],
  ["integer", /^[+-]?\d+$/u],
  ["real", /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/u],
  ["date", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u],
  ["data", /^[A-Za-z0-9+/=\s]*$/u],
]);

/** One value of a property list, as launchd reads it. */
export type PlistValue =
  | Readonly<{ kind: "string" | "integer" | "real" | "date" | "data"; value: string }>
  | Readonly<{ kind: "boolean"; value: boolean }>
  | Readonly<{ kind: "array"; items: readonly PlistValue[] }>
  | Readonly<{ kind: "dict"; entries: ReadonlyMap<string, PlistValue> }>;

/**
 * The top-level dictionary of a launchd plist, read by structure so the compact form this package
 * writes and the indented, key-sorted form plutil writes read the same. Undefined for anything else.
 */
export function readLaunchdPlist(text: string): ReadonlyMap<string, PlistValue> | undefined {
  const plist = onlyChild(readXml(text), "plist");
  const top = plist === undefined ? undefined : plistValue(onlyChild(plist, "dict"));
  return top?.kind === "dict" ? top.entries : undefined;
}

/** The ProgramArguments strings of a launchd plist, or undefined when missing or not all strings. */
export function launchdProgramArguments(text: string): readonly string[] | undefined {
  const value = readLaunchdPlist(text)?.get("ProgramArguments");
  if (value?.kind !== "array") return undefined;
  const words = value.items.flatMap(item => item.kind === "string" ? [item.value] : []);
  return words.length === value.items.length ? words : undefined;
}

/**
 * What launchd executes followed by the argv it passes, or undefined when it cannot be read. `Program`
 * overrides the first argument as the executable; a `BundleProgram` resolves inside a bundle, so it is never read as ours.
 */
export function launchdLaunchCommand(text: string): readonly string[] | undefined {
  const plist = readLaunchdPlist(text);
  const words = plist === undefined ? undefined : launchdProgramArguments(text);
  const program = plist?.get("Program");
  if (words === undefined || words.length === 0 || plist!.has("BundleProgram") || (program !== undefined && program.kind !== "string")) return undefined;
  return [program?.value ?? words[0]!, ...words];
}

/** The keys whose values differ between two launchd plists, nested keys dotted, or undefined when either cannot be read. */
export function launchdPlistDifferences(left: string, right: string): readonly string[] | undefined {
  const [before, after] = [readLaunchdPlist(left), readLaunchdPlist(right)];
  return before === undefined || after === undefined ? undefined : dictDifferences(before, after, "");
}

function dictDifferences(left: ReadonlyMap<string, PlistValue>, right: ReadonlyMap<string, PlistValue>, prefix: string): string[] {
  const keys = [...new Set([...left.keys(), ...right.keys()])].sort();
  return keys.flatMap(key => {
    const [before, after] = [left.get(key), right.get(key)];
    if (before?.kind === "dict" && after?.kind === "dict") return dictDifferences(before.entries, after.entries, `${prefix}${key}.`);
    return before !== undefined && after !== undefined && sameValue(before, after) ? [] : [`${prefix}${key}`];
  });
}

function sameValue(left: PlistValue, right: PlistValue): boolean {
  if (left.kind === "dict" || right.kind === "dict") {
    return left.kind === "dict" && right.kind === "dict" && dictDifferences(left.entries, right.entries, "").length === 0;
  }
  if (left.kind === "array" || right.kind === "array") {
    return left.kind === "array" && right.kind === "array" && left.items.length === right.items.length
      && left.items.every((item, index) => sameValue(item, right.items[index]!));
  }
  return left.kind === right.kind && left.value === right.value;
}

export function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("\"", "&quot;");
}

type XmlElement = { name: string; children: XmlElement[]; text: string };

function plistValue(element: XmlElement | undefined): PlistValue | undefined {
  if (element === undefined) return undefined;
  const { name, children, text } = element;
  const form = SCALAR_FORMS.get(name);
  if (form !== undefined) return children.length === 0 && form.test(text) ? { kind: name as "string", value: text } : undefined;
  if (name === "true" || name === "false") return children.length === 0 && text === "" ? { kind: "boolean", value: name === "true" } : undefined;
  if (text.trim() !== "") return undefined;
  if (name === "array") {
    const items = children.map(plistValue);
    return items.every(item => item !== undefined) ? { kind: "array", items } : undefined;
  }
  if (name !== "dict" || children.length % 2 !== 0) return undefined;
  const entries = new Map<string, PlistValue>();
  for (let index = 0; index < children.length; index += 2) {
    const key = children[index]!;
    const value = plistValue(children[index + 1]);
    if (key.name !== "key" || key.children.length > 0 || entries.has(key.text) || value === undefined) return undefined;
    entries.set(key.text, value);
  }
  return { kind: "dict", entries };
}

/** A tree of the elements in `text`; undefined for anything outside the plain XML a plist uses. */
function readXml(text: string): XmlElement | undefined {
  const root: XmlElement = { name: "", children: [], text: "" };
  const open = [root];
  for (let index = 0; index < text.length;) {
    XML_TOKEN.lastIndex = index;
    const match = XML_TOKEN.exec(text);
    if (match === null) return undefined;
    index = XML_TOKEN.lastIndex;
    const [, closing, name, attributes, selfClosing, content] = match;
    const parent = open.at(-1)!;
    if (content !== undefined) {
      const decoded = decodeXmlText(content);
      if (decoded === undefined) return undefined;
      parent.text += decoded;
    } else if (name !== undefined && closing === "/") {
      if (parent.name !== name || attributes !== "" || selfClosing === "/") return undefined;
      open.pop();
    } else if (name !== undefined) {
      const element: XmlElement = { name, children: [], text: "" };
      parent.children.push(element);
      if (selfClosing !== "/") open.push(element);
    }
  }
  return open.length === 1 ? root : undefined;
}

function onlyChild(parent: XmlElement | undefined, name: string): XmlElement | undefined {
  const [child, ...rest] = parent?.children ?? [];
  return child?.name === name && rest.length === 0 && parent!.text.trim() === "" ? child : undefined;
}

function decodeXmlText(text: string): string | undefined {
  let valid = !text.replaceAll(XML_ENTITY, "").includes("&");
  const decoded = text.replaceAll(XML_ENTITY, (entity, named: string | undefined, decimal: string | undefined, hex: string | undefined) => {
    if (named !== undefined) return NAMED_ENTITIES.get(named)!;
    const point = decimal === undefined ? Number.parseInt(hex!, 16) : Number.parseInt(decimal, 10);
    if (point > 0x10ffff) valid = false;
    return valid ? String.fromCodePoint(point) : entity;
  });
  return valid ? decoded : undefined;
}
