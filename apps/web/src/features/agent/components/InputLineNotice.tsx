import { useState } from "react";
import type { InputLineRows } from "@cairn/contract";

import { Button } from "../../../shared/ui/button.tsx";
import type { ClearLineReply } from "../../send/index.ts";
import type { CanceledDraft } from "../composerDrafts.ts";

type InputLineUpdate = (current: InputLineRows | undefined) => InputLineRows | undefined;

/** Canceled messages waiting above the message box until edited, discarded, or the agent leaves. */
export function CanceledDraftsNotice({ canceled, onEdit, onDiscard, className = "" }: {
  canceled: readonly CanceledDraft[];
  onEdit: (sendId: string) => void;
  onDiscard: (sendId: string) => void;
  className?: string;
}): React.JSX.Element | null {
  if (canceled.length === 0) return null;
  return (
    <ul aria-label="Canceled messages" className={`m-0 flex max-h-24 w-full min-w-0 list-none flex-col gap-1 overflow-y-auto p-0 text-step--1 ${className}`} data-canceled-drafts="">
      {canceled.map((entry) => {
        const firstLine = entry.text.split(/\r?\n/u, 1)[0] ?? "";
        const imageCount = entry.images.length;
        const imageLabel = imageCount === 0 ? "" : `${String(imageCount)} ${imageCount === 1 ? "picture" : "pictures"}`;
        return (
          <li className="flex min-w-0 items-center gap-2 border border-border bg-bg px-2 py-1" data-canceled-draft={entry.sendId} key={entry.sendId}>
            <span className="shrink-0 text-caution">Canceled</span>
            <span className="min-w-0 flex-1 truncate text-ink">{firstLine}</span>
            {imageLabel === "" ? null : <span className="shrink-0 text-ink-2">{imageLabel}</span>}
            <Button
              aria-label="Edit canceled message"
              className="shrink-0 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
              data-canceled-edit={entry.sendId}
              onClick={() => onEdit(entry.sendId)}
              type="button"
              variant="outline"
            >
              Edit
            </Button>
            <Button
              aria-label="Discard canceled message"
              className="shrink-0 px-2 pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]"
              data-canceled-discard={entry.sendId}
              onClick={() => onDiscard(entry.sendId)}
              type="button"
              variant="ghost"
            >
              ×
            </Button>
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The text that held a message back, as the agent's input line shows it, and the operator's button that
 * clears exactly those rows. `onChange` is asked to replace what is shown with the remaining rows.
 */
export function InputLineNotice({ inputLine, agentName, onClear, onChange, className = "" }: {
  inputLine: InputLineRows;
  agentName?: string | undefined;
  /** Absent when the line cannot be cleared: the machine does not offer it, or the agent has no session yet. */
  onClear: ((rows: readonly string[]) => Promise<ClearLineReply>) | undefined;
  onChange: (update: InputLineUpdate) => void;
  className?: string;
}): React.JSX.Element {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { rows, clearable } = inputLine;
  const press = async (shown: readonly string[], clear: NonNullable<typeof onClear>): Promise<void> => {
    setPending(true);
    setFailure(null);
    const reply = await clear(shown).catch((): ClearLineReply => ({ failed: "Clear unconfirmed" }));
    setPending(false);
    if ("failed" in reply) setFailure(reply.failed);
    // A late answer must not put its older rows over a newer notice.
    // An empty line is true of every notice, also one that was reported again meanwhile.
    else onChange((current) => reply.rows?.length === 0 ? undefined : current?.rows !== shown ? current : reply);
  };
  return (
    <div className={`flex min-w-0 flex-col items-start gap-1 text-step--1 ${className}`} data-input-line="">
      <p className="m-0 max-w-full break-words text-caution" role="status">Input line has text{agentName === undefined ? "" : ` · ${agentName}`}</p>
      {rows === undefined ? <p className="m-0">Text too long to show. Clear it in Terminal</p>
        : <pre className="m-0 max-h-24 w-full overflow-y-auto border border-border px-2 py-1 whitespace-pre-wrap wrap-anywhere">{rows.join("\n")}</pre>}
      {rows === undefined || clearable === false || onClear === undefined ? null
        : <Button type="button" variant="outline" disabled={pending} onClick={() => void press(rows, onClear)}>Clear line</Button>}
      {failure === null ? null : <p className="m-0 text-caution" role="status">{failure}</p>}
    </div>
  );
}
