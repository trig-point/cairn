import { DisplayHold } from "../../../shared/fleet/displayHold.ts";
import type { FleetRailGroupsRequestMessage, ServerMessage } from "@cairn/contract";
import {
  applyRailGroupsAction,
  railGroupsDocumentFrom,
  type RailGroup,
  type RailGroupsAction,
  type RailGroupsDocument,
} from "../railGroups.ts";

const RAIL_GROUPS_STORAGE_KEY = "cairn.rail.groups";
const INITIAL_RETRY_DELAY_MS = 1_000;
const MAX_RETRY_DELAY_MS = 30_000;

export type RailGroupsRead =
  | { readonly kind: "missing" | "unreadable" }
  | { readonly kind: "valid"; readonly document: RailGroupsDocument };

export interface RailGroupsSnapshot {
  readonly read: RailGroupsRead;
  readonly writable: boolean;
  readonly notSaved: boolean;
}

export const RAIL_GROUPS_STATUS_TEXT = {
  unavailable: "Groups unavailable",
  "not-saved": "Groups not saved",
} as const;

export function railGroupsStatus(snapshot: RailGroupsSnapshot): keyof typeof RAIL_GROUPS_STATUS_TEXT | null {
  if (snapshot.read.kind === "unreadable") return "unavailable";
  return snapshot.notSaved ? "not-saved" : null;
}

export function railGroupsWritable(snapshot: RailGroupsSnapshot): boolean {
  return snapshot.writable && snapshot.read.kind === "valid";
}

export function railGroupsDocument(snapshot: RailGroupsSnapshot): RailGroupsDocument | null {
  return snapshot.read.kind === "valid" ? snapshot.read.document : null;
}

export function parseRailGroupsDocument(storedText: string): RailGroupsDocument | null {
  try {
    return railGroupsDocumentFrom(JSON.parse(storedText));
  } catch {
    return null;
  }
}

type Operation = FleetRailGroupsRequestMessage["operation"];
type LegacyStorage = Pick<Storage, "getItem" | "removeItem">;
const unavailable: RailGroupsSnapshot = { read: { kind: "unreadable" }, writable: false, notSaved: false };

export class RailGroupsStore {
  readonly display = new DisplayHold<RailGroupsSnapshot>();
  private snapshot = unavailable;
  private connected = false;
  private requestSequence = 0;
  private needsReadback = false;
  private readonly listeners = new Set<() => void>();
  private pending: { requestId: string; timer: ReturnType<typeof setTimeout>; legacyText?: string } | undefined;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryDelayMs = INITIAL_RETRY_DELAY_MS;

  private send: (text: string) => boolean;
  private readonly legacyStorage: () => LegacyStorage;

  constructor(send: (text: string) => boolean = () => false, legacyStorage: () => LegacyStorage = () => window.localStorage) {
    this.send = send;
    this.legacyStorage = legacyStorage;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  readonly getSnapshot = (): RailGroupsSnapshot => this.snapshot;

  connect(send = this.send): void {
    this.connected = true;
    this.send = send;
    this.resetRetry();
    this.readOrImport();
  }

  private readOrImport(): void {
    let legacyText: string | null = null;
    try {
      legacyText = this.legacyStorage().getItem(RAIL_GROUPS_STORAGE_KEY);
    } catch {
      // Blocked localStorage does not affect the host copy.
    }
    const legacy = legacyText === null ? null : parseRailGroupsDocument(legacyText);
    if (legacyText !== null && legacy !== null && legacy.groups.length > 0) {
      this.request({ action: "import", groups: wireGroups(legacy.groups) }, legacyText);
    } else {
      this.request({ action: "read" });
    }
  }

  disconnect(): void {
    this.connected = false;
    this.clearPending();
    this.resetRetry();
    this.publish(unavailable);
  }

  receive(message: ServerMessage): boolean {
    if (!this.connected || (message.type !== "fleet.rail-groups.snapshot" && message.type !== "error")) return false;
    if (message.requestId !== undefined && message.requestId !== this.pending?.requestId) return false;
    if (message.type === "error") {
      if (message.requestId === undefined) return false;
      this.fail();
      return true;
    }
    this.resetRetry();
    if (message.requestId !== undefined) {
      const legacyText = this.pending?.legacyText;
      this.clearPending();
      this.needsReadback = false;
      if (legacyText !== undefined) this.clearImported(legacyText);
    }
    const snapshot: RailGroupsSnapshot = {
      read: { kind: "valid", document: { version: 2, revision: 0, groups: message.groups } },
      writable: this.pending === undefined && !this.needsReadback,
      notSaved: this.needsReadback && this.snapshot.notSaved,
    };
    this.display.record({ ...snapshot, writable: false });
    this.publish(snapshot);
    return true;
  }

  readonly apply = (action: RailGroupsAction): void => {
    if (!this.snapshot.writable || this.snapshot.read.kind !== "valid") return;
    const groups = applyRailGroupsAction(this.snapshot.read.document.groups, action);
    if (groups === null) {
      this.fail();
      return;
    }
    this.request({ action: "replace", groups: wireGroups(groups) });
  };

  private request(operation: Operation, legacyText?: string): void {
    this.clearPending();
    const requestId = `rail-groups-${++this.requestSequence}`;
    const message: FleetRailGroupsRequestMessage = { type: "fleet.rail-groups.request", requestId, operation };
    const timer = setTimeout(() => {
      if (operation.action !== "replace") {
        this.fail();
        return;
      }
      // A missing reply leaves the commit uncertain, so edits need a fresh host read.
      this.needsReadback = true;
      this.request({ action: "read" });
    }, 10_000);
    this.pending = { requestId, timer, ...(legacyText === undefined ? {} : { legacyText }) };
    this.publish({ ...this.snapshot, writable: false });
    if (!this.send(JSON.stringify(message))) this.fail();
  }

  private clearPending(): void {
    if (this.pending !== undefined) clearTimeout(this.pending.timer);
    this.pending = undefined;
  }

  private resetRetry(): void {
    if (this.retryTimer !== undefined) clearTimeout(this.retryTimer);
    this.retryTimer = undefined;
    this.retryDelayMs = INITIAL_RETRY_DELAY_MS;
  }

  private fail(): void {
    this.clearPending();
    if (this.connected && this.snapshot.read.kind === "unreadable") {
      this.retryTimer = setTimeout(() => {
        this.retryTimer = undefined;
        // Another tab may have imported and cleared the legacy key.
        this.readOrImport();
      }, this.retryDelayMs);
      this.retryDelayMs = Math.min(this.retryDelayMs * 2, MAX_RETRY_DELAY_MS);
    }
    this.publish(this.snapshot.read.kind === "valid"
      ? { ...this.snapshot, writable: !this.needsReadback, notSaved: true }
      : unavailable);
  }

  private clearImported(legacyText: string): void {
    try {
      const storage = this.legacyStorage();
      if (storage.getItem(RAIL_GROUPS_STORAGE_KEY) === legacyText) storage.removeItem(RAIL_GROUPS_STORAGE_KEY);
    } catch {
      // Host receipts make a retry safe when the browser cannot clear the key.
    }
  }

  private publish(snapshot: RailGroupsSnapshot): void {
    this.snapshot = snapshot;
    for (const listener of this.listeners) listener();
  }
}

function wireGroups(groups: readonly RailGroup[]) {
  return groups.map(group => ({ ...group, memberIds: [...group.memberIds] }));
}
