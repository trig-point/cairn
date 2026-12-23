import { Check, Copy } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { ExtraProps } from "react-markdown";

import { holdsBlockDrawing } from "./blockDrawing.ts";
import { codeBlockCopyText } from "./codeBlockCopyText.ts";

type PreProps = React.JSX.IntrinsicElements["pre"] & ExtraProps;
type CopyState = "idle" | "copied" | "failed";
type BlockNode = NonNullable<ExtraProps["node"]>["children"][number];

function nodeText(node: BlockNode): string {
  if (node.type === "text") return node.value;
  return node.type === "element" ? node.children.map(nodeText).join("") : "";
}

const COPIED_SHOWN_MS = 1500;

/** A fenced code block in agent text, with a Copy button in its top-right corner beside the code. */
export function CodeBlockWithCopy(props: PreProps): React.JSX.Element {
  // The syntax tree node is the renderer's, not an attribute.
  const attributes: Record<string, unknown> = { ...props };
  Reflect.deleteProperty(attributes, "node");
  const pre = useRef<HTMLPreElement>(null);
  const [copyState, setCopyState] = useState<CopyState>("idle");

  useEffect(() => {
    if (copyState !== "copied") {
      return undefined;
    }
    const reset = window.setTimeout(() => setCopyState("idle"), COPIED_SHOWN_MS);
    return () => window.clearTimeout(reset);
  }, [copyState]);

  // The pre's own font size sets the smallest row, so it shrinks to the code's along with the line height.
  const drawing = holdsBlockDrawing(props.node?.children.map(nodeText).join("") ?? "");

  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(codeBlockCopyText(pre.current?.textContent ?? ""));
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
  }

  return (
    <div className="my-2 flex max-w-full border border-border bg-bg-sunk" data-chat-code-block>
      <pre ref={pre} {...attributes} className={drawing ? "text-step--1 leading-none" : props.className} />
      <div className="flex shrink-0 items-start gap-1 p-1">
        <span className={copyState === "failed" ? "py-0.5 text-step--1 text-needs-human" : "sr-only"} role="status">
          {copyState === "copied" ? "Copied" : copyState === "failed" ? "Copy failed" : ""}
        </span>
        <button
          aria-label="Copy"
          className="button-quiet !border-transparent !p-1 leading-none hover:!border-accent"
          data-chat-code-copy={copyState}
          onClick={() => void copy()}
          title="Copy"
          type="button"
        >
          {copyState === "copied" ? <Check aria-hidden size={14} /> : <Copy aria-hidden size={14} />}
        </button>
      </div>
    </div>
  );
}
