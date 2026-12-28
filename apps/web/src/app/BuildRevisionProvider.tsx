import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { AgentSocketStatus } from "../features/transport/index.ts";
import { webConfig } from "./config.ts";
import {
  applyBuildRevisionResult,
  checkServedBuildRevision,
  createReconnectBuildCheck,
  dismissBuildRevisionNotice,
  type BuildRevisionNoticeState,
} from "./buildRevision.ts";
import { composerDraftsHoldUncarried, keepComposerDrafts } from "../features/agent/index.ts";
import { noteTypedField, reloadForBuild } from "./updateReload.ts";

declare const __CAIRN_BUILD_REVISION__: string;

interface BuildRevisionContextValue {
  readonly notice: BuildRevisionNoticeState;
  readonly dismiss: () => void;
}

interface BuildRevisionProviderProps {
  readonly children: ReactNode;
  readonly connectionStatus: AgentSocketStatus;
}

const BuildRevisionContext = createContext<BuildRevisionContextValue | null>(null);
const currentBuildRevision = typeof __CAIRN_BUILD_REVISION__ === "undefined"
  ? ""
  : __CAIRN_BUILD_REVISION__;

export function BuildRevisionProvider({
  children,
  connectionStatus,
}: BuildRevisionProviderProps): React.JSX.Element {
  const [notice, setNotice] = useState<BuildRevisionNoticeState>(null);
  const checkInProgress = useRef(false);
  const checkForNewerBuild = useCallback(async (reconnected = false): Promise<void> => {
    if (currentBuildRevision.length === 0 || checkInProgress.current) {
      return;
    }
    checkInProgress.current = true;
    try {
      const result = await checkServedBuildRevision(
        currentBuildRevision,
        webConfig.buildRevisionUrlPath,
      );
      // An old page may not be able to read a newer host, so after a reconnect it loads the new one.
      if (reconnected && result.kind === "update" && reloadForBuild(result.revision, {
        storage: window.sessionStorage,
        draftsHoldUncarried: composerDraftsHoldUncarried,
        keepDrafts: keepComposerDrafts,
        reload: () => window.location.reload(),
      })) return;
      setNotice((currentNotice) => applyBuildRevisionResult(currentNotice, result));
    } finally {
      checkInProgress.current = false;
    }
  }, []);
  const reconnectCheck = useRef<((status: AgentSocketStatus) => void) | null>(null);
  reconnectCheck.current ??= createReconnectBuildCheck(() => {
    void checkForNewerBuild(true);
  });

  useEffect(() => {
    const note = (event: Event): void => noteTypedField(event.target);
    document.addEventListener("input", note, true);
    return () => document.removeEventListener("input", note, true);
  }, []);

  useEffect(() => {
    if (currentBuildRevision.length === 0) {
      return undefined;
    }
    void checkForNewerBuild();
    const intervalId = window.setInterval(
      () => void checkForNewerBuild(),
      webConfig.buildRevisionCheckIntervalMilliseconds,
    );
    return () => window.clearInterval(intervalId);
  }, [checkForNewerBuild]);

  useEffect(() => {
    if (currentBuildRevision.length > 0) {
      reconnectCheck.current?.(connectionStatus);
    }
  }, [connectionStatus]);

  const dismiss = useCallback((): void => {
    setNotice(dismissBuildRevisionNotice);
  }, []);
  const contextValue = useMemo<BuildRevisionContextValue>(
    () => ({ notice, dismiss }),
    [dismiss, notice],
  );

  return (
    <BuildRevisionContext.Provider value={contextValue}>
      {children}
    </BuildRevisionContext.Provider>
  );
}

export function useOptionalBuildRevisionNotice(): BuildRevisionContextValue | null {
  return useContext(BuildRevisionContext);
}
