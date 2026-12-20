import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  holdsConfirmation,
  useKillRecord,
  useKillTransport,
  type KillRecord,
  type KillTarget,
} from "../../features/kill/index.ts";
import { useLeaseTransport, type LeaseKey, type LeaseState } from "../../features/lease/index.ts";
import {
  cancelKillConfirmation,
  confirmKill,
  openKillConfirmation,
  settleClaimedKill,
  type KillConfirmationContext,
  type KillStep,
} from "./killConfirmation.ts";

/** How this surface relates to the kill record: its own open dialog, its own confirmed kill, or neither. */
type OwnedKillConfirmation = "none" | "open" | "confirmed";

export interface KillConfirmationControl {
  readonly record: KillRecord | undefined;
  readonly owned: OwnedKillConfirmation;
  /** Opens a confirm dialog on this surface. */
  readonly request: () => void;
  readonly confirm: () => void;
  readonly cancel: () => void;
  /** A one-click Kill: the click is the confirm press. */
  readonly requestAndConfirm: () => void;
}

/**
 * One surface's side of a kill confirmation. The store holds the confirmation and its id; this
 * surface holds only the id it opened, acts only under that id, and cancels it on unmount.
 * `leaseState` is only the re-render trigger for the grant; the steps read the lease store itself.
 */
export function useKillConfirmation(
  target: KillTarget | null,
  leaseKey: LeaseKey | null,
  leaseState: LeaseState | undefined,
): KillConfirmationControl {
  const killTransport = useKillTransport();
  const leaseTransport = useLeaseTransport();
  const record = useKillRecord(target?.occurrenceId ?? null);
  const context = useMemo<KillConfirmationContext | null>(
    () => (target === null || leaseKey === null ? null : { target, leaseKey, killTransport, leaseTransport }),
    [killTransport, leaseKey, leaseTransport, target],
  );
  const [ownId, setOwnId] = useState<string | null>(null);
  // The unmount cleanup needs the id at that moment, not the value captured by the closure.
  const ownIdRef = useRef<string | null>(null);
  const holdId = useCallback((confirmationId: string | null): void => {
    ownIdRef.current = confirmationId;
    setOwnId(confirmationId);
  }, []);
  const afterStep = useCallback((step: KillStep): void => {
    if (step !== "claiming") {
      holdId(null);
    }
  }, [holdId]);

  const request = useCallback((): void => {
    if (context !== null && ownIdRef.current === null) {
      holdId(openKillConfirmation(context));
    }
  }, [context, holdId]);
  const confirm = useCallback((): void => {
    const confirmationId = ownIdRef.current;
    if (context !== null && confirmationId !== null) {
      afterStep(confirmKill(context, confirmationId));
    }
  }, [afterStep, context]);
  const cancel = useCallback((): void => {
    const confirmationId = ownIdRef.current;
    if (context !== null && confirmationId !== null) {
      cancelKillConfirmation(context, confirmationId);
    }
    holdId(null);
  }, [context, holdId]);
  const requestAndConfirm = useCallback((): void => {
    if (context === null || ownIdRef.current !== null) {
      return;
    }
    const confirmationId = openKillConfirmation(context);
    if (confirmationId === null) {
      return;
    }
    holdId(confirmationId);
    afterStep(confirmKill(context, confirmationId));
  }, [afterStep, context, holdId]);

  // A confirmed kill waiting on its claim goes out on the grant; a record that moved on ends the hold.
  useEffect(() => {
    if (context === null || ownId === null) {
      return;
    }
    afterStep(settleClaimedKill(context, ownId));
  }, [afterStep, context, leaseState, ownId, record]);

  // Keyed on the occurrence, not the context: a fleet update rebuilds the target without leaving.
  const occurrenceId = target?.occurrenceId;
  useEffect(() => () => {
    const confirmationId = ownIdRef.current;
    if (occurrenceId !== undefined && confirmationId !== null) {
      killTransport.store.cancel(occurrenceId, confirmationId);
      ownIdRef.current = null;
    }
  }, [killTransport, occurrenceId]);

  const owned: OwnedKillConfirmation = ownId === null || !holdsConfirmation(record, ownId)
    ? "none"
    : record?.confirmed === true ? "confirmed" : "open";
  return { record, owned, request, confirm, cancel, requestAndConfirm };
}
