import "./PaidKeyMark.css";
import type { AgentRow } from "../fleet/model.ts";

export function PaidKeyMark({ row }: Readonly<{ row: Pick<AgentRow, "paidKey" | "paidRecord"> }>): React.JSX.Element | null {
  const text = row.paidKey !== undefined ? `Paid key: ${row.paidKey}`
    : row.paidRecord === undefined ? undefined : row.paidRecord === "unreadable" ? "Paid record unreadable" : "Paid conversation, not on its key";
  return text === undefined ? null : <span className="paid-key-mark">{text}</span>;
}
