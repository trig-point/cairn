#!/usr/bin/env node
/**
 * Replays the deployed plane's resize window against a real headless herdr: an observe client at
 * 102x40, a resize to 102x36 through the connector's resize path, then a re-observe at 102x36. It
 * reports whether any agent snapshot listed after the settle carries the applied width.
 *
 * Point it at an isolated session with no TUI client attached, never the operator's own daemon:
 *   CAIRN_SMOKE_DAEMON_API_SOCKET     the session's herdr.sock
 *   CAIRN_SMOKE_DAEMON_CLIENT_SOCKET  the session's herdr-client.sock
 *   CAIRN_SMOKE_PANE                  a pane running a detected agent
 * Exit 0 when a post-settle snapshot carries the width, 1 when none does.
 */
import { createConnection } from "node:net";
import {
  PaneResizeDebouncer,
  DaemonObservation,
  paneRowsFromPaneGet,
  resizePaneThroughControl,
} from "@cairn/connector";
import {
  AppliedPaneGeometry,
  HERDR_DAEMON_PROTOCOL_VERSION,
  HerdrSocketFeedSource,
} from "@cairn/herdr-client";

type PaneGrid = Readonly<{ columns: number; rows: number }>;

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0) {
    throw new Error(`${name} must be set; the smoke reads every machine path from the environment`);
  }
  return value;
}

const apiSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_API_SOCKET");
const clientSocketPath = requiredEnvironment("CAIRN_SMOKE_DAEMON_CLIENT_SOCKET");
const paneId = requiredEnvironment("CAIRN_SMOKE_PANE");
const protocolVersion = Number(process.env.CAIRN_SMOKE_DAEMON_PROTOCOL_VERSION ?? HERDR_DAEMON_PROTOCOL_VERSION);
const heartbeatIntervalMs = 2_000;
const maxFrameBytes = 16 * 1024 * 1024;
const observedGeometry = { width: 102, height: 40 };
const requestedGrid: PaneGrid = { columns: 102, rows: 36 };
const listingsAfterSettle = Number(process.env.CAIRN_SMOKE_LISTINGS_AFTER_SETTLE ?? "4");

function stamp(line: string): void {
  process.stdout.write(`${new Date().toISOString()} ${line}\n`);
}

function geometryRecord(geometry: AppliedPaneGeometry): ReadonlyMap<string, PaneGrid> {
  return Reflect.get(geometry, "geometryByPaneId") as ReadonlyMap<string, PaneGrid>;
}

function pendingRecord(geometry: AppliedPaneGeometry): ReadonlyMap<string, Readonly<{
  token: symbol;
  rows: number;
  observedRows: number | undefined;
}>> {
  return Reflect.get(geometry, "pendingByPaneId") as ReturnType<typeof pendingRecord>;
}

function describeRecord(geometry: AppliedPaneGeometry, pane: string): string {
  const recorded = geometryRecord(geometry).get(pane);
  const width = recorded === undefined ? "none" : `${recorded.columns}x${recorded.rows}`;
  return `recorded=${width} pending=${pendingRecord(geometry).has(pane)}`;
}

/** Logs every transition of the record the connector and the feed source share. */
class LoggedPaneGeometry extends AppliedPaneGeometry {
  private static constructed = 0;
  public readonly instance: number;

  public constructor() {
    super({ onDiagnostic: (message) => stamp(`geometry diagnostic: ${message}`) });
    LoggedPaneGeometry.constructed += 1;
    this.instance = LoggedPaneGeometry.constructed;
    stamp(`geometry#${this.instance} constructed`);
    // Variadic so the wrapper fits every build's private settle; the applied grid is its last argument.
    const settle = Reflect.get(this, "settle") as (pane: string, token: symbol, ...rest: unknown[]) => void;
    Reflect.set(this, "settle", (pane: string, token: symbol, ...rest: unknown[]): void => {
      const matched = pendingRecord(this).get(pane)?.token === token;
      const applied = rest.at(-1) as PaneGrid | undefined;
      stamp(`geometry#${this.instance} settle-token pane=${pane} matched=${matched} applied=${applied === undefined ? "none" : `${applied.columns}x${applied.rows}`}`);
      settle.call(this, pane, token, ...rest);
    });
  }

