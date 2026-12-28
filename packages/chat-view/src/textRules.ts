import { GLOSSARY_CONTEXT_MAX_CHARS, GLOSSARY_TERM_MAX_CHARS } from "@cairn/contract";

import { cairnCommandTerm, codeSpanAddress, isGlossaryTerm, withoutCairnArguments } from "./codeSpans.ts";

export interface TreeNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  data?: Record<string, unknown>;
  children?: TreeNode[];
}

/** The part of a run of text between `start` and `end`, and the element that replaces it. */
export interface TextPart {
  readonly start: number;
  readonly end: number;
  readonly node: TreeNode;
}

/** The text beside a run that is not part of it, such as an inline element it follows. */
export interface Surroundings {
  readonly before: string;
  readonly after: string;
}

const ALONE: Surroundings = { before: "", after: "" };

/**
 * One kind of thing agent text becomes. A `span` rule takes a whole inline code span; a `parts` rule takes
 * pieces of a run of text, returned in order without overlaps. Page facts reach a rule by building it from them.
 */
export type TextRule =
  | { readonly kind: "span"; readonly wrap: (code: TreeNode, block: TreeNode | undefined) => TreeNode | undefined }
  | { readonly kind: "parts"; readonly in: "text" | "code" | "both"; readonly find: (run: string, inCode: boolean, around: Surroundings) => readonly TextPart[] };

