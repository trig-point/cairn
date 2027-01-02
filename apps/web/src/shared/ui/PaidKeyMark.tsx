import { isGrokAccount } from "@cairn/contract";
import "./PaidKeyMark.css";
import type { AgentRow } from "../fleet/model.ts";

/** What a row says about its account, or undefined for a row on the subscriptions. */
export function paidKeyText(row: Pick<AgentRow, "paidKey" | "paidRecord">): string | undefined {
  return row.paidKey !== undefined ? (isGrokAccount(row.paidKey) ? "Grok account" : `Paid key: ${row.paidKey}`)
    : row.paidRecord === undefined ? undefined : row.paidRecord === "unreadable" ? "Paid record unreadable" : "Paid conversation, not on its key";
}

export function PaidKeyMark({ row }: Readonly<{ row: Pick<AgentRow, "paidKey" | "paidRecord"> }>): React.JSX.Element | null {
  const text = paidKeyText(row);
  return text === undefined ? null : <span className="paid-key-mark">{text}</span>;
}
