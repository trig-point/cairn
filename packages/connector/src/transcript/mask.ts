/** Masks the keys in a transcript's text before the text is first cut, so no cut can leave part of a key. */
import { isGatewayKey, type TranscriptItem } from "@cairn/contract/fleet";
import { hasJwt, PRIVATE_KEY_LABEL, SECRET_PATTERNS } from "@cairn/corpus-core/secret-shapes";
import { GENERATED_GATEWAY_KEY_PATTERN, readClientKey } from "../model-gateway/client-key.ts";

const MASK_WORD = "‹redacted›";

declare const maskedBrand: unique symbol;
/** Text a mask has seen whole. Every cut takes only this, so unmasked text does not compile there. */
export type MaskedText = string & { readonly [maskedBrand]: true };
export type TextMask = (text: string) => MaskedText;
/** The bytes of a masked text, or a slice of them. */
export type MaskedBytes = Buffer & { readonly [maskedBrand]: true };
/** Opens the mask for one action. */
export type OpenMask = () => TextMask;

type Row<Kind extends TranscriptItem["kind"]> = Extract<TranscriptItem, { kind: Kind }>;
/** A chat item whose every free text is masked. */
export type MaskedItem =
  | Row<"divider">
  | (Row<"you" | "agent"> & Readonly<{ text: MaskedText }>)
  | (Row<"tool"> & Readonly<{ toolName: MaskedText; inputSummary: MaskedText; text: MaskedText | null }>);

type Range = Readonly<{ start: number; end: number }>;

const BEGIN = "-----BEGIN ";
const PRIVATE_KEY_HEADER = new RegExp(`${BEGIN}(${PRIVATE_KEY_LABEL})-----`, "g");
const KEY_RUN = /[A-Za-z0-9+/=]{40,}/g;
const LAST_RUN = /(?<![A-Za-z0-9+/=])[A-Za-z0-9+/=]+(?![A-Za-z0-9+/=]|[ \t]*[\w→:|-])/g;
const METADATA = /[A-Za-z][A-Za-z-]{0,40}: /;
const MAX_STEPPED_LINES = 11;
/** The longest prefix (file name, line number and the like) that a tool writes before a line. */
const MAX_LEAD_CHARACTERS = 4_096;
/** A terminal color code, also written out as in a JSON text. */
const COLOR_CODE = new RegExp(`(?:${String.fromCodePoint(0x1b)}|\\\\(?:u001[bB]|x1[bB]|e|033))\\[[0-9;]*[A-Za-z]`, "g");
// The shared shape also takes a hyphenated package name with the same prefix for a key, and chats name packages.
const OPENAI_KEY = /\bsk-(?:(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}|[A-Za-z0-9]{20,})\b/;
const HANDLED_HERE: ReadonlySet<string> = new Set(["credential assignment", "PEM private key block", "OpenAI API key", "JWT"]);
const globalOf = (pattern: RegExp): RegExp => new RegExp(pattern.source, "g");
const KEY_SHAPES = [
  ...SECRET_PATTERNS.filter(({ kind }) => !HANDLED_HERE.has(kind)).map(({ re }) => globalOf(re)),
  globalOf(OPENAI_KEY),
  globalOf(GENERATED_GATEWAY_KEY_PATTERN),
];
const JWT_SHAPES = SECRET_PATTERNS.filter(({ kind }) => kind === "JWT").map(({ re }) => globalOf(re));

/**
 * The connector's mask: known key shapes, this machine's own secrets, and its gateway key as each
 * action finds it. A key it has seen stays masked after the file changes.
 */
export function transcriptMask(
  ownSecrets: readonly string[],
  gatewayKey?: Readonly<{ path: string | undefined; onDiagnostic: (message: string) => void }>,
): OpenMask {
  const values = new Set(ownSecrets.filter((secret) => secret !== "").flatMap((secret) => [secret, Buffer.from(secret, "utf8").toString("base64url")]));
  let reported: string | undefined;
  return () => {
    if (gatewayKey?.path !== undefined) {
      const reading = readClientKey(gatewayKey.path);
      const usable = reading.kind === "read" && isGatewayKey(reading.key);
      if (usable) values.add(reading.key);
      const problem = usable ? undefined : reading.kind === "read" ? "gateway-key-malformed" : reading.reason;
      if (problem !== undefined && problem !== reported) {
        gatewayKey.onDiagnostic(`transcript mask: no gateway key to mask by value (${problem})`);
      }
      reported = problem;
    }
    const known = [...values];
    return (text) => maskText(text, known);
  };
}

/** A tool's input as one JSON text, its values masked before escaping can break up a key. */
export function maskedJson(value: unknown, mask: TextMask): MaskedText {
  return mask(JSON.stringify(value, (_name, held: unknown) => (typeof held === "string" ? mask(held) : held)));
}

