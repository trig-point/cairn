import { fileURLToPath, pathToFileURL } from "node:url";
import type { ReactNode } from "react";

export interface HarnessModules {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
}

// The URLs the dev server gives the chat's own imports of these modules, so the test shares their contexts.
export const chatViewModule = (name: string): string => `/@fs${pathToFileURL(fileURLToPath(import.meta.resolve(`@cairn/chat-view/${name}`))).pathname}`;
