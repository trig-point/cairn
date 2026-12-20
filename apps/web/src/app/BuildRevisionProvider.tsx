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
  const checkForNewerBuild = useCallback(async (): Promise<void> => {
    if (currentBuildRevision.length === 0 || checkInProgress.current) {
      return;
    }
    checkInProgress.current = true;
    try {
      const result = await checkServedBuildRevision(
        currentBuildRevision,
        webConfig.buildRevisionUrlPath,
      );
      setNotice((currentNotice) => applyBuildRevisionResult(currentNotice, result));
    } finally {
      checkInProgress.current = false;
    }
  }, []);
  const reconnectCheck = useRef<((status: AgentSocketStatus) => void) | null>(null);
  reconnectCheck.current ??= createReconnectBuildCheck(() => {
    void checkForNewerBuild();
  });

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
