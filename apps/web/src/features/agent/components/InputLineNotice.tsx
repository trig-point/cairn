import { useState } from "react";
import type { InputLineRows } from "@cairn/contract";

import { Button } from "../../../shared/ui/button.tsx";
import type { ClearLineReply } from "../../send/index.ts";

/**
 * The text that held a message back, as the agent's input line shows it, and the operator's button that
 * clears exactly those rows. `onChange` receives the remaining rows, or undefined once the line is empty.
 */
export function InputLineNotice({ inputLine, agentName, onClear, onChange, className = "" }: {
  inputLine: InputLineRows;
  agentName?: string | undefined;
  /** Absent when the line cannot be cleared: the machine does not offer it, or the agent has no session yet. */
  onClear: ((rows: readonly string[]) => Promise<ClearLineReply>) | undefined;
  onChange: (inputLine: InputLineRows | undefined) => void;
  className?: string;
}): React.JSX.Element {
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const { rows } = inputLine;
  const press = async (shown: readonly string[], clear: NonNullable<typeof onClear>): Promise<void> => {
    setPending(true);
    setFailure(null);
    const reply = await clear(shown).catch((): ClearLineReply => ({ failed: "Clear unconfirmed" }));
    setPending(false);
    if ("failed" in reply) setFailure(reply.failed);
    else onChange(reply.rows?.length === 0 ? undefined : reply);
  };
  return (
    <div className={`flex min-w-0 flex-col items-start gap-1 text-step--1 ${className}`} data-input-line="">
      <p className="m-0 max-w-full break-words text-caution" role="status">Input line has text{agentName === undefined ? "" : ` · ${agentName}`}</p>
      {rows === undefined ? <p className="m-0">Text too long to show. Clear it in Terminal</p>
        : <pre className="m-0 max-h-24 w-full overflow-y-auto border border-border px-2 py-1 whitespace-pre-wrap wrap-anywhere">{rows.join("\n")}</pre>}
      {rows === undefined || onClear === undefined ? null
        : <Button type="button" variant="outline" disabled={pending} onClick={() => void press(rows, onClear)}>Clear line</Button>}
      {failure === null ? null : <p className="m-0 text-caution" role="status">{failure}</p>}
    </div>
  );
}
