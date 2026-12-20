import { useCallback, useContext, useEffect, useRef, useState, useSyncExternalStore } from "react";

import { useFleetSnapshot } from "../fleet/index.ts";
import { occurrenceLeaseKey, useLeaseTransport } from "../lease/index.ts";
import type { AgentRow } from "../../shared/fleet/model.ts";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../../shared/ui/dialog.tsx";
import { finishParentPicker, listOrchestrators, parentReference, watchParentLease } from "./state.ts";
import { ParentContext } from "./transport.ts";

export function ParentPicker({ row, onClose }: Readonly<{ row: AgentRow; onClose: () => void }>): React.JSX.Element {
  const transport = useContext(ParentContext);
  if (transport === null) throw new Error("ParentContext is required");
  const { store, sendParent } = transport;
  const fleet = useFleetSnapshot().data;
  const lease = useLeaseTransport();
  const occurrenceId = row.occurrenceId;
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const snapshot = useCallback(() => occurrenceId === undefined ? undefined : store.get(occurrenceId), [occurrenceId, store]);
  const record = useSyncExternalStore(subscribe, snapshot, snapshot);
  const submittedHere = useRef(false);
  const [localNotice, setLocalNotice] = useState<string>();
  const busy = record !== undefined && ["claiming", "sending", "confirming"].includes(record.status);
  useEffect(() => {
    if (record?.status !== "claiming") return;
    const key = row.sessionId === null
      ? occurrenceLeaseKey(row.machine, record.occurrenceId, row.id)
      : { nodeId: row.machine, sessionId: row.sessionId };
    return watchParentLease(store, record, lease, key, sendParent);
  }, [lease, record, row.id, row.machine, row.sessionId, sendParent, store]);
  useEffect(() => {
    const current = fleet?.agents.find((candidate) => candidate.machine === row.machine && candidate.id === row.id);
    if (current !== undefined) store.confirmFromFeed(current, fleet?.agents);
  }, [fleet, record, row.id, row.machine, store]);
  useEffect(() => {
    if (finishParentPicker(store, record, submittedHere.current)) onClose();
  }, [onClose, record, store]);
  const choose = (parent: AgentRow | null): void => {
    if (occurrenceId === undefined || parentReference(row) === undefined) {
      setLocalNotice("Agent is starting");
      return;
    }
    const expectedParent = parent === null ? null : parentReference(parent);
    if (expectedParent === undefined) { setLocalNotice("Agent is starting"); return; }
    setLocalNotice(undefined);
    submittedHere.current = true;
    store.begin({ nodeId: row.machine, agentId: row.id, occurrenceId }, {
      parentNodeId: parent?.machine ?? null, parentAgentId: parent?.id ?? null,
    }, expectedParent);
  };
  const close = (): void => {
    if (occurrenceId !== undefined) store.clear(occurrenceId);
    onClose();
  };
  return <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
    <DialogContent>
      <DialogTitle>Assign to orchestrator</DialogTitle>
      <DialogDescription>{row.name}</DialogDescription>
      <button type="button" disabled={busy} onClick={() => choose(null)}>No orchestrator</button>
      {listOrchestrators(fleet?.agents ?? [], row).map((parent) => <button
        type="button" key={JSON.stringify([parent.machine, parent.id])} disabled={busy} onClick={() => choose(parent)}
      >{`${parent.name} (${parent.machine})`}</button>)}
      {localNotice !== undefined || record?.notice !== undefined
        ? <p role="status">{localNotice ?? record?.notice}</p> : null}
    </DialogContent>
  </Dialog>;
}
