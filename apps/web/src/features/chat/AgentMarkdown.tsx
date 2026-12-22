import { CORPUS_PATH, GLOSSARY_CONTEXT_MAX_CHARS, GLOSSARY_TERM_MAX_CHARS } from "@cairn/contract";
import { Component, createContext, memo, useContext, type ComponentProps, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type Options } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";

import { rehypeImagesAsLinks, type ImagePolicy } from "../../shared/markdownImages.ts";
import type { GlossarySource } from "../transport/index.ts";
import { CodeBlockWithCopy } from "./CodeBlockCopy.tsx";
import { codeSpanAddress, isGlossaryTerm } from "./codeSpans.ts";
import { GlossaryTerm } from "./GlossaryPopover.tsx";
import { CHAT_SANITIZE_SCHEMA, rehypeLocalLinksAsText } from "./localLinks.ts";
import { markdownBudgetExceeded } from "./markdownBudget.ts";

interface TreeNode {
  type: string;
  children?: TreeNode[];
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
}

function rawToText(node: TreeNode): void {
  if (node.type === "raw") {
    node.type = "text";
  }
  node.children?.forEach(rawToText);
}

// Raw HTML shows as the text the agent wrote; the sanitizer would drop it.
function rehypeAgentText(): (tree: TreeNode) => void {
  return rawToText;
}

function readsAsText(sibling: TreeNode): boolean {
  if (sibling.type === "text") {
    return (sibling.value ?? "").trim().length > 0;
  }
  return sibling.type === "element" && sibling.tagName !== "br";
}

function markInlineLinks(node: TreeNode): void {
  for (const child of node.children ?? []) {
    if (child.type === "element" && child.tagName === "a" && node.children?.some((sibling) => sibling !== child && readsAsText(sibling)) === true) {
      child.properties = { ...child.properties, dataTouchExempt: "inline-link" };
    }
    markInlineLinks(child);
  }
}

function linkCodeAddresses(node: TreeNode): void {
  if (node.children === undefined) return;
  node.children = node.children.map((child) => {
    // A fenced block stays as written, and a span inside a link already opens something.
    if (child.type !== "element" || child.tagName === "pre" || child.tagName === "a") return child;
    if (child.tagName !== "code") {
      linkCodeAddresses(child);
      return child;
    }
    const href = codeSpanAddress(textOf(child));
    return href === undefined ? child : { type: "element", tagName: "a", properties: { href }, children: [child] };
  });
}

// Runs after sanitize, so the only hrefs it adds are the ones codeSpanAddress allows.
function rehypeCodeAddresses(): (tree: TreeNode) => void {
  return linkCodeAddresses;
}

// A link inside running text keeps the line's height (WCAG 2.5.8's inline exception); a link alone on its line gets the 44 px touch floor.
function rehypeInlineLinks(): (tree: TreeNode) => void {
  return markInlineLinks;
}

const CONTEXT_BLOCKS = new Set(["p", "li", "td", "th", "h1", "h2", "h3", "h4", "h5", "h6"]);

function textOf(node: TreeNode): string {
  return node.type === "text" ? node.value ?? "" : (node.children ?? []).map(textOf).join("");
}

