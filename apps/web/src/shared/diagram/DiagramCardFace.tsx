import type { ReactNode } from "react";

import "./diagram.css";
import type { DiagramNode } from "./model.ts";

/** A card as drawn, without the diagram library, so a page can also draw it to measure its height. */
export function DiagramCardFace({ node, onAction, before, after, width }: {
  readonly node: DiagramNode;
  readonly onAction?: ((id: string) => void) | undefined;
  readonly before?: ReactNode;
  readonly after?: ReactNode;
  /** Set only on a card drawn to be measured: it takes this width and the height of its content. */
  readonly width?: number;
}): React.JSX.Element {
  const title = <div className="diagram-card-title" title={node.title}>{node.label}</div>;
  return (
    <div className="diagram-card" title={node.hover} data-kind={node.kind ?? "card"} data-muted={node.muted === true ? "" : undefined} style={width === undefined ? undefined : { width, height: "auto" }}>
      {before}
      {node.action === undefined || onAction === undefined ? title : (
        <div className="diagram-card-head">
          {title}
          {/* The click must not reach the node, which would open it too. */}
          <button
            type="button" className="diagram-card-action nodrag nopan" data-card-action="" data-touch-exempt="diagram-node"
            aria-label={node.action.label} title={node.action.label}
            onClick={(event) => { event.stopPropagation(); onAction(node.id); }}
          >
            {node.action.text}
          </button>
        </div>
      )}
      {node.description === undefined ? null : (
        <p className="diagram-card-description">
          {node.descriptionByLine !== true ? node.description : node.description.split("\n").map((line, index) => (
            <span key={`${index}:${line}`} className="diagram-card-line" data-indent={line.startsWith("  ") ? "" : undefined}>{line.trimStart()}</span>
          ))}
        </p>
      )}
      {node.chips === undefined ? null : (
        <div className="diagram-card-chips">
          {node.chips.map((chip) => <span key={`${chip.tone}:${chip.text}`} className="diagram-chip" data-tone={chip.tone} title={chip.title}>{chip.text}</span>)}
        </div>
      )}
      {after}
    </div>
  );
}