  public override async track<TOutcome extends Readonly<{ kind: string }>>(
    pane: string,
    requested: PaneGrid,
    resize: Promise<TOutcome>,
  ): Promise<TOutcome> {
    stamp(`geometry#${this.instance} [connector resize path] track-start pane=${pane} requested=${requested.columns}x${requested.rows}`);
    try {
      const outcome = await super.track(pane, requested, resize);
      stamp(`geometry#${this.instance} [connector resize path] settle pane=${pane} kind=${outcome.kind} ${describeRecord(this, pane)}`);
      return outcome;
    } catch (error: unknown) {
      stamp(`geometry#${this.instance} [connector resize path] settle-threw pane=${pane} ${String(error)} ${describeRecord(this, pane)}`);
      throw error;
    }
  }

  public override forget(pane: string): void {
    stamp(`geometry#${this.instance} [feed source] forget pane=${pane} before: ${describeRecord(this, pane)}`);
    super.forget(pane);
  }

  public override retainOnly(paneIds: ReadonlySet<string>): void {
    const before = new Set([...geometryRecord(this).keys(), ...pendingRecord(this).keys()]);
    super.retainOnly(paneIds);
    for (const pane of before) {
      if (!paneIds.has(pane)) {
        stamp(`geometry#${this.instance} [feed source] retainOnly-drop pane=${pane}`);
      }
    }
  }

  public override clear(): void {
    stamp(`geometry#${this.instance} [feed source] clear panes=${[...geometryRecord(this).keys()].join(",")} pending=${[...pendingRecord(this).keys()].join(",")}`);
    super.clear();
  }

  public override columnsFor(pane: string, viewportRows: number): number | undefined {
    const before = geometryRecord(this).get(pane);
    const columns = super.columnsFor(pane, viewportRows);
    const after = geometryRecord(this).get(pane);
    stamp(`geometry#${this.instance} [feed source] columnsFor pane=${pane} listedRows=${viewportRows} recorded=${before === undefined ? "none" : `${before.columns}x${before.rows}`} returned=${String(columns)}`);
    if (before !== undefined && after === undefined) {
      stamp(`geometry#${this.instance} [feed source] columnsFor-drop pane=${pane} recordedRows=${before.rows} listedRows=${viewportRows}`);
    }
    return columns;
  }
}

function apiRequest(method: string, params: Readonly<Record<string, unknown>>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = createConnection({ path: apiSocketPath });
    socket.setEncoding("utf8");
    let buffered = "";
    socket.once("connect", () => {
      socket.write(`${JSON.stringify({ id: `width-smoke-${method}`, method, params })}\n`);
    });
    socket.on("data", (chunk: string) => {
      buffered += chunk;
      const newline = buffered.indexOf("\n");
      if (newline >= 0) {
        socket.destroy();
        resolve(JSON.parse(buffered.slice(0, newline)) as unknown);
      }
    });
    socket.once("error", reject);
  });
}