/** The block's text before `target`, so the context is centred on the marked span rather than the term's first match. */
function textBefore(node: TreeNode, target: TreeNode): string | undefined {
  if (node === target) return "";
  if (node.type === "text") return undefined;
  let before = "";
  for (const child of node.children ?? []) {
    const inner = textBefore(child, target);
    if (inner !== undefined) return before + inner;
    before += textOf(child);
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

function markGlossaryTerms(node: TreeNode, block: TreeNode | undefined): void {
  for (const child of node.children ?? []) {
    if (child.type !== "element") continue;
    // A code span in a fenced block is never a term, and one in a link already does something on click.
    if (child.tagName === "pre" || child.tagName === "a") continue;
    if (child.tagName === "code") {
      const term = clipTerm(textOf(child).trim());
      if (isGlossaryTerm(textOf(child).trim())) {
        const context = block === undefined ? term : glossaryContext(textOf(block), term, textBefore(block, child) ?? "");
        child.properties = { ...child.properties, dataGlossaryTerm: term, dataGlossaryContext: context };
      }
      continue;
    }
    markGlossaryTerms(child, CONTEXT_BLOCKS.has(child.tagName ?? "") ? child : block);
  }
}

// Runs after sanitize, so the marks are never agent-written.
function rehypeGlossaryTerms(): (tree: TreeNode) => void {
  return (tree) => markGlossaryTerms(tree, undefined);
}

const GlossaryInMessage = createContext<GlossarySource | null>(null);

type CodeProps = ComponentProps<"code"> & { "data-glossary-term"?: string; "data-glossary-context"?: string };

// The sanitize schema lets a code element keep only its language class, so nothing else is passed on.
function InlineCode({ className, children, ...marks }: CodeProps): React.JSX.Element {
  const source = useContext(GlossaryInMessage);
  const term = marks["data-glossary-term"];
  const context = marks["data-glossary-context"];
  if (source === null || term === undefined || context === undefined) return <code className={className}>{children}</code>;
  return <GlossaryTerm context={context} source={source} term={term}>{children}</GlossaryTerm>;
}

// Every image becomes a link to its address, so agent text can never make the page fetch a URL on its own.
const REFUSE_EVERY_IMAGE: ImagePolicy = { keepImage: () => false };

const REMARK_PLUGINS: Options["remarkPlugins"] = [remarkGfm];
// Local links are replaced after images become links, so a local image address is caught too. Sanitize runs last, as in the corpus reader.
const REHYPE_PLUGINS: Options["rehypePlugins"] = [
  [rehypeImagesAsLinks, REFUSE_EVERY_IMAGE],
  // Match raw code and link tags before they become plain text.
  rehypeLocalLinksAsText,
  rehypeAgentText,
  [rehypeSanitize, CHAT_SANITIZE_SCHEMA],
  rehypeCodeAddresses,
  rehypeInlineLinks,
  rehypeGlossaryTerms,
];

const COMPONENTS: Components = {
  pre: CodeBlockWithCopy,
  code: InlineCode,
  a: ({ children, href, title, ...rest }) => (
    <a data-touch-exempt={(rest as { "data-touch-exempt"?: string })["data-touch-exempt"]} href={href} rel="noopener noreferrer" target={href?.startsWith(`${CORPUS_PATH}?`) ? undefined : "_blank"} title={title}>{children}</a>
  ),
  table: ({ children }) => (
    <div className="my-2 max-w-full overflow-x-auto" data-chat-table-scroll>
      <table>{children}</table>
    </div>
  ),
};

const MARKDOWN_CLASSES = [
  "min-w-0 break-words text-step-0 text-ink",
  "[&>:first-child]:mt-0 [&>:last-child]:mb-0",
  "[&_p]:my-2 [&_ul]:my-2 [&_ol]:my-2 [&_li]:my-0.5",
  "[&_ul]:list-disc [&_ul]:pl-5 [&_ol]:list-decimal [&_ol]:pl-5",
  "[&_h1]:my-2 [&_h2]:my-2 [&_h3]:my-2 [&_h4]:my-2 [&_h1]:font-semibold [&_h2]:font-semibold [&_h3]:font-semibold [&_h4]:font-semibold",
  "[&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2 pointer-coarse:[&_a:not([data-touch-exempt])]:inline-block",
  "[&_code]:bg-bg-sunk [&_code]:px-1 [&_code]:font-mono [&_code]:text-step--1",
  "[&_pre]:m-0 [&_pre]:min-w-0 [&_pre]:flex-1 [&_pre]:overflow-x-auto [&_pre]:px-3 [&_pre]:py-2 [&_pre]:font-mono",
  "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border-strong [&_blockquote]:pl-3 [&_blockquote]:text-ink-2",
  "[&_table]:border-collapse [&_table]:text-step--1",
  "[&_th]:border [&_th]:border-border [&_th]:bg-bg-sunk [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold",
  "[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1",
  "[&_hr]:my-3 [&_hr]:border-border",
].join(" ");

function renderAgentMarkdown(text: string): ReactNode {
  return (
    <ReactMarkdown
      components={COMPONENTS}
      rehypePlugins={REHYPE_PLUGINS}
      remarkPlugins={REMARK_PLUGINS}
      urlTransform={defaultUrlTransform}
    >
      {text}
    </ReactMarkdown>
  );
}

type FallbackReason = "too-large" | "render-failed";

function PlainText({ text, reason }: { text: string; reason: FallbackReason }): React.JSX.Element {
  return (
    <p className="m-0 whitespace-pre-wrap break-words text-step-0 text-ink" data-chat-markdown-fallback={reason}>
      {text}
    </p>
  );
}

interface BoundaryProps {
  readonly text: string;
  readonly children: ReactNode;
}

/** Keeps a render failure inside one message: that message falls back to its plain text. */
class MarkdownBoundary extends Component<BoundaryProps, { failed: boolean }> {
  override state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  override render(): ReactNode {
    return this.state.failed ? <PlainText reason="render-failed" text={this.props.text} /> : this.props.children;
  }
}

// Its own component so a throw from the renderer happens below the boundary.
function MarkdownBody({ text, render }: { text: string; render: (text: string) => ReactNode }): ReactNode {
  return render(text);
}

export interface AgentMarkdownProps {
  readonly text: string;
  /** Inline code that reads like a term gets a definition hover only when this is given; Chat View passes it. */
  readonly glossary?: GlossarySource | null | undefined;
  /** Replaces the markdown renderer; tests use it to make a render fail. */
  readonly renderMarkdown?: ((text: string) => ReactNode) | undefined;
}

/** An agent's message as markdown, under the shared sanitize schema; a link the browser cannot open is plain text. */
export const AgentMarkdown = memo(function AgentMarkdown({ text, glossary = null, renderMarkdown = renderAgentMarkdown }: AgentMarkdownProps): React.JSX.Element {
  if (markdownBudgetExceeded(text)) {
    return <PlainText reason="too-large" text={text} />;
  }
  return (
    // Keyed on the text so a later revision of a failed message gets a fresh render.
    <MarkdownBoundary key={text} text={text}>
      <div className={MARKDOWN_CLASSES} data-chat-markdown>
        <GlossaryInMessage.Provider value={glossary}>
          <MarkdownBody render={renderMarkdown} text={text} />
        </GlossaryInMessage.Provider>
      </div>
    </MarkdownBoundary>
  );
});
