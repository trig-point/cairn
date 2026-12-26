/** Masks the keys in a transcript's text before the text is first cut, so no cut can leave part of a key. */
import { isGatewayKey, type TranscriptItem } from "@cairn/contract/fleet";
import { hasJwt, PRIVATE_KEY_LABEL, SECRET_PATTERNS } from "@cairn/corpus-core/secret-shapes";
import { GENERATED_GATEWAY_KEY_PATTERN, readClientKey } from "../model-gateway/client-key.ts";

const MASK_WORD = "‹redacted›";

declare const maskedBrand: unique symbol;
/** Text a mask has seen whole. Every cut takes only this, so unmasked text does not compile there. */
export type MaskedText = string & { readonly [maskedBrand]: true };
export type TextMask = (text: string) => MaskedText;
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
const LINE_LEAD = "[ \\t]*(?:\\d+[\\t→:|-])?[ \\t]*[-+]?";
const LINE_END = "[ \\t\\r\\\\]*\\n";
/** A header, its metadata lines and one blank line, then the key's lines: full ones and a shorter last one. */
const KEY_WITHOUT_END = new RegExp(
  `^${PRIVATE_KEY_HEADER.source}${LINE_END}(?:${LINE_LEAD}[A-Za-z][A-Za-z-]*: [^\\n]*\\n){0,10}(?:${LINE_LEAD}${LINE_END})?`
    + `${LINE_LEAD}[A-Za-z0-9+/=]{40,}(?:${LINE_END}${LINE_LEAD}[A-Za-z0-9+/=]{40,})*`
    + `(?:${LINE_END}${LINE_LEAD}[A-Za-z0-9+/=]+(?![ \\t]*[\\w→:|-]))?`,
);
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
  const values = new Set(ownSecrets.flatMap((secret) => [secret, Buffer.from(secret, "utf8").toString("base64url")]));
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
  // An escape written out, such as \n, hides the start of the token after it; the lengths stay equal.
  const searched = text.includes("\\") ? text.replace(/\\([nrt])/g, (_escape, letter) => (letter === "n" ? " \n" : "  ")) : text;
  const shapes = hasJwt(searched) ? [...KEY_SHAPES, ...JWT_SHAPES] : KEY_SHAPES;
  const found = [
    ...shapes.flatMap((shape) => Array.from(searched.matchAll(shape), (match) => ({ start: match.index, end: match.index + match[0].length }))),
    ...privateKeyRanges(searched),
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

/** Each private key block up to its own END line, never past another BEGIN; a header quoted alone is no key. */
function privateKeyRanges(text: string): Range[] {
  return Array.from(text.matchAll(PRIVATE_KEY_HEADER)).flatMap((header) => {
    const start = header.index;
    const nextBegin = text.indexOf(BEGIN, start + header[0].length);
    const block = text.slice(start, nextBegin === -1 ? undefined : nextBegin);
    const footer = `-----END ${header[1] ?? ""}-----`;
    const footerAt = block.indexOf(footer);
    const length = footerAt === -1 ? KEY_WITHOUT_END.exec(block)?.[0].length : footerAt + footer.length;
    return length === undefined ? [] : [{ start, end: start + length }];
  });
}