/** An independent pane.list poll, so the rows herdr reports are logged between the feed's own lists. */
function pollViewportRows(stopped: () => boolean): Promise<void> {
  let lastRows: number | undefined = undefined;
  const poll = async (): Promise<void> => {
    while (!stopped()) {
      const response = await apiRequest("pane.list", {}) as { result?: { panes?: { pane_id: string; scroll?: { viewport_rows?: number } }[] } };
      const rows = response.result?.panes?.find((pane) => pane.pane_id === paneId)?.scroll?.viewport_rows;
      if (rows !== lastRows) {
        stamp(`poll pane.list viewport_rows=${String(rows)}`);
        lastRows = rows;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  };
  return poll();
}

function openObservation(geometry: Readonly<{ width: number; height: number }>, label: string): DaemonObservation {
  const observation = new DaemonObservation(
    {
      socketPath: clientSocketPath,
      target: paneId,
      geometry,
      pinnedProtocolVersion: protocolVersion,
      helloTimeoutMs: 5_000,
      maxFrameBytes,
    },
    () => undefined,
    (reason) => stamp(`observe ${label} closed: ${reason}`),
  );
  stamp(`observe ${label} opening at ${geometry.width}x${geometry.height}`);
  return observation;
}

async function main(): Promise<number> {
  let finished = false;
  const poller = pollViewportRows(() => finished);
  const geometry = new LoggedPaneGeometry();
  let settledAt: number | undefined = undefined;
  let carriedAfterSettle = 0;
  let listedAfterSettle = 0;
  let resolveEnough: () => void = () => undefined;
  const enough = new Promise<void>((resolve) => {
    resolveEnough = resolve;
  });
  let resolveFirstList: () => void = () => undefined;
  const firstList = new Promise<void>((resolve) => {
    resolveFirstList = resolve;
  });

  const source = new HerdrSocketFeedSource({
    appliedPaneGeometry: geometry,
    nodeId: "width-smoke",
    // The config's encoded form, which also carries a Windows pipe path such as //./pipe/C:/...
    stateFeedUrl: `unix:///${encodeURIComponent(apiSocketPath.slice(1))}`,
    heartbeatIntervalMs,
    agentListTimeoutMs: 4_000,
    maxReconnectAttempts: 3,
    onDiagnostic: (message) => stamp(`feed diagnostic: ${message}`),
  });
  let lastFailure = "initial subscribe";
  const startCycle = Reflect.get(source, "startConnectionCycle") as () => void;
  Reflect.set(source, "startConnectionCycle", (): void => {
    stamp(`feed cycle-start next=${Number(Reflect.get(source, "connectionCycle")) + 1} after: ${lastFailure}`);
    startCycle.call(source);
  });
  const failCycle = Reflect.get(source, "failConnectionCycle") as (cycle: number, error: Error) => void;
  Reflect.set(source, "failConnectionCycle", (cycle: number, error: Error): void => {
    const current = Number(Reflect.get(source, "connectionCycle"));
    stamp(`feed cycle-fail cycle=${cycle} current=${current} error: ${error.message}`);
    if (cycle === current) {
      lastFailure = `cycle ${cycle} failed: ${error.message}`;
    }
    failCycle.call(source, cycle, error);
  });
  const sourceGeometry = Reflect.get(source, "appliedPaneGeometry") as LoggedPaneGeometry | undefined;
  stamp(`wiring feed source holds geometry#${String(sourceGeometry?.instance)}, resize path holds geometry#${geometry.instance}, same=${sourceGeometry === geometry}`);
  const unsubscribe = source.subscribe((event) => {
    if (event.event !== "agent.list") {
      return;
    }
    const agent = event.agents.find((listed) => listed.pane_id === paneId);
    stamp(`snapshot agent.list pane=${paneId} native_rows=${String(agent?.native_rows)} native_columns=${String(agent?.native_columns)}`);
    resolveFirstList();
    if (settledAt !== undefined) {
      listedAfterSettle += 1;
      if (agent?.native_columns === requestedGrid.columns && agent?.native_rows === requestedGrid.rows) {
        carriedAfterSettle += 1;
      }
      if (listedAfterSettle >= listingsAfterSettle) {
        resolveEnough();
      }
    }
  }, {
    open: () => undefined,
    closed: (reason) => stamp(`feed closed: ${reason}`),
    error: (error) => stamp(`feed error: ${error.message}`),
  });

  await firstList;
  const first = openObservation(observedGeometry, "A");
  await first.whenObserving();
  stamp("observe A observing");

  const debouncer = new PaneResizeDebouncer({
    apply: async (request) => {
      const resize = resizePaneThroughControl({
        socketPath: clientSocketPath,
        paneId: request.paneId,
        geometry: { width: request.columns, height: request.rows },
        protocolVersion,
        timeoutMs: 5_000,
        maxFrameBytes,
        readPaneRows: async (pane) => paneRowsFromPaneGet(
          (await apiRequest("pane.get", { pane_id: pane }) as { result: Readonly<Record<string, unknown>> }).result,
        ),
      });
      const outcome = await geometry.track(request.paneId, request, resize);
      return { kind: outcome.kind };
    },
  });
  stamp(`resize requested ${requestedGrid.columns}x${requestedGrid.rows}`);
  const outcome = await debouncer.resize({ paneId, ...requestedGrid });
  settledAt = Date.now();
  stamp(`resize settled kind=${outcome.kind}`);

  first.close();
  const second = openObservation({ width: requestedGrid.columns, height: requestedGrid.rows }, "B");
  await second.whenObserving();
  stamp("observe B observing");

  await enough;
  stamp(`result listedAfterSettle=${listedAfterSettle} carriedWidth=${carriedAfterSettle}`);
  second.close();
  unsubscribe();
  finished = true;
  await poller;
  return carriedAfterSettle > 0 ? 0 : 1;
}

process.exitCode = await main();