const CONTEXT_BLOCKS = new Set(["p", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"]);
const RAW_LINK_OR_CODE_TAG = /^<(\/?)(a|code|pre)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>$/iu;

// Raw HTML is still unconverted here, and the reader sees it as text.
function textOf(node: TreeNode): string {
  return node.type === "text" || node.type === "raw" ? node.value ?? "" : (node.children ?? []).map(textOf).join("");
}

/** What of a node's text may leave the page: a Cairn command in it keeps its command words only. */
function contextText(node: TreeNode): string {
  if (node.type === "text" || node.type === "raw") return withoutCairnArguments(node.value ?? "");
  const command = node.tagName === "code" ? cairnCommandTerm(textOf(node).trim()) : undefined;
  return command ?? (node.children ?? []).map(contextText).join("");
}

/** The block's text before `target`, so the context is centred on the marked span rather than the term's first match. */
function textBefore(node: TreeNode, target: TreeNode): string | undefined {
  if (node === target) return "";
  if (node.type === "text") return undefined;
  let before = "";
  for (const child of node.children ?? []) {
    const inner = textBefore(child, target);
    if (inner !== undefined) return before + inner;
    before += contextText(child);
  }
  return undefined;
}

/** The term cut to the contract's limit, never between the two halves of a surrogate pair. */
function clipTerm(text: string): string {
  const clipped = text.slice(0, GLOSSARY_TERM_MAX_CHARS);
  const last = clipped.charCodeAt(clipped.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? clipped.slice(0, -1) : clipped;
}

/** The block's text with whitespace collapsed, cut to the contract's limit around the term at `before`. */
function glossaryContext(blockText: string, term: string, before: string): string {
  const text = blockText.replace(/\s+/gu, " ").trim();
  if (text.length <= GLOSSARY_CONTEXT_MAX_CHARS) return text;
  const at = before.replace(/\s+/gu, " ").trimStart().length;
  const start = Math.min(Math.max(0, at - Math.floor((GLOSSARY_CONTEXT_MAX_CHARS - term.length) / 2)), text.length - GLOSSARY_CONTEXT_MAX_CHARS);
  return text.slice(start, start + GLOSSARY_CONTEXT_MAX_CHARS);
}

/** A code span holding exactly one web address opens it. */
export const WEB_ADDRESS: TextRule = {
  kind: "span",
  wrap: (code) => {
    const href = codeSpanAddress(textOf(code));
    return href === undefined ? undefined : { type: "element", tagName: "a", properties: { href }, children: [code] };
  },
};

// The mark is node data, which neither Markdown nor HTML can write and the sanitizer copies.
export const DEFINITION: TextRule = {
  kind: "span",
  wrap: (code, block) => {
    const text = textOf(code).trim();
    const command = cairnCommandTerm(text);
    if (command === undefined && !isGlossaryTerm(text)) return undefined;
    const term = command ?? clipTerm(text);
    // A command is its own context: the rest of its line stays on the page.
    const context = command !== undefined || block === undefined ? term : glossaryContext(contextText(block), term, textBefore(block, code) ?? "");
    return { ...code, data: { ...code.data, glossary: { term, context } } };
  },
};

/** `run` split by the first rule that matches it, with later rules applied to what is left; null when none does. */
function splitRun(run: string, inCode: boolean, rules: readonly TextRule[], around: Surroundings): TreeNode[] | null {
  for (const [index, rule] of rules.entries()) {
    if (rule.kind !== "parts" || rule.in === (inCode ? "text" : "code")) continue;
    const parts = rule.find(run, inCode, around);
    if (parts.length === 0) continue;
    const later = rules.slice(index + 1);
    const rest = (from: number, to: number): TreeNode[] => {
      if (from >= to) return [];
      const value = run.slice(from, to);
      const beside = { before: around.before + run.slice(0, from), after: run.slice(to) + around.after };
      return splitRun(value, inCode, later, beside) ?? [{ type: "text", value }];
    };
    const pieces: TreeNode[] = [];
    let from = 0;
    for (const part of parts) {
      pieces.push(...rest(from, part.start), part.node);
      from = part.end;
    }
    return [...pieces, ...rest(from, run.length)];
  }
  return null;
}

/** A Cairn command keeps its hover beside the links behind it: the text ahead of the first link carries it. */
function commandWithLinks(code: TreeNode, rules: readonly TextRule[], around: Surroundings): TreeNode | undefined {
  const marked = rules.includes(DEFINITION) ? DEFINITION.wrap(code, undefined) : undefined;
  if (marked === undefined || cairnCommandTerm(textOf(code).trim()) === undefined) return undefined;
  const [first, ...linked] = splitRun(textOf(code), true, rules, around) ?? [];
  if (first?.type !== "text" || linked.length === 0) return marked;
  const lead = (first.value ?? "").trimEnd();
  return { ...code, children: [
    { type: "element", tagName: "span", properties: {}, data: marked.data ?? {}, children: [{ type: "text", value: lead }] },
    { type: "text", value: (first.value ?? "").slice(lead.length) }, ...linked,
  ] };
}

function applyToCodeSpan(code: TreeNode, block: TreeNode | undefined, asWritten: boolean, rules: readonly TextRule[], around: Surroundings): TreeNode {
  const command = asWritten ? undefined : commandWithLinks(code, rules, around);
  if (command !== undefined) return command;
  for (const rule of rules) {
    if (rule.kind === "span") {
      const wrapped = rule.wrap(code, block);
      if (wrapped !== undefined) return wrapped;
    } else if (!asWritten && (code.children ?? []).some((child) => child.type === "text" && splitRun(child.value ?? "", true, [rule], around) !== null)) {
      // Later parts rules get what this one leaves; splitRun passes over span rules, so none of those applies.
      const later = rules.slice(rules.indexOf(rule));
      return { ...code, children: (code.children ?? []).flatMap((child) => (child.type === "text" ? splitRun(child.value ?? "", true, later, around) : null) ?? [child]) };
    }
  }
  return code;
}

/** The index of each raw link or code tag the agent wrote, mapped to the index of the tag that closes it. */
function closedRawTags(children: TreeNode[]): Map<number, number> {
  const open: { name: string; index: number }[] = [];
  const pairs = new Map<number, number>();
  for (const [index, child] of children.entries()) {
    if (child.type !== "raw" || child.value === undefined) continue;
    const match = RAW_LINK_OR_CODE_TAG.exec(child.value);
    if (match?.[2] === undefined) continue;
    const name = match[2].toLowerCase();
    if (match[1] !== "/") {
      if (!child.value.endsWith("/>")) open.push({ name, index });
      continue;
    }
    const opening = open.at(-1);
    if (opening?.name !== name) continue;
    open.pop();
    pairs.set(opening.index, index);
  }
  return pairs;
}

/** The text of the siblings on one side up to the first whitespace; past the last sibling, `outer` too. */
function textBeside(siblings: readonly TreeNode[], index: number, step: -1 | 1, outer: string): string {
  let beside = "";
  for (let at = index + step; at >= 0 && at < siblings.length; at += step) {
    const piece = textOf(siblings[at] as TreeNode);
    beside = step < 0 ? piece + beside : beside + piece;
    if (/\s/u.test(piece)) return beside;
  }
  return step < 0 ? outer + beside : beside + outer;
}

/**
 * Applies the rules to agent text in place; the first rule that matches wins. A link and a fenced block are left
 * alone. Between raw tags and in a demoted link's label the text is not split, though a whole code span still counts.
 */
export function applyTextRules(node: TreeNode, rules: readonly TextRule[], asWritten = false, block?: TreeNode, outer: Surroundings = ALONE): void {
  if (node.children === undefined) return;
  const siblings = node.children;
  const pairs = closedRawTags(siblings);
  let rawUntil = -1;
  node.children = siblings.flatMap((child, index) => {
    const around = { before: textBeside(siblings, index, -1, outer.before), after: textBeside(siblings, index, 1, outer.after) };
    const betweenTags = index <= rawUntil;
    if (!betweenTags) rawUntil = pairs.get(index) ?? -1;
    const held = asWritten || betweenTags;
    if (child.type === "text") return (held ? null : splitRun(child.value ?? "", false, rules, around)) ?? [child];
    if (child.type !== "element" || child.tagName === "pre" || child.tagName === "a") return [child];
    if (child.tagName === "code") return [applyToCodeSpan(child, block, held, rules, around)];
    const isBlock = CONTEXT_BLOCKS.has(child.tagName ?? "");
    applyTextRules(child, rules, held || child.properties?.["dataChatLocalLink"] !== undefined, isBlock ? child : block, isBlock ? ALONE : around);
    return [child];
  });
}
