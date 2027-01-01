import type { AgentSocketStatus } from "../features/transport/index.ts";

export type BuildRevisionCheckResult =
  | { readonly kind: "disabled" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "match"; readonly revision: string }
  | { readonly kind: "update"; readonly revision: string };

export type BuildRevisionFetcher = (
  requestPath: string,
  options: RequestInit,
) => Promise<Pick<Response, "ok" | "text">>;

export type BuildRevisionNoticeState = Readonly<{
  revision: string;
  dismissed: boolean;
}> | null;

export async function checkServedBuildRevision(
  currentRevision: string,
  sourcePath: string,
  fetcher: BuildRevisionFetcher = (requestPath, options) => fetch(requestPath, options),
): Promise<BuildRevisionCheckResult> {
  if (currentRevision.length === 0) {
    return { kind: "disabled" };
  }

  try {
    const response = await fetcher(sourcePath, { cache: "no-store" });
    if (!response.ok) {
      return { kind: "unavailable" };
    }

    const servedRevision = (await response.text()).trim();
    if (servedRevision.length === 0) {
      return { kind: "unavailable" };
    }

    return servedRevision === currentRevision
      ? { kind: "match", revision: servedRevision }
      : { kind: "update", revision: servedRevision };
  } catch {
    return { kind: "unavailable" };
  }
}

export function createReconnectBuildCheck(
  onCheck: () => void,
  shouldCheck: () => boolean = () => true,
): (status: AgentSocketStatus) => void {
  let reconnecting = false;

  return (status: AgentSocketStatus): void => {
    if (status === "reconnecting") {
      reconnecting = true;
      return;
    }
    if (status === "authenticated" && reconnecting) {
      reconnecting = false;
      if (shouldCheck()) onCheck();
    }
  };
}

export function createConnectionBoundBuildCheck(
  check: () => Promise<BuildRevisionCheckResult>,
  connection: () => { generation: number; quiet: boolean },
): () => Promise<BuildRevisionCheckResult> {
  return async () => {
    const before = connection();
    if (before.quiet) return { kind: "unavailable" };
    const result = await check();
    const after = connection();
    return after.quiet || before.generation !== after.generation ? { kind: "unavailable" } : result;
  };
}

/** Serializes build checks without losing a reconnect during an in-flight or failed read. */
export function createBuildRevisionRunner(options: Readonly<{
  check: () => Promise<BuildRevisionCheckResult>;
  onReconnectUpdate: (revision: string) => boolean;
  onResult: (result: BuildRevisionCheckResult) => void;
}>): (reconnected?: boolean) => Promise<void> {
  let running: Promise<void> | null = null;
  let reloadPermitted = false, reconnectQueued = false;
  const run = async (): Promise<void> => {
    for (;;) {
      const fromReconnect = reloadPermitted;
      reconnectQueued = false;
      const result = await options.check();
      if (result.kind === "update") {
        const allow = reloadPermitted;
        reloadPermitted = false;
        reconnectQueued = false;
        if (allow && options.onReconnectUpdate(result.revision)) return;
        options.onResult(result);
        return;
      }
      if (result.kind === "match" && fromReconnect && !reconnectQueued) reloadPermitted = false;
      options.onResult(result);
      if (!reconnectQueued) return;
    }
  };
  return (reconnected = false): Promise<void> => {
    if (reconnected) reloadPermitted = true;
    if (running !== null) { if (reconnected) reconnectQueued = true; return running; }
    const next = run().finally(() => { if (running === next) running = null; });
    running = next;
    return next;
  };
}

export function applyBuildRevisionResult(
  currentNotice: BuildRevisionNoticeState,
  result: BuildRevisionCheckResult,
): BuildRevisionNoticeState {
  if (result.kind === "match") {
    return null;
  }
  if (result.kind !== "update") {
    return currentNotice;
  }
  if (currentNotice?.revision === result.revision) {
    return currentNotice;
  }
  return { revision: result.revision, dismissed: false };
}

export function dismissBuildRevisionNotice(
  notice: BuildRevisionNoticeState,
): BuildRevisionNoticeState {
  return notice === null || notice.dismissed
    ? notice
    : { ...notice, dismissed: true };
}
