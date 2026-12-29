import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { AgentSocketStatus } from "../features/transport/index.ts";
import { webConfig } from "./config.ts";
import {
  applyBuildRevisionResult,
  checkServedBuildRevision,
  createBuildRevisionRunner,
  createReconnectBuildCheck,
  dismissBuildRevisionNotice,
  type BuildRevisionNoticeState,
} from "./buildRevision.ts";
import { keepComposerDrafts } from "../features/agent/index.ts";
import { reloadForBuild } from "./updateReload.ts";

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
  const runner = useRef<((reconnected?: boolean) => Promise<void>) | null>(null);
  runner.current ??= createBuildRevisionRunner({
    check: () => checkServedBuildRevision(currentBuildRevision, webConfig.buildRevisionUrlPath),
    // An old page may not be able to read a newer host, so after a reconnect it loads the new one.
    onReconnectUpdate: (revision) => reloadForBuild(revision, {
      storage: window.sessionStorage,
      keepDrafts: keepComposerDrafts,
      reload: () => window.location.reload(),
    }),
    onResult: (result) => {
      setNotice((currentNotice) => applyBuildRevisionResult(currentNotice, result));
    },
  });
  const checkForNewerBuild = useCallback((reconnected = false): void => {
    if (currentBuildRevision.length === 0) {
      return;
    }
    void runner.current?.(reconnected);
  }, []);
  const reconnectCheck = useRef<((status: AgentSocketStatus) => void) | null>(null);
  reconnectCheck.current ??= createReconnectBuildCheck(() => {
    checkForNewerBuild(true);
  });

  useEffect(() => {
    if (currentBuildRevision.length === 0) {
      return undefined;
    }
    checkForNewerBuild();
    const intervalId = window.setInterval(
      () => checkForNewerBuild(),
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
