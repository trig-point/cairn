import "./PaidKeyMark.css";
import type { AgentRow } from "../fleet/model.ts";

/** What a paid row says about its key, or undefined for a row that is not paid. */
export function paidKeyText(row: Pick<AgentRow, "paidKey" | "paidRecord">): string | undefined {
  return row.paidKey !== undefined ? `Paid key: ${row.paidKey}`
    : row.paidRecord === undefined ? undefined : row.paidRecord === "unreadable" ? "Paid record unreadable" : "Paid conversation, not on its key";
}

export function PaidKeyMark({ row }: Readonly<{ row: Pick<AgentRow, "paidKey" | "paidRecord"> }>): React.JSX.Element | null {
  const text = paidKeyText(row);
  return text === undefined ? null : <span className="paid-key-mark">{text}</span>;
}