function maskText(text: string, values: readonly string[]): MaskedText {
  // A color code or a written escape, such as \n, hides the start of the key after it; the lengths stay equal.
  const plain = text.replace(COLOR_CODE, (code) => " ".repeat(code.length));
  const searched = plain.replace(/\\([nrt])/g, (_escape, letter) => (letter === "n" ? " \n" : "  "));
  const shapes = hasJwt(searched) ? [...KEY_SHAPES, ...JWT_SHAPES] : KEY_SHAPES;
  const found = [
    ...shapes.flatMap((shape) => Array.from(searched.matchAll(shape), (match) => ({ start: match.index, end: match.index + match[0].length }))),
    ...privateKeyRanges(searched),
    // A Windows path such as C:\new holds no line break, so its lines are whole only here.
    ...(searched === plain ? [] : privateKeyRanges(plain)),
    ...values.flatMap((value) => valueRanges(text, value)),
  ].sort((left, right) => left.start - right.start);
  let shown = "";
  let shownTo = 0;
  for (const { start, end } of found) {
    if (start >= shownTo) shown += text.slice(shownTo, start) + MASK_WORD;
    shownTo = Math.max(shownTo, end);
  }
  return (shown + text.slice(shownTo)) as MaskedText;
}

function valueRanges(text: string, value: string): Range[] {
  const ranges: Range[] = [];
  for (let start = text.indexOf(value); start !== -1; start = text.indexOf(value, start + value.length)) {
    ranges.push({ start, end: start + value.length });
  }
  return ranges;
}

/** Each private key up to its own END marker, never past another BEGIN; markers without key material are ignored. */
function privateKeyRanges(text: string): Range[] {
  return Array.from(text.matchAll(PRIVATE_KEY_HEADER)).flatMap((header) => {
    const start = header.index;
    const bodyAt = start + header[0].length;
    const nextBegin = text.indexOf(BEGIN, bodyAt);
    const body = text.slice(bodyAt, nextBegin === -1 ? undefined : nextBegin);
    const before = text.slice(Math.max(0, start - MAX_LEAD_CHARACTERS), start);
    const keyEnd = keyMaterialEnd(body, before.slice(before.lastIndexOf("\n") + 1));
    const footer = `-----END ${header[1] ?? ""}-----`;
    const footerAt = body.indexOf(footer);
    if (footerAt === -1) return keyEnd === undefined ? [] : [{ start, end: bodyAt + keyEnd }];
    return keyEnd === undefined && !isKeyInShortLines(body.slice(0, footerAt)) ? [] : [{ start, end: bodyAt + footerAt + footer.length }];
  });
}

/** Whether nothing but key lines stands between two markers, however short the lines are wrapped. */
function isKeyInShortLines(between: string): boolean {
  const lines = between.split("\n").map((line) => line.trim());
  return lines.every((line) => /^[A-Za-z0-9+/=]*$/.test(line)) && lines.join("").length >= 40;
}

/** A line's prefix without punctuation and with every number as 0, so it is the same on all lines of one file. */
function leadOf(text: string): string {
  return text.replace(/\d+/g, "0").replace(/[^\p{L}0]/gu, "");
}

/**
 * Where the key directly after a header ends, or undefined when none is there. A key line may have the
 * header's own prefix, as in a search result; metadata lines and a blank one are skipped.
 */
function keyMaterialEnd(body: string, beforeHeader: string): number | undefined {
  let keyEnd: number | undefined;
  // The rest of the header's own line holds a key only when it is written on one line.
  let allowed = "";
  let keyLead: string | undefined;
  let lineAt = 0;
  for (const [index, line] of linesOf(body)) {
    if (index === 1) allowed = leadOf(beforeHeader);
    const run = lastRun(line, KEY_RUN, (lead) => (keyLead === undefined ? allowed.startsWith(lead) : lead === keyLead));
    if (run !== undefined) {
      keyEnd = lineAt + run.end;
      if (index > 0) keyLead = run.lead;
      if (leadOf(line.slice(run.end)) !== "") return keyEnd;
    } else if (keyEnd !== undefined) {
      const tail = lastRun(line, LAST_RUN, (lead) => lead === (keyLead ?? ""));
      return tail === undefined ? keyEnd : lineAt + tail.end;
    } else if (!isStepped(line, allowed, index)) {
      return undefined;
    }
    lineAt += line.length + 1;
  }
  return keyEnd;
}

function* linesOf(text: string): Generator<readonly [index: number, line: string]> {
  for (let index = 0, at = 0; at <= text.length; index += 1) {
    const lineEnd = text.indexOf("\n", at);
    const line = text.slice(at, lineEnd === -1 ? undefined : lineEnd);
    yield [index, line];
    at += line.length + 1;
  }
}

function isStepped(line: string, allowed: string, index: number): boolean {
  const metadata = index === 0 ? null : METADATA.exec(line);
  return index <= MAX_STEPPED_LINES && line.length <= MAX_LEAD_CHARACTERS
    && allowed.startsWith(leadOf(metadata === null ? line : line.slice(0, metadata.index)));
}

/** The last run of key characters in a line that has an accepted lead before it; a path can look like an earlier one. */
function lastRun(line: string, runs: RegExp, accepts: (lead: string) => boolean): Readonly<{ lead: string; end: number }> | undefined {
  let last: Readonly<{ lead: string; end: number }> | undefined;
  for (const run of line.matchAll(runs)) {
    if (run.index > MAX_LEAD_CHARACTERS) break;
    const lead = leadOf(line.slice(0, run.index));
    if (accepts(lead)) last = { lead, end: run.index + run[0].length };
  }
  return last;
}
