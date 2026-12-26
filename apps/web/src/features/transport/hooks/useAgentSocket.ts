import { useCallback, useEffect, useRef, useState } from "react";
import { transportReporter } from "../transport-outages.ts";
import { protectReporting } from "../transport-report-queue.ts";

const AGENT_SOCKET_SUBPROTOCOL = "herdr-e2ee-v1";

export type AgentSocketStatus =
  | "idle"
  | "connecting"
  | "open"
  | "authenticated"
  | "reconnecting"
  | "closed"
  | "disabled"
  | "missing-auth";

type AgentSocketPayload = Parameters<WebSocket["send"]>[0];

export interface AgentSocketCallbacks {
  onOpen?: (
    event: Event,
    markAuthenticated: () => boolean,
    closeForReconnect: (immediate?: boolean) => void,
    fleetSubscribed?: (capable: boolean) => void,
  ) => void;
  onAuthenticated?: () => void;
  onMessage?: (event: MessageEvent, hostAnswered?: () => void) => void;
  onError?: (event: Event) => void;
  onClose?: (event: CloseEvent | undefined) => void;
  onDispose?: () => void;
  onIntentionalClose?: () => void;
  onReconnect?: (attempt: number) => void;
  onReconnectAttempt?: (attempt: number, delayMs: number) => void;
  onReconnectDisabled?: () => void;
  onReconnectExhausted?: () => void;
  onConnectionFailure?: (error: unknown) => void;
}

export interface UseAgentSocketOptions {
  url: string;
  token?: string | undefined;
  /** An Access session proves itself on the upgrade, so it dials with no token of its own. */
  credentialless?: boolean | undefined;
  protocols?: string | string[] | undefined;
  enabled?: boolean;
  reconnect?: boolean;
  reconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  callbacks?: AgentSocketCallbacks;
  reportTransport?: "fleet" | "terminal";
}

export interface UseAgentSocketResult {
  status: AgentSocketStatus;
  socket: WebSocket | null;
  send: (payload: AgentSocketPayload) => boolean;
  close: () => void;
  closeForReconnect: (immediate?: boolean) => void;
  reconnectNow: () => boolean;
  recoverOnWake: (checkOpenSocket: () => void) => boolean;
  markAuthenticated: () => boolean;
}

export const DEFAULT_RECONNECT_DELAY_MS = 1_000;
/** How long a socket may stay connecting before it is dropped and retried; a stalled Cloudflare upgrade never fires close. */
export const CONNECT_HANDSHAKE_TIMEOUT_MS = 8_000;
const DEFAULT_SOCKET_PROTOCOLS: string[] = [AGENT_SOCKET_SUBPROTOCOL];
const SOCKET_CONNECTING_STATE = 0;
const SOCKET_OPEN_STATE = 1;

export interface AgentSocketEnvironment {
  createSocket: (url: string, protocols?: string | string[]) => WebSocket;
  setTimeout: (callback: () => void, delayMs: number) => number;
  clearTimeout: (timerId: number) => void;
}

export interface AgentSocketControllerOptions
  extends Omit<UseAgentSocketOptions, "token"> {
  token?: string | undefined;
  onStatusChange?: (status: AgentSocketStatus) => void;
  onSocketChange?: (socket: WebSocket | null) => void;
  environment?: AgentSocketEnvironment;
  reporter?: typeof transportReporter;
  getCallbacks?: () => AgentSocketCallbacks | undefined;
}

export interface AgentSocketController {
  start: () => void;
  dispose: () => void;
  send: (payload: AgentSocketPayload) => boolean;
  close: () => void;
  closeForReconnect: (immediate?: boolean) => void;
  /** Drops a waiting or stalled connection and opens a new one now; false when the socket was closed on purpose. */
  reconnectNow: () => boolean;
  recoverOnWake: (checkOpenSocket: () => void) => boolean;
  markAuthenticated: () => boolean;
}

const browserSocketEnvironment: AgentSocketEnvironment = {
  createSocket: (url, protocols) => protocols === undefined
    ? new WebSocket(url)
    : new WebSocket(url, protocols),
  setTimeout: (callback, delayMs) => window.setTimeout(callback, delayMs),
  clearTimeout: (timerId) => window.clearTimeout(timerId),
};

