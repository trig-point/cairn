import type { PaneObserver } from "./index.ts";

export type NodeRoutedPaneObserverOptions = Readonly<{
  localNodeId: string;
  local: PaneObserver;
  remote: PaneObserver;
}>;

export class NodeRoutedPaneObserver implements PaneObserver {
  readonly #localNodeId: string;
  readonly #local: PaneObserver;
  readonly #remote: PaneObserver;

  public constructor(options: NodeRoutedPaneObserverOptions) {
    this.#localNodeId = options.localNodeId;
    this.#local = options.local;
    this.#remote = options.remote;
  }

  public readRecent(nodeId: string, paneId: string, lines: number): Promise<string> {
    return this.#observerFor(nodeId).readRecent(nodeId, paneId, lines);
  }

  #observerFor(nodeId: string): PaneObserver {
    return nodeId === this.#localNodeId ? this.#local : this.#remote;
  }
}

export function createNodeRoutedPaneObserver(
  options: NodeRoutedPaneObserverOptions,
): NodeRoutedPaneObserver {
  return new NodeRoutedPaneObserver(options);
}
