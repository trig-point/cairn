import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { AgentSocketStatus } from "../features/transport/index.ts";
import { webConfig } from "./config.ts";
import {
  applyBuildRevisionResult,
  checkServedBuildRevision,
  createBuildRevisionRunner,
  createConnectionBoundBuildCheck,
  createReconnectBuildCheck,
  dismissBuildRevisionNotice,
  type BuildRevisionNoticeState,
} from "./buildRevision.ts";
import { keepComposerDrafts } from "../features/agent/index.ts";
import type { LiveFleetSource } from "../shared/fleet/liveSource.ts";
import { noteChangedField, noteFieldFocus, reloadForBuild, reloadWithDrafts } from "./updateReload.ts";

declare const __CAIRN_BUILD_REVISION__: string;

interface BuildRevisionContextValue {
  readonly notice: BuildRevisionNoticeState;
  readonly dismiss: () => void;
  readonly reload: () => void;
}

interface BuildRevisionProviderProps {
  readonly children: ReactNode;
  readonly connectionStatus: AgentSocketStatus;
  readonly source: LiveFleetSource;
  readonly isOpen?: () => boolean;
}

const BuildRevisionContext = createContext<BuildRevisionContextValue | null>(null);
const currentBuildRevision = typeof __CAIRN_BUILD_REVISION__ === "undefined"
  ? ""
  : __CAIRN_BUILD_REVISION__;

export function BuildRevisionProvider({
  children,
  connectionStatus,
  source,
  isOpen = () => false,
}: BuildRevisionProviderProps): React.JSX.Element {
  const [notice, setNotice] = useState<BuildRevisionNoticeState>(null);
  const openRef = useRef(isOpen);
  useEffect(() => {
    openRef.current = isOpen;
  }, [isOpen]);
  const runner = useRef<((reconnected?: boolean) => Promise<void>) | null>(null);
  runner.current ??= createBuildRevisionRunner({
    check: createConnectionBoundBuildCheck(
      () => checkServedBuildRevision(currentBuildRevision, webConfig.buildRevisionUrlPath),
      () => ({ generation: source.connectionGeneration(), quiet: source.snapshot().transport.noticeDelay === "waiting" }),
    ),
    // An old page may not be able to read a newer host, so after a reconnect it loads the new one.
    onReconnectUpdate: (revision) => reloadForBuild(revision, {
      storage: window.sessionStorage,
      isOpen: () => openRef.current(),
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
  }, () => !source.wasQuickRecovery());

  useEffect(() => {
    const focus = (event: Event): void => noteFieldFocus(event.target);
    const change = (event: Event): void => noteChangedField(event.target);
    document.addEventListener("focusin", focus, true);
    document.addEventListener("input", change, true);
    document.addEventListener("change", change, true);
    return () => {
      document.removeEventListener("focusin", focus, true);
      document.removeEventListener("input", change, true);
      document.removeEventListener("change", change, true);
    };
  }, []);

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
  const reload = useCallback((): void => {
    reloadWithDrafts(window.sessionStorage, keepComposerDrafts, () => window.location.reload());
  }, []);
  const contextValue = useMemo<BuildRevisionContextValue>(
    () => ({ notice, dismiss, reload }),
    [dismiss, notice, reload],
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
