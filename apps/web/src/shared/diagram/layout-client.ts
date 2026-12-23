import type { ElkNode } from "elkjs/lib/elk-api.js";

import { fromElkResult, routesFromElkResult, toElkGraph } from "./elk-graph.ts";
import type { DiagramEdge, DiagramNode, DiagramPreset, Point } from "./model.ts";

export type LayoutOutcome =
  | { readonly status: "ready"; readonly positions: ReadonlyMap<string, Point>; readonly routes: ReadonlyMap<string, readonly Point[]> }
  | { readonly status: "failed"; readonly reason: string }
  | { readonly status: "superseded" };

type LayoutEngine = { layout(graph: ElkNode): Promise<ElkNode>; terminateWorker(): void };

/**
 * Starts one ELK engine. It must call onCrash when its worker fails to start or dies, because ELK
 * never settles a request whose worker is gone.
 */
export type StartEngine = (onCrash: (reason: string) => void) => LayoutEngine;

export type LayoutClient = {
  layout(nodes: readonly DiagramNode[], edges: readonly DiagramEdge[], preset: DiagramPreset): Promise<LayoutOutcome>;
  dispose(): void;
};

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) return String(error.message);
  return String(error);
}

function withPositions(graph: ElkNode, positions: ReadonlyMap<string, Point>, layoutOptions: Readonly<Record<string, string>>): ElkNode {
  return { ...graph, layoutOptions: { ...layoutOptions }, children: (graph.children ?? []).map((child) => ({ ...child, ...positions.get(child.id) })) };
}

/**
 * Owns one worker for one mounted canvas. Only the latest request settles as ready or failed;
 * older ones settle as superseded. A failure or dispose ends the worker, and the next request
 * starts a fresh one.
 */
export function createLayoutClient(startEngine: StartEngine): LayoutClient {
  let engine: LayoutEngine | undefined;
  let latest = 0;
  const waiting = new Set<(reason: string) => void>();

  function stop(reason: string): void {
    engine?.terminateWorker();
    engine = undefined;
    for (const fail of waiting) fail(reason);
    waiting.clear();
  }

  function running(): LayoutEngine {
    if (engine !== undefined) return engine;
    const started = startEngine((reason) => { if (engine === started) stop(reason); });
    engine = started;
    return started;
  }

  async function settle(graph: ElkNode, secondPass: DiagramPreset["secondPass"], ticket: number): Promise<LayoutOutcome> {
    let fail: (reason: string) => void = () => undefined;
    const crashed = new Promise<LayoutOutcome>((resolve) => { fail = (reason) => { resolve({ status: "failed", reason }); }; });
    waiting.add(fail);
    try {
      const used = running();
      const ready = (result: ElkNode): LayoutOutcome => ({ status: "ready", positions: fromElkResult(result, graph), routes: routesFromElkResult(result) });
      const placed = used.layout(graph).then(async (result): Promise<LayoutOutcome> => {
        if (secondPass === undefined) return ready(result);
        // A request made or a dispose since the first run must not start a second one, here or on a new worker.
        if (ticket !== latest || engine !== used) return { status: "superseded" };
        return ready(await used.layout(withPositions(graph, fromElkResult(result, graph), secondPass)));
      });
      return await Promise.race([placed, crashed]);
    } catch (error: unknown) {
      return { status: "failed", reason: describe(error) };
    } finally {
      waiting.delete(fail);
    }
  }

  return {
    async layout(nodes, edges, preset) {
      latest += 1;
      const ticket = latest;
      const request = toElkGraph(nodes, edges, preset);
      const outcome: LayoutOutcome = request.ok ? await settle(request.graph, preset.secondPass, ticket) : { status: "failed", reason: request.reason };
      if (ticket !== latest) return { status: "superseded" };
      if (outcome.status === "failed") stop(outcome.reason);
      return outcome;
    },
    dispose() {
      latest += 1;
      stop("Layout stopped");
    },
  };
}
