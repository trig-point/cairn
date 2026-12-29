import { CORPUS_PATH } from "@cairn/contract";
import { Component, createContext, memo, useContext, useMemo, type ComponentProps, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components, type ExtraProps, type Options } from "react-markdown";
import rehypeSanitize from "rehype-sanitize";
import remarkGfm from "remark-gfm";

import { AgentNamesContext } from "./agentHover.tsx";
import { rehypeImagesAsLinks, type ImagePolicy } from "./markdownImages.ts";
import { CodeBlockWithCopy } from "./CodeBlockCopy.tsx";
import type { GlossarySource } from "./glossarySource.ts";
import { GlossaryTerm } from "./GlossaryPopover.tsx";
import { CHAT_SANITIZE_SCHEMA, rehypeLocalLinksAsText } from "./localLinks.ts";
import { markdownBudgetExceeded } from "./markdownBudget.ts";
import type { Reference, ReferenceFacts } from "./references.ts";
import type { TicketFactsSource } from "./ticketFactsSource.ts";
import { AgentLink, ReferenceLink } from "./TicketLink.tsx";
import { remarkWindowsPaths } from "./windowsPaths.ts";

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

// Inline elements; text next to one of these also counts as next to a link inside it.
const INLINE_WRAPPERS = new Set(["code", "del", "em", "span", "strong", "sub", "sup"]);

function markInlineLinks(node: TreeNode, besideText = false): void {
  for (const child of node.children ?? []) {
    const beside = besideText || node.children?.some((sibling) => sibling !== child && readsAsText(sibling)) === true;
    if (child.type === "element" && child.tagName === "a" && beside) {
      child.properties = { ...child.properties, dataTouchExempt: "inline-link" };
    }
    markInlineLinks(child, beside && INLINE_WRAPPERS.has(child.tagName ?? ""));
  }
}

// A link inside running text keeps the line's height (WCAG 2.5.8's inline exception); a link alone on its line gets the 44 px touch floor.
function rehypeInlineLinks(): (tree: TreeNode) => void {
  return markInlineLinks;
}

const GlossaryInMessage = createContext<GlossarySource | null>(null);

// Only the class reaches the DOM; the definition mark is read from node data, which the agent cannot write.
function InlineCode({ className, children, node }: ComponentProps<"code"> & ExtraProps): React.JSX.Element {
  const source = useContext(GlossaryInMessage);
  const mark = (node?.data as { glossary?: { term: string; context: string } } | undefined)?.glossary;
  if (source === null || mark === undefined) return <code className={className}>{children}</code>;
  return <GlossaryTerm context={mark.context} source={source} term={mark.term}>{children}</GlossaryTerm>;
}

// The leading words of a Cairn command whose line also holds links.
function MarkedSpan({ children, node, ...rest }: ComponentProps<"span"> & ExtraProps): React.JSX.Element {
  const source = useContext(GlossaryInMessage);
  const mark = (node?.data as { glossary?: { term: string; context: string } } | undefined)?.glossary;
  if (source === null || mark === undefined) return <span {...rest}>{children}</span>;
  return <GlossaryTerm context={mark.context} element="span" source={source} term={mark.term}>{children}</GlossaryTerm>;
}

const TicketFactsInMessage = createContext<TicketFactsSource | null>(null);

// A link gets a hover only for the mark a text rule left, never for what its address looks like.
function Anchor({ children, href, title, node, ...rest }: ComponentProps<"a"> & ExtraProps): React.ReactNode {
  const source = useContext(TicketFactsInMessage);
  const reference = (node?.data as { reference?: Reference } | undefined)?.reference;
  const attributes = {
    "data-touch-exempt": (rest as { "data-touch-exempt"?: string })["data-touch-exempt"],
    href,
    rel: "noopener noreferrer",
    target: href?.startsWith(`${CORPUS_PATH}?`) ? undefined : "_blank",
    title,
  };
  if (reference?.kind === "agent") {
    // The rule's address is a placeholder, so without a hover source the name stays text.
    return source === null ? children : <AgentLink attributes={attributes} key={reference.name} name={reference.name} source={source}>{children}</AgentLink>;
  }
  if (source === null || reference === undefined || href === undefined) return <a {...attributes}>{children}</a>;
  // Keyed on the address, so a link that changes place never takes over another link's facts.
  return <ReferenceLink attributes={attributes} href={href} key={href} reference={reference} source={source}>{children}</ReferenceLink>;
}

