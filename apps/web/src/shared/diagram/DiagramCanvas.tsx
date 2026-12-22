import ElkApi, { type ELK, type ELKConstructorArguments } from "elkjs/lib/elk-api.js";
import elkWorkerUrl from "elkjs/lib/elk-worker.min.js?url";
import { useEffect, useRef, useState } from "react";

import { createLayoutClient, type LayoutClient, type StartEngine } from "./layout-client.ts";
import type { DiagramProps } from "./model.ts";
import { DiagramView, type LayoutState } from "./DiagramView.tsx";

// A test typecheck reads elkjs as CommonJS, which types this default import as the module; the bundler hands over the constructor.
const ElkConstructor = ElkApi as unknown as new (args: ELKConstructorArguments) => ELK;

const startElkWorker: StartEngine = (onCrash) => new ElkConstructor({
  workerFactory: () => {
    const worker = new Worker(elkWorkerUrl);
    // A worker script that fails to load fires a plain Event with no message.
    worker.addEventListener("error", (event: Partial<ErrorEvent>) => { onCrash(event.message ?? "Layout worker failed"); });
    worker.addEventListener("messageerror", () => { onCrash("Layout worker sent an unreadable reply"); });
    return worker;
  },
});

export default function DiagramCanvas(props: DiagramProps) {
  const { nodes, edges, preset } = props;
  const [state, setState] = useState<LayoutState>({ status: "pending" });
  const [attempt, setAttempt] = useState(0);
  const client = useRef<LayoutClient | null>(null);
  useEffect(() => {
    const owned = createLayoutClient(startElkWorker);
    client.current = owned;
    return () => {
      owned.dispose();
      client.current = null;
    };
  }, []);
  useEffect(() => {
    void client.current?.layout(nodes, edges, preset).then((outcome) => {
      if (outcome.status === "ready") {
        const direct = edges.filter((edge) => !outcome.routes.has(edge.id)).map((edge) => edge.id);
        if (direct.length > 0) console.warn(`No route for ${direct.join(", ")}; drawn as direct curves`);
        setState({ ...outcome, nodes, edges, preset });
      } else if (outcome.status === "failed") setState(outcome);
    });
  }, [nodes, edges, preset, attempt]);
  const retry = () => {
    setState({ status: "pending" });
    setAttempt((count) => count + 1);
  };
  return <DiagramView {...props} state={state} onRetry={retry} />;
}
