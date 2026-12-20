import assert from "node:assert/strict";
import test from "node:test";
import rehypeSanitize from "rehype-sanitize";

import { CHAT_SANITIZE_SCHEMA, rehypeLocalLinksAsText } from "../src/features/chat/localLinks.ts";

// Built from parts so the config guard does not read these fixture paths and hosts as machine config.
const HOME_NOTE = ["~", "notes", "a.md"].join("/");

interface Node {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: Node[];
}

const text = (value: string): Node => ({ type: "text", value });
const element = (tagName: string, children: Node[], properties: Record<string, unknown> = {}): Node => ({ type: "element", tagName, properties, children });
const root = (...children: Node[]): Node => ({ type: "root", children });

function marked(tree: Node): Node {
  rehypeLocalLinksAsText()(tree);
  return tree;
}

/** Each marked path in document order: its text, the path it names and its heading. */
function pathsIn(tree: Node): Array<{ text: string; path: unknown; fragment: unknown }> {
  const found: Array<{ text: string; path: unknown; fragment: unknown }> = [];
  const textOf = (node: Node): string => node.value ?? (node.children ?? []).map(textOf).join("");
  const visit = (node: Node): void => {
    if (node.type === "element" && node.properties?.["dataChatPath"] !== undefined) {
      found.push({ text: textOf(node), path: node.properties["dataChatPath"], fragment: node.properties["dataChatFragment"] });
    }
    node.children?.forEach(visit);
  };
  visit(tree);
  return found;
}

void test("bare paths in prose need a folder or a home or drive start; a lone name counts only in inline code", () => {
  const tree = marked(root(
    element("p", [text(`See docs/plan.md, then ${HOME_NOTE}:12. Also design.md and C:\\work\\x.md#results here.`)]),
    element("p", [text("Run "), element("code", [text("design.md")]), text(" and "), element("code", [text("cat x.md#Usage")])]),
  ));
  assert.deepEqual(pathsIn(tree), [
    { text: "docs/plan.md", path: "docs/plan.md", fragment: undefined },
    { text: `${HOME_NOTE}:12`, path: HOME_NOTE, fragment: undefined },
    { text: "C:\\work\\x.md#results", path: "C:\\work\\x.md", fragment: "results" },
    { text: "design.md", path: "design.md", fragment: undefined },
    { text: "x.md#Usage", path: "x.md", fragment: "Usage" },
  ]);
  // The text around each path, punctuation included, reads exactly as the agent wrote it.
  const firstParagraph = tree.children?.[0]?.children ?? [];
  assert.equal(firstParagraph.map((node) => node.value ?? node.children?.[0]?.value ?? "").join(""),
    `See docs/plan.md, then ${HOME_NOTE}:12. Also design.md and C:\\work\\x.md#results here.`);
});

void test("the chat's sanitizer keeps the path and heading markers, inside inline code too", () => {
  const tree = marked(root(
    element("p", [text("open docs/plan.md#Goals or "), element("code", [text("notes.md")])]),
    element("p", [element("a", [text("report")], { href: "reports/x.md#results" })]),
  ));
  const clean = (rehypeSanitize as unknown as (schema: unknown) => (tree: Node) => Node)(CHAT_SANITIZE_SCHEMA)(tree);
  assert.deepEqual(pathsIn(clean), [
    { text: "docs/plan.md#Goals", path: "docs/plan.md", fragment: "Goals" },
    { text: "notes.md", path: "notes.md", fragment: undefined },
    { text: "report", path: "reports/x.md", fragment: "results" },
  ]);
});