// Every image becomes a link to its address, so agent text can never make the page fetch a URL on its own.
const REFUSE_EVERY_IMAGE: ImagePolicy = { keepImage: () => false };

const REMARK_PLUGINS: Options["remarkPlugins"] = [remarkGfm, remarkWindowsPaths];
// Local links are replaced after images become links, so a local image address is caught too. Sanitize runs last, as in the corpus reader.
function rehypePluginsFor(facts: ReferenceFacts): Options["rehypePlugins"] {
  return [
    [rehypeImagesAsLinks, REFUSE_EVERY_IMAGE],
    // The text rules run here so they can match raw code and link tags before those become plain text.
    [rehypeLocalLinksAsText, facts],
    rehypeAgentText,
    [rehypeSanitize, CHAT_SANITIZE_SCHEMA],
    rehypeInlineLinks,
  ];
}

const COMPONENTS: Components = {
  pre: CodeBlockWithCopy,
  code: InlineCode,
  span: MarkedSpan,
  a: Anchor,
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
  "[&_a]:text-accent [&_a]:underline [&_a]:underline-offset-2 pointer-coarse:[&_a:not([data-touch-exempt])]:inline-block pointer-coarse:[&_a:not([data-touch-exempt])]:[align-content:center]",
  "[&_code]:bg-bg-sunk [&_code]:px-1 [&_code]:font-mono [&_code]:text-step--1",
  "[&_pre]:m-0 [&_pre]:min-w-0 [&_pre]:flex-1 [&_pre]:overflow-x-auto [&_pre]:px-3 [&_pre]:py-2 [&_pre]:font-mono",
  "[&_pre_code]:bg-transparent [&_pre_code]:p-0",
  "[&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-border-strong [&_blockquote]:pl-3 [&_blockquote]:text-ink-2",
  "[&_table]:border-collapse [&_table]:text-step--1",
  "[&_th]:border [&_th]:border-border [&_th]:bg-bg-sunk [&_th]:px-2 [&_th]:py-1 [&_th]:text-left [&_th]:font-semibold",
  "[&_td]:border [&_td]:border-border [&_td]:px-2 [&_td]:py-1",
  "[&_hr]:my-3 [&_hr]:border-border",
].join(" ");

function renderAgentMarkdown(text: string, rehypePlugins: Options["rehypePlugins"]): ReactNode {
  return (
    <ReactMarkdown
      components={COMPONENTS}
      rehypePlugins={rehypePlugins}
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

export interface AgentMarkdownProps extends ReferenceFacts {
  readonly text: string;
  /** Inline code that reads like a term gets a definition hover only when this is given; Chat View passes it. */
  readonly glossary?: GlossarySource | null | undefined;
  /** A ticket, pull request or commit link gets a hover with its live facts only when this is given; Chat View passes it. */
  readonly ticketFacts?: TicketFactsSource | null | undefined;
  /** Replaces the markdown renderer; tests use it to make a render fail. */
  readonly renderMarkdown?: ((text: string) => ReactNode) | undefined;
}

/** An agent's message as markdown, under the shared sanitize schema; a link the browser cannot open is plain text. */
export const AgentMarkdown = memo(function AgentMarkdown({ text, glossary = null, ticketFacts = null, githubRepo, teamKeys, renderMarkdown }: AgentMarkdownProps): React.JSX.Element {
  const agentNames = useContext(AgentNamesContext);
  const plugins = useMemo(() => rehypePluginsFor({ githubRepo, teamKeys, agentNames }), [githubRepo, teamKeys, agentNames]);
  if (markdownBudgetExceeded(text)) {
    return <PlainText reason="too-large" text={text} />;
  }
  return (
    // Keyed on the text so a later revision of a failed message gets a fresh render.
    <MarkdownBoundary key={text} text={text}>
      <div className={MARKDOWN_CLASSES} data-chat-markdown>
        <GlossaryInMessage.Provider value={glossary}>
          <TicketFactsInMessage.Provider value={ticketFacts}>
            <MarkdownBody render={renderMarkdown ?? ((value) => renderAgentMarkdown(value, plugins))} text={text} />
          </TicketFactsInMessage.Provider>
        </GlossaryInMessage.Provider>
      </div>
    </MarkdownBoundary>
  );
});
