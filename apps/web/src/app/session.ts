import type { LeaseStateStore } from "../features/lease/state.js";
import type { SendStateStore } from "../features/send/state.js";
import type { SpawnStateStore } from "../features/spawn/state.js";
import type { KillStateStore } from "../features/kill/state.js";
import type { DirectoryListingStore } from "../features/spawn/directory.ts";
import type { KeyboardStateStore } from "../features/keyboard/state.js";
import type { PaneRecentStore } from "../features/recent-history/index.ts";
import { forgetRememberedAgent, type AgentsViewStorage } from "./layout/agentsViewTarget.ts";
import { clearKeptDrafts } from "../shared/keptDrafts.ts";

export interface AppSessionResetDependencies {
  readonly queryClient: { clear: () => void };
  readonly leaseStore: LeaseStateStore;
  readonly sendStore?: SendStateStore;
  readonly keyboardStore?: KeyboardStateStore;
  readonly spawnStore?: SpawnStateStore;
  readonly killStore?: KillStateStore;
  readonly directoryStore?: DirectoryListingStore;
  readonly paneRecentStore?: PaneRecentStore;
  readonly resetFleetSource?: (() => void) | undefined;
  readonly resetChatTranscripts?: (() => void) | undefined;
  readonly agentsViewStorage?: AgentsViewStorage;
  readonly keptDraftsStorage?: Pick<Storage, "removeItem">;
}

export function resetAppSessionState({
  queryClient,
  leaseStore,
  sendStore,
  keyboardStore,
  spawnStore,
  killStore,
  directoryStore,
  paneRecentStore,
  resetFleetSource,
  resetChatTranscripts,
  agentsViewStorage,
  keptDraftsStorage,
}: AppSessionResetDependencies): void {
  leaseStore.reset();
  sendStore?.reset();
  keyboardStore?.reset();
  spawnStore?.reset();
  killStore?.reset();
  directoryStore?.reset();
  paneRecentStore?.reset();
  resetFleetSource?.();
  resetChatTranscripts?.();
  forgetRememberedAgent(agentsViewStorage);
  clearKeptDrafts(keptDraftsStorage);
  queryClient.clear();
}