export function createAgentSocketController(
  options: AgentSocketControllerOptions,
): AgentSocketController {
  const {
    url,
    token,
    credentialless,
    protocols = [AGENT_SOCKET_SUBPROTOCOL],
    enabled = true,
    reconnect = true,
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    maxReconnectAttempts = Number.POSITIVE_INFINITY,
    callbacks,
    reportTransport,
    reporter = transportReporter,
    onStatusChange = () => undefined,
    onSocketChange = () => undefined,
    environment = browserSocketEnvironment,
    getCallbacks,
  } = options;
  const report = reportTransport === undefined ? undefined
    : protectReporting(() => reporter.socket(url, reportTransport, credentialless === true));
  let reportedLoss: WebSocket | null = null;
  let disposed = false;
  let intentionalClose = false;
  let started = false;
  let currentSocket: WebSocket | null = null;
  let markCurrentSocketAuthenticated: () => boolean = () => false;
  let closeCurrentSocketForReconnect: (immediate?: boolean) => void = () => undefined;
  let reconnectTimerId: number | undefined;
  let handshakeTimerId: number | undefined;
  let reconnectAttempt = 0;
  const normalizedDelayMs = Math.max(0, reconnectDelayMs);
  const normalizedMaxAttempts = Number.isFinite(maxReconnectAttempts)
    ? Math.max(0, Math.floor(maxReconnectAttempts))
    : Number.POSITIVE_INFINITY;

  const readCallbacks = (): AgentSocketCallbacks | undefined => (
    getCallbacks === undefined ? callbacks : getCallbacks()
  );

  const setStatus = (status: AgentSocketStatus): void => {
    if (!disposed) {
      onStatusChange(status);
    }
  };

  const clearReconnectTimer = (): void => {
    if (reconnectTimerId === undefined) {
      return;
    }

    environment.clearTimeout(reconnectTimerId);
    reconnectTimerId = undefined;
  };

  const clearHandshakeTimer = (): void => {
    if (handshakeTimerId === undefined) {
      return;
    }

    environment.clearTimeout(handshakeTimerId);
    handshakeTimerId = undefined;
  };

  const scheduleReconnect = (): void => {
    if (disposed) {
      return;
    }

    if (intentionalClose) {
      setStatus("closed");
      return;
    }
    if (!reconnect) {
      setStatus("closed");
      readCallbacks()?.onReconnectDisabled?.();
      return;
    }

    const nextAttempt = reconnectAttempt + 1;
    if (nextAttempt > normalizedMaxAttempts) {
      setStatus("closed");
      readCallbacks()?.onReconnectExhausted?.();
      return;
    }

    reconnectAttempt = nextAttempt;
    setStatus("reconnecting");
    readCallbacks()?.onReconnectAttempt?.(nextAttempt, normalizedDelayMs);
    reconnectTimerId = environment.setTimeout(() => {
      reconnectTimerId = undefined;
      connect(true);
    }, normalizedDelayMs);
  };

  const recordLoss = (event?: CloseEvent): void => {
    if (intentionalClose || reportedLoss === currentSocket) return;
    reportedLoss = currentSocket;
    protectReporting(() => report?.lost(event));
  };

  const detachSocket = (event?: CloseEvent): void => {
    recordLoss(event);
    currentSocket = null;
    onSocketChange(null);
    readCallbacks()?.onClose?.(event);
  };

  const connect = (isReconnect: boolean): void => {
    clearHandshakeTimer();
    if (disposed || intentionalClose) {
      return;
    }

    setStatus(isReconnect ? "reconnecting" : "connecting");

    let nextSocket: WebSocket;
    try {
      nextSocket = environment.createSocket(url, protocols);
    } catch (error) {
      readCallbacks()?.onConnectionFailure?.(error);
      scheduleReconnect();
      return;
    }

    currentSocket = nextSocket;
    reportedLoss = null;
    onSocketChange(nextSocket);
    let authenticated = false;
    // Detaching first makes the stalled socket's late events stale, so only this path schedules the retry.
    handshakeTimerId = environment.setTimeout(() => {
      handshakeTimerId = undefined;
      if (disposed || intentionalClose || currentSocket !== nextSocket || nextSocket.readyState !== SOCKET_CONNECTING_STATE) {
        return;
      }
      detachSocket();
      nextSocket.close();
      scheduleReconnect();
    }, CONNECT_HANDSHAKE_TIMEOUT_MS);

    const markSocketAuthenticated = (): boolean => {
      if (
        disposed
        || intentionalClose
        || currentSocket !== nextSocket
        || nextSocket.readyState !== SOCKET_OPEN_STATE
        || authenticated
      ) {
        return false;
      }

      authenticated = true;
      if (reportTransport === "terminal") protectReporting(() => report?.authenticated());
      const completedReconnectAttempt = reconnectAttempt;
      reconnectAttempt = 0;
      setStatus("authenticated");
      readCallbacks()?.onAuthenticated?.();
      if (isReconnect) {
        readCallbacks()?.onReconnect?.(completedReconnectAttempt);
      }
      return true;
    };
    markCurrentSocketAuthenticated = markSocketAuthenticated;

    const closeForReconnect = (immediate = false): void => {
      if (
        disposed
        || intentionalClose
        || currentSocket !== nextSocket
      ) {
        return;
      }
      if (immediate) reconnectNow();
      else {
        recordLoss();
        nextSocket.close();
      }
    };
    closeCurrentSocketForReconnect = closeForReconnect;

    nextSocket.onopen = (event) => {
      if (
        disposed
        || intentionalClose
        || currentSocket !== nextSocket
      ) {
        return;
      }

      clearHandshakeTimer();
      setStatus("open");
      const fleetSubscribed = reportTransport === "fleet" ? (capable: boolean): void => {
        if (currentSocket === nextSocket && authenticated && !intentionalClose && reportedLoss !== nextSocket) {
          protectReporting(() => report?.subscribed(capable, (payload) => nextSocket.send(payload)));
        }
      } : undefined;
      readCallbacks()?.onOpen?.(event, markSocketAuthenticated, closeForReconnect, fleetSubscribed);
    };

    nextSocket.onmessage = (event) => {
      if (
        disposed
        || intentionalClose
        || currentSocket !== nextSocket
      ) {
        return;
      }

      readCallbacks()?.onMessage?.(event, () => {
        if (currentSocket === nextSocket && reportedLoss !== nextSocket) protectReporting(() => report?.answered());
      });
    };

    nextSocket.onerror = (event) => {
      if (
        disposed
        || intentionalClose
        || currentSocket !== nextSocket
      ) {
        return;
      }

      clearHandshakeTimer();
      readCallbacks()?.onError?.(event);
    };

    nextSocket.onclose = (event) => {
      if (disposed || currentSocket !== nextSocket) {
        return;
      }

      clearHandshakeTimer();
      detachSocket(event);
      scheduleReconnect();
    };
  };

  const start = (): void => {
    if (started || disposed) {
      return;
    }

    started = true;
    intentionalClose = false;

    if (!enabled) {
      setStatus("disabled");
      onSocketChange(null);
      return;
    }

    if (token === undefined && credentialless !== true) {
      setStatus("missing-auth");
      onSocketChange(null);
      return;
    }

    connect(false);
  };

  const dispose = (): void => {
    if (disposed) {
      return;
    }

    protectReporting(() => report?.discard());
    readCallbacks()?.onDispose?.();
    disposed = true;
    intentionalClose = true;
    markCurrentSocketAuthenticated = () => false;
    closeCurrentSocketForReconnect = () => undefined;
    clearReconnectTimer();
    clearHandshakeTimer();

    const socketToClose = currentSocket;
    currentSocket = null;
    onSocketChange(null);
    if (
      socketToClose !== null
      && (
        socketToClose.readyState === SOCKET_CONNECTING_STATE
        || socketToClose.readyState === SOCKET_OPEN_STATE
      )
    ) {
      socketToClose.close();
    }
  };

  const send = (payload: AgentSocketPayload): boolean => {
    if (currentSocket === null || currentSocket.readyState !== SOCKET_OPEN_STATE) {
      return false;
    }

    currentSocket.send(payload);
    return true;
  };

  const close = (): void => {
    if (!intentionalClose) {
      protectReporting(() => report?.discard());
      readCallbacks()?.onIntentionalClose?.();
    }
    intentionalClose = true;
    clearReconnectTimer();
    clearHandshakeTimer();

    if (currentSocket === null) {
      setStatus("closed");
      return;
    }

    setStatus("closed");
    currentSocket.close();
  };

  const closeForReconnect = (immediate = false): void => {
    closeCurrentSocketForReconnect(immediate);
  };

  // Hidden pages throttle reconnect timers, so a returning page requests the attempt itself.
  const reconnectNow = (): boolean => {
    const canConnect = enabled && (token !== undefined || credentialless === true);
    if (disposed || intentionalClose || !started || !canConnect) {
      return false;
    }
    clearReconnectTimer();
    reconnectAttempt = 0;
    const staleSocket = currentSocket;
    if (staleSocket !== null) detachSocket();
    connect(true);
    staleSocket?.close();
    return true;
  };

  const recoverOnWake = (checkOpenSocket: () => void): boolean => {
    if (disposed || intentionalClose) return false;
    const state = currentSocket?.readyState;
    if (state === SOCKET_OPEN_STATE) checkOpenSocket();
    else if (state !== SOCKET_CONNECTING_STATE) return reconnectNow();
    return false;
  };

  const markAuthenticated = (): boolean => {
    return markCurrentSocketAuthenticated();
  };

  return {
    start,
    dispose,
    send,
    close,
    closeForReconnect,
    reconnectNow,
    recoverOnWake,
    markAuthenticated,
  };
}

