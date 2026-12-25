import "./OneShotMark.css";
import type { AgentRow } from "../fleet/model.ts";

export function OneShotMark({ row }: Readonly<{ row: Pick<AgentRow, "oneShot"> }>): React.JSX.Element | null {
  return row.oneShot !== true ? null : (
    <>
      <span aria-hidden="true" className="one-shot-mark" title="One-shot">1×</span>
      <span className="one-shot-mark__text">One-shot</span>
    </>
  );
}
