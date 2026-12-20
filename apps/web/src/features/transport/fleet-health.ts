import {
  errorSchema,
  fleetHealthSnapshotSchema,
  projectAgentReportBrowserMessage,
  type FleetHealthGetMessage,
  type FleetHealthSnapshotMessage,
} from "@cairn/contract";
import { createClientRequestId } from "./hello.ts";

type Snapshot = {
  kind: "ready";
  value: FleetHealthSnapshotMessage;
  requestedAt: number;
  connected: boolean;
};

export type FleetHealthReading = Snapshot | { kind: "loading" | "unavailable" | "denied" | "upgrade" };
export interface FleetHealthReader {
  read: () => FleetHealthReading;
  subscribe: (listener: () => void) => () => void;
  activate: () => () => void;
  refresh: () => void;
}

const requestDeadlineMs = 4_000;
const prefix = "fleet-health";
const loading: FleetHealthReading = { kind: "loading" };

export function createFleetHealthReader(send: (payload: string) => boolean, now = () => performance.now()) {
  const listeners = new Set<() => void>();
  let reading: FleetHealthReading = loading;
  let connection: "connecting" | "connected" | "offline" | "upgrade" = "connecting";
  let active = false;
  let hostNodeId: string | undefined;
  let pending: { requestId: string; requestedAt: number; timeout: ReturnType<typeof setTimeout> } | undefined;

  function publish(next: FleetHealthReading): void {
    reading = next;
    listeners.forEach(listener => listener());
  }

  function clearPending(): void {
    clearTimeout(pending?.timeout);
    pending = undefined;
  }

  function unavailable(): void {
    if (reading.kind !== "ready" && reading.kind !== "denied") publish({ kind: "unavailable" });
  }

  function refresh(): void {
    if (!active || connection !== "connected" || hostNodeId === undefined || reading.kind === "denied") return;
    if (pending !== undefined) {
      if (now() - pending.requestedAt < requestDeadlineMs) return;
      clearPending();
    }
    const requestId = createClientRequestId(prefix);
    const request: FleetHealthGetMessage = { type: "fleet.health.get", requestId, version: "1" };
    const timeout = setTimeout(() => {
      clearPending();
      unavailable();
    }, requestDeadlineMs);
    pending = { requestId, requestedAt: now(), timeout };
    try {
      if (send(JSON.stringify(request))) return;
    } catch {
      // Closing the socket can race a read.
    }
    clearPending();
    unavailable();
  }

  function receive(frame: unknown, negotiatedVersion?: number): boolean {
    if (typeof frame !== "object" || frame === null || !("type" in frame)) return false;
    const requestId = "requestId" in frame ? frame.requestId : undefined;
    const healthError = frame.type === "error" && typeof requestId === "string" && requestId.startsWith(`web-${prefix}-`);
    if (frame.type !== "fleet.health.snapshot" && !healthError) return false;
    if (pending === undefined || requestId !== pending.requestId) return true;
    const { requestedAt } = pending;
    clearPending();
    if (healthError) {
      const error = errorSchema.safeParse(frame);
      if (error.success && error.data.code === "unauthorized") publish({ kind: "denied" });
      else if (error.success && error.data.code === "unknown-message-type") {
        connection = "upgrade";
        publish({ kind: "upgrade" });
      }
      else unavailable();
    } else if (now() - requestedAt >= requestDeadlineMs) {
      unavailable();
    } else {
      const result = fleetHealthSnapshotSchema.safeParse(projectAgentReportBrowserMessage(frame, negotiatedVersion));
      if (result.success && isHostSnapshot(result.data, hostNodeId)) {
        publish({ kind: "ready", value: result.data, requestedAt, connected: true });
      } else unavailable();
    }
    return true;
  }

  const reader: FleetHealthReader = {
    read: () => reading,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate: () => {
      active = true;
      if (connection === "upgrade") publish({ kind: "upgrade" });
      else if (connection === "offline" || connection === "connected" && hostNodeId === undefined) unavailable();
      refresh();
      return () => {
        active = false;
        clearPending();
        publish(loading);
      };
    },
    refresh,
  };

  return {
    reader,
    receive,
    connect: (supported: boolean, nodeId: string | undefined) => {
      clearPending();
      if (hostNodeId !== nodeId) publish(loading);
      hostNodeId = nodeId;
      connection = supported ? "connected" : "upgrade";
      if (!active) return;
      if (!supported) publish({ kind: "upgrade" });
      else if (nodeId === undefined) unavailable();
      else {
        if (reading.kind !== "ready") publish(loading);
        refresh();
      }
    },
    deny: () => {
      connection = "offline";
      clearPending();
      publish({ kind: "denied" });
    },
    disconnect: () => {
      connection = "offline";
      clearPending();
      if (reading.kind === "ready") publish({ ...reading, connected: false });
      else if (active) unavailable();
    },
  };
}

function isHostSnapshot(snapshot: FleetHealthSnapshotMessage, hostNodeId: string | undefined): boolean {
  const hosts = snapshot.readings.filter(row => row.kind === "host");
  return hosts.length === 1 && hosts[0]?.nodeId === hostNodeId && hosts[0]?.source === "host-reply";
}