export function useAgentSocket(
  options: UseAgentSocketOptions,
): UseAgentSocketResult {
  const {
    url,
    token,
    credentialless,
    protocols = DEFAULT_SOCKET_PROTOCOLS,
    enabled = true,
    reconnect = true,
    reconnectDelayMs = DEFAULT_RECONNECT_DELAY_MS,
    maxReconnectAttempts = Number.POSITIVE_INFINITY,
    callbacks,
    reportTransport,
  } = options;
  const callbacksRef = useRef<AgentSocketCallbacks | undefined>(callbacks);
  const controllerRef = useRef<AgentSocketController | null>(null);
  const [status, setStatus] = useState<AgentSocketStatus>(
    !enabled ? "disabled" : token === undefined && credentialless !== true ? "missing-auth" : "idle",
  );
  const [socket, setSocket] = useState<WebSocket | null>(null);

  useEffect(() => {
    callbacksRef.current = callbacks;
  }, [callbacks]);

  useEffect(() => {
    const controller = createAgentSocketController({
      url,
      token,
      credentialless,
      protocols,
      enabled,
      reconnect,
      reconnectDelayMs,
      maxReconnectAttempts,
      ...(reportTransport === undefined ? {} : { reportTransport }),
      onStatusChange: setStatus,
      onSocketChange: setSocket,
      getCallbacks: () => callbacksRef.current,
    });
    controllerRef.current = controller;
    controller.start();

    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, [
    credentialless,
    enabled,
    maxReconnectAttempts,
    protocols,
    reconnect,
    reconnectDelayMs,
    reportTransport,
    token,
    url,
  ]);

  const send = useCallback((payload: AgentSocketPayload): boolean => {
    return controllerRef.current?.send(payload) ?? false;
  }, []);

  const close = useCallback((): void => {
    controllerRef.current?.close();
  }, []);

  const closeForReconnect = useCallback((immediate = false): void => {
    controllerRef.current?.closeForReconnect(immediate);
  }, []);

  const reconnectNow = useCallback((): boolean => (
    controllerRef.current?.reconnectNow() ?? false
  ), []);

  const recoverOnWake = useCallback((checkOpenSocket: () => void): boolean => (
    controllerRef.current?.recoverOnWake(checkOpenSocket) ?? false
  ), []);

  const markAuthenticated = useCallback((): boolean => (
    controllerRef.current?.markAuthenticated() ?? false
  ), []);

  return { status, socket, send, close, closeForReconnect, reconnectNow, recoverOnWake, markAuthenticated };
}
