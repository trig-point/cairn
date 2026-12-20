import { corpusDocumentHref } from "@cairn/contract";
import { SANITIZE_SCHEMA } from "../../shared/markdownSanitize.ts";

interface TreeNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: TreeNode[];
}

// A one-letter scheme such as `C:` parses as a scheme too, so a Windows drive path is never in this set.
const OPENABLE_PROTOCOLS: ReadonlySet<string> = new Set(["http:", "https:", "mailto:"]);

/** True when a link target in agent text opens in the browser: an http, https or mailto address, or an in-page anchor. */
export function opensInBrowser(target: string): boolean {
  if (target.startsWith("#")) {
    return true;
  }
  return URL.canParse(target) && OPENABLE_PROTOCOLS.has(new URL(target).protocol);
}

function fileUrlPath(target: string): string {
  const address = new URL(target);
  const host = address.hostname === "" || address.hostname === "localhost" ? "" : `//${address.hostname}`;
  // A drive letter after the root slash, as in file:///C:/Users, is a Windows path.
  const path = /^\/[A-Za-z]:/.test(address.pathname) ? address.pathname.slice(1) : address.pathname;
  return `${host}${path}`;
}

/** The path a local link target names, as the agent would type it: a file URL loses its scheme, every escape is decoded. */
function localLinkPath(target: string): string {
  const path = target.toLowerCase().startsWith("file:") && URL.canParse(target) ? fileUrlPath(target) : target;
  try {
    // The tooltip is display only, so reserved escapes such as %23 decode too.
    return decodeURIComponent(path);
  } catch {
    return path;
  }
}

/** A local link target or bare path, split into the path a machine would open and the heading it names. */
interface ChatPathTarget {
  readonly path: string;
  readonly fragment?: string;
}

function decodedSegments(path: string): string {
  return path.split("/").map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }).join("/");
}

function withFragment(path: string, fragment: string): ChatPathTarget | null {
  if (path === "") {
    return null;
  }
  const heading = decodedSegments(fragment);
  return heading === "" ? { path } : { path, fragment: heading };
}

/**
 * The path and heading a local link target names, with escapes decoded after the fragment is cut,
 * so an encoded `#` stays in the path. Null for a file URL on another host, which no machine here opens.
 */
function parseLocalTarget(target: string): ChatPathTarget | null {
  if (target.toLowerCase().startsWith("file:")) {
    if (!URL.canParse(target)) {
      return null;
    }
    const address = new URL(target);
    if (address.hostname !== "" && address.hostname !== "localhost") {
      return null;
    }
    const path = /^\/[A-Za-z]:/.test(address.pathname) ? address.pathname.slice(1) : address.pathname;
    return withFragment(decodedSegments(path), address.hash.slice(1));
  }
  const hashAt = target.indexOf("#");
  return hashAt === -1
    ? withFragment(decodedSegments(target), "")
    : withFragment(decodedSegments(target.slice(0, hashAt)), target.slice(hashAt + 1));
}

function pathProperties(target: ChatPathTarget | null): Record<string, string> {
  if (target === null) {
    return {};
  }
  return target.fragment === undefined
    ? { dataChatPath: target.path }
    : { dataChatPath: target.path, dataChatFragment: target.fragment };
}

function plainLabel(link: TreeNode): TreeNode {
  const target = link.properties?.["href"];
  const path = typeof target === "string" ? localLinkPath(target) : "";
  return {
    type: "element",
    tagName: "span",
    properties: {
      dataChatLocalLink: "",
      ...(path === "" ? {} : { title: path }),
      ...(typeof target === "string" ? pathProperties(parseLocalTarget(target)) : {}),
    },
    children: link.children ?? [],
  };
}

