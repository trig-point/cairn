import "./PaidKeyMark.css";
import type { AgentRow } from "../fleet/model.ts";

export function PaidKeyMark({ row }: Readonly<{ row: Pick<AgentRow, "paidKey"> }>): React.JSX.Element | null {
  return row.paidKey === undefined ? null : <span className="paid-key-mark">Paid key: {row.paidKey}</span>;
}
