import { useCallback, useSyncExternalStore } from "react";

import { useRestartTransport } from "../hooks/useRestartState.ts";
import { restartDetail, restartInFlight, restartNotice, type RestartRecord } from "../state.ts";

/** The rail rows a notice checks against: an agent with a row shows its own note beside it. */
export interface ListedAgent {
  readonly machine: string;
  readonly id: string;
}

function listedKey(nodeId: string, agentId: string): string {
  return `${nodeId}\u0000${agentId}`;
}

function DepartedNotice({ record, onDismiss }: Readonly<{ record: RestartRecord; onDismiss: () => void }>): React.JSX.Element | null {
  const notice = restartNotice(record);
  if (notice === null) {
    return null;
  }
  const text = `${record.agentName}: ${notice}`;
  if (restartInFlight(record)) {
    return <span className="fleet-rail__restart-note" role="status">{text}</span>;
  }
  return (
    <button type="button" className="fleet-rail__restart-note" title={restartDetail(record)} onClick={onDismiss}>
      {text}
    </button>
  );
}

/**
 * Switches whose agent has no row on the rail, such as one stopped and not relaunched: the row's
 * own note leaves with the row, and the operator still needs the outcome and the resume command.
 */
export function RestartNotices({ rows }: Readonly<{ rows: readonly ListedAgent[] }>): React.JSX.Element | null {
  const { store } = useRestartTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const records = useSyncExternalStore(subscribe, store.list, store.list);
  const listed = new Set(rows.map((row) => listedKey(row.machine, row.id)));
  const departed = records.filter((record) => !listed.has(listedKey(record.nodeId, record.agentId)) && restartNotice(record) !== null);
  if (departed.length === 0) {
    return null;
  }
  return (
    <ul className="fleet-rail__restart-notices" aria-label="Restarts">
      {departed.map((record) => (
        <li key={listedKey(record.nodeId, record.agentId)}>
          <DepartedNotice record={record} onDismiss={() => store.clear(record)} />
        </li>
      ))}
    </ul>
  );
}