const LEADING_PUNCTUATION = /^[("'<[{`]+/;
const TRAILING_PUNCTUATION = /[)"'>\]},;:!?.`]+$/;
// The path, then a heading or a `:line` (and `:column`) suffix; the line is dropped.
const MARKDOWN_PATH = /^(.+?\.md)(?:#([^#]*)|:\d+(?::\d+)?)?$/i;
const DRIVE_START = /^[A-Za-z]:/;
const CORPUS_MARKDOWN_PATH = /^(?:_global|_topics)\/(?:[A-Za-z0-9_][A-Za-z0-9._-]*\/)*[A-Za-z0-9][A-Za-z0-9._-]*\.[mM][dD]$/u;
const RAW_LINK_OR_CODE_TAG = /^<(\/?)(a|code|pre)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>$/iu;

function bareCorpusPath(path: string): string | undefined {
  const relativePath = path.replace(/^\.\/+/, "");
  return CORPUS_MARKDOWN_PATH.test(relativePath) ? relativePath : undefined;
}

/** A bare path in agent text: a `.md` file named with a folder, or alone when inline code holds it. */
function bareTarget(core: string, inCode: boolean): ChatPathTarget | null {
  if (core.includes("://")) {
    return null;
  }
  const match = MARKDOWN_PATH.exec(core);
  const path = match?.[1];
  if (path === undefined) {
    return null;
  }
  const named = inCode || path.includes("/") || path.includes("\\") || path.startsWith("~") || DRIVE_START.test(path);
  if (!named) {
    return null;
  }
  const fragment = match?.[2];
  return fragment === undefined || fragment === "" ? { path } : { path, fragment };
}

function textNode(value: string): TreeNode {
  return { type: "text", value };
}

function wrappedBarePaths(value: string, inCode: boolean): TreeNode[] | null {
  const pieces: TreeNode[] = [];
  let plainFrom = 0;
  for (const token of value.matchAll(/\S+/g)) {
    const leading = LEADING_PUNCTUATION.exec(token[0])?.[0].length ?? 0;
    const trailing = TRAILING_PUNCTUATION.exec(token[0].slice(leading))?.[0].length ?? 0;
    const core = token[0].slice(leading, token[0].length - trailing);
    const target = core === "" ? null : bareTarget(core, inCode);
    if (target === null) {
      continue;
    }
    const coreStart = token.index + leading;
    if (coreStart > plainFrom) {
      pieces.push(textNode(value.slice(plainFrom, coreStart)));
    }
    const children = [textNode(core)];
    const corpusPath = inCode ? undefined : bareCorpusPath(target.path);
    pieces.push(corpusPath !== undefined
      ? { type: "element", tagName: "a", properties: { href: corpusDocumentHref(corpusPath) }, children }
      : { type: "element", tagName: "span", properties: pathProperties(target), children });
    plainFrom = coreStart + core.length;
  }
  if (pieces.length === 0) {
    return null;
  }
  if (plainFrom < value.length) {
    pieces.push(textNode(value.slice(plainFrom)));
  }
  return pieces;
}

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

function wrapBarePaths(node: TreeNode, inCode: boolean): void {
  if (node.children === undefined) return;
  const pairs = closedRawTags(node.children);
  let rawUntil = -1;
  node.children = node.children.flatMap((child, index) => {
    if (index <= rawUntil) return [child];
    rawUntil = pairs.get(index) ?? -1;
    if (child.type === "text" && typeof child.value === "string") {
      return wrappedBarePaths(child.value, inCode) ?? [child];
    }
    if (child.type === "element") {
      // A link's label and a code block keep their text as written.
      if (child.tagName === "a" || child.tagName === "pre" || child.properties?.["dataChatLocalLink"] !== undefined) {
        return [child];
      }
      wrapBarePaths(child, inCode || child.tagName === "code");
    }
    return [child];
  });
}

function replaceLocalLinks(node: TreeNode): void {
  if (node.children === undefined) {
    return;
  }
  node.children = node.children.map((child) => {
    if (child.type === "element" && child.tagName === "a") {
      const target = child.properties?.["href"];
      if (!(typeof target === "string" && opensInBrowser(target))) {
        // A label can hold nested autolinks, which need the same treatment.
        const label = plainLabel(child);
        replaceLocalLinks(label);
        return label;
      }
    }
    replaceLocalLinks(child);
    return child;
  });
}

/**
 * A rehype plugin: a link the browser cannot open, such as a path on the agent's machine, becomes
 * its label as plain text with the path as its tooltip, so it never leads to the plane's own origin.
 * Each local path, linked or bare, is marked with the path and heading it names.
 */
export function rehypeLocalLinksAsText(): (tree: TreeNode) => void {
  return (tree) => {
    replaceLocalLinks(tree);
    wrapBarePaths(tree, false);
  };
}

/** The shared schema plus the marker on a local link's label; the corpus reader keeps the shared one. */
export const CHAT_SANITIZE_SCHEMA = {
  ...SANITIZE_SCHEMA,
  attributes: {
    ...SANITIZE_SCHEMA.attributes,
    span: [...SANITIZE_SCHEMA.attributes.span, "dataChatLocalLink", "dataChatPath", "dataChatFragment"],
  },
};
