import { useCallback, useMemo, useRef } from "react";
import {
  type ClientMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import {
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
} from "@cairn/contract/protocol";

import {
  OPAQUE_UPGRADE_REFUSAL_MESSAGE,
  classifyClientHelloTransportFailure,
  createClientHelloExchange,
  createOpaquePreHelloGate,
  isOpaqueTransportFailure,
  isUnauthenticatedFailure,
  isNamedHelloRefusal,
  decodeServerMessageFrame,
  parseDecodedServerMessageFrame,
  probeSidecarReachability,
  type ClientHelloFailure,
  type OpaquePreHelloGate,
  type SidecarReachability,
  type ProtocolVersionRange as SharedProtocolVersionRange,
  type SignInExpiryGuard,
} from "../hello.ts";
import { readResumeToken } from "../ownerIdentity.ts";
import { isTransportReportReply } from "../transport-report-queue.ts";
import { createSidecarSocketProtocols } from "../sidecar.ts";

import {
  useAgentSocket,
  type AgentSocketCallbacks,
  type AgentSocketStatus,
  type UseAgentSocketOptions,
} from "./useAgentSocket.ts";

type ProtocolVersionRange = SharedProtocolVersionRange;

export type SidecarSocketFailure =
  | { readonly type: "hello-send-failed" }
  | { readonly type: "parse-failed" }
  | { readonly type: "ack-mismatch" }
  | {
      readonly type: "version-mismatch";
      readonly protocolVersion: number;
      readonly clientVersions: ProtocolVersionRange;
      readonly advertisedVersions: ProtocolVersionRange;
    }
  | {
      readonly type: "server-error";
      readonly requestId?: string;
      readonly code: ErrorMessage["code"];
      readonly message: string;
    }
  | { readonly type: "transport-failed" }
  | { readonly type: "reconnect-disabled" }
  | { readonly type: "reconnect-exhausted" };

export interface UseSidecarSocketOptions
  extends Omit<UseAgentSocketOptions, "callbacks"> {
  readonly onOpen?: () => void;
  readonly onAuthenticated?: () => void;
  readonly onFailure?: (failure: SidecarSocketFailure) => void;
  readonly onMessage?: (message: ServerMessage) => void;
  /** Called with the attempt number each time the socket schedules another try after a failure. */
  readonly onReconnectAttempt?: (attempt: number) => void;
  readonly signInExpiry?: SignInExpiryGuard | undefined;
  readonly localSignIn?: string | undefined;
  readonly checkSignIn?: (() => Promise<SidecarReachability>) | undefined;
}

export interface UseSidecarSocketResult {
  readonly status: AgentSocketStatus;
  readonly send: (message: ClientMessage) => boolean;
  readonly closeForReconnect: () => void;
  readonly reconnectNow: () => boolean;
  readonly recoverOnWake: (checkOpenSocket: () => void) => boolean;
}

function terminalFailureForHelloFailure(
  failure: ClientHelloFailure,
): SidecarSocketFailure {
  switch (failure.type) {
    case "credential-refusal":
    case "access-refusal":
      return { type: "transport-failed" };
    case "version-mismatch": {
      const clientVersions = failure.clientVersions ?? {
        min: PROTOCOL_VERSION_MIN,
        max: PROTOCOL_VERSION_MAX,
      };
      return {
        type: "version-mismatch",
        protocolVersion: failure.protocolVersion ?? PROTOCOL_VERSION_MAX,
        clientVersions,
        advertisedVersions: failure.advertisedVersions ?? clientVersions,
      };
    }
    case "malformed-ack":
      return { type: "ack-mismatch" };
    case "parse-failed":
      return { type: "parse-failed" };
    case "send-failure":
      return { type: "hello-send-failed" };
    case "server-refusal":
      return {
        type: "server-error",
        ...(failure.serverError?.requestId === undefined
          ? {}
          : { requestId: failure.serverError.requestId }),
        code: failure.serverError?.code ?? "internal",
        message: failure.serverError?.message ?? failure.error.message,
      };
    case "subscribe-failure":
    case "timeout":
    case "transport-failed":
      return { type: "transport-failed" };
  }
}

function terminalServerErrorFailure(message: ErrorMessage): SidecarSocketFailure {
  return {
    type: "server-error",
    ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
    code: message.code,
    message: message.message,
  };
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export function useSidecarSocket(
  options: UseSidecarSocketOptions,
): UseSidecarSocketResult {
  const {
    onOpen,
    onAuthenticated,
    onFailure,
    onMessage,
    onReconnectAttempt,
    signInExpiry,
    localSignIn,
    checkSignIn,
    ...agentSocketOptions
  } = options;
  const helloExchangeRef = useRef<ReturnType<typeof createClientHelloExchange> | null>(null);
  const currentSocketIdentityRef = useRef<EventTarget | null>(null);
  const authenticatedSocketRef = useRef(false);
  const opaquePreHelloGateRef = useRef<OpaquePreHelloGate | null>(null);
  const socketUrlRef = useRef(agentSocketOptions.url);
  socketUrlRef.current = agentSocketOptions.url;
  const checkSignInRef = useRef(checkSignIn);
  checkSignInRef.current = checkSignIn;
  const socketSendRef = useRef<(payload: string) => boolean>(() => false);
  const closeForReconnectRef = useRef<() => void>(() => undefined);
  const negotiatedVersionRef = useRef<number | undefined>(undefined);
  const closeSocketRef = useRef<() => void>(() => undefined);
  const onOpenRef = useRef(onOpen);
  onOpenRef.current = onOpen;
  const onAuthenticatedRef = useRef(onAuthenticated);
  const onFailureRef = useRef(onFailure);
  const onMessageRef = useRef(onMessage);
  const onReconnectAttemptRef = useRef(onReconnectAttempt);
  onReconnectAttemptRef.current = onReconnectAttempt;
  onAuthenticatedRef.current = onAuthenticated;
  onFailureRef.current = onFailure;
  onMessageRef.current = onMessage;

  const reportFailure = useCallback((failure: SidecarSocketFailure): void => {
    onFailureRef.current?.(failure);
  }, []);

  opaquePreHelloGateRef.current ??= createOpaquePreHelloGate({
    probe: async () => checkSignInRef.current?.() ?? (await probeSidecarReachability(socketUrlRef.current, undefined, undefined, signInExpiry !== undefined)).reading,
    signInExpiry,
    onRefused: (failureCount) => {
      reportFailure({
        type: "server-error",
        code: "unauthorized",
        message: OPAQUE_UPGRADE_REFUSAL_MESSAGE(failureCount),
      });
      closeSocketRef.current();
    },
  });
  const opaquePreHelloGate = opaquePreHelloGateRef.current;

  const cancelCurrentHelloExchange = useCallback((): void => {
    const currentExchange = helloExchangeRef.current;
    helloExchangeRef.current = null;
    currentSocketIdentityRef.current = null;
    authenticatedSocketRef.current = false;
    negotiatedVersionRef.current = undefined;
    currentExchange?.cancel();
  }, []);

  const reportHelloFailure = useCallback((failure: ClientHelloFailure): void => {
    if (isNamedHelloRefusal(failure.type)) opaquePreHelloGate.reset();
    reportFailure(terminalFailureForHelloFailure(failure));
    if (isUnauthenticatedFailure(failure.type) || failure.type === "version-mismatch") {
      closeSocketRef.current();
    }
  }, [opaquePreHelloGate, reportFailure]);

  const handleOpen = useCallback((
    openEvent: Event,
    markAuthenticated: () => boolean,
    closeForReconnect: () => void,
  ): void => {
    cancelCurrentHelloExchange();
    onOpenRef.current?.();
    const socketIdentity = openEvent.currentTarget ?? openEvent.target;
    currentSocketIdentityRef.current = socketIdentity;
    closeForReconnectRef.current = closeForReconnect;
    const storedResumeToken = readResumeToken();
    const currentExchange = createClientHelloExchange({
      // Read at hello time, not at mount: the feed socket may only have stored it a moment ago.
      ...(storedResumeToken === undefined ? {} : { resumeToken: storedResumeToken }),
      send: (payload) => socketSendRef.current(payload),
      markAuthenticated,
      onAuthenticated: (_send, acknowledgement) => {
        negotiatedVersionRef.current = acknowledgement.protocolVersion;
        return true;
      },
      closeForReconnect,
      onFailure: (failure) => {
        if (
          helloExchangeRef.current !== currentExchange
          || currentSocketIdentityRef.current !== socketIdentity
        ) {
          return;
        }
        reportHelloFailure(failure);
      },
    });
    helloExchangeRef.current = currentExchange;
    currentExchange.start();
  }, [cancelCurrentHelloExchange, reportHelloFailure]);

  const handleAuthenticated = useCallback((): void => {
    authenticatedSocketRef.current = true;
    opaquePreHelloGate.authenticated();
    onAuthenticatedRef.current?.();
  }, [opaquePreHelloGate]);

  const handleClose = useCallback((): void => {
    cancelCurrentHelloExchange();
  }, [cancelCurrentHelloExchange]);

  const handleMessage = useCallback((messageEvent: MessageEvent, hostAnswered?: () => void): void => {
    let message: ServerMessage;
    try {
      const frame = decodeServerMessageFrame(messageEvent.data);
      if (isTransportReportReply(frame)) return;
      message = parseDecodedServerMessageFrame(frame, negotiatedVersionRef.current);
    } catch (error: unknown) {
      const parseFailure: ClientHelloFailure = {
        type: "parse-failed",
        error: asError(error),
      };
      const exchange = helloExchangeRef.current;
      if (exchange === null) {
        reportHelloFailure(parseFailure);
        closeForReconnectRef.current();
        return;
      }
      if (exchange.fail(parseFailure)) {
        return;
      }
      reportHelloFailure(parseFailure);
      closeForReconnectRef.current();
      return;
    }

    if ("requestId" in message && message.requestId !== undefined) hostAnswered?.();
    const exchange = helloExchangeRef.current;
    if (exchange === null) {
      reportFailure({
        type: "ack-mismatch",
      });
      closeForReconnectRef.current();
      return;
    }
    if (exchange.handleMessage(message)) {
      return;
    }
    if (message.type === "error") {
      reportFailure(terminalServerErrorFailure(message));
      return;
    }
    onMessageRef.current?.(message);
  }, [reportFailure, reportHelloFailure]);

  const handleTransportFailure = useCallback((error: unknown): void => {
    const failure = classifyClientHelloTransportFailure(error);
    if (!authenticatedSocketRef.current) {
      if (failure.type === "transport-failed" && isOpaqueTransportFailure(error)) {
        if (opaquePreHelloGate.recordOpaqueFailure()) {
          return;
        }
      } else {
        opaquePreHelloGate.reset();
      }
    }
    const exchange = helloExchangeRef.current;
    if (exchange !== null && exchange.fail(failure)) {
      return;
    }
    reportHelloFailure(failure);
  }, [opaquePreHelloGate, reportHelloFailure]);

  const handleReconnectDisabled = useCallback((): void => {
    reportFailure({ type: "reconnect-disabled" });
  }, [reportFailure]);

  const handleReconnectExhausted = useCallback((): void => {
    reportFailure({ type: "reconnect-exhausted" });
  }, [reportFailure]);

  const socketProtocols = useMemo(
    () => createSidecarSocketProtocols(agentSocketOptions.token, localSignIn),
    [agentSocketOptions.token, localSignIn],
  );

  const callbacks: AgentSocketCallbacks = {
    onOpen: handleOpen,
    onAuthenticated: handleAuthenticated,
    onMessage: handleMessage,
    onError: handleTransportFailure,
    onConnectionFailure: handleTransportFailure,
    onClose: handleClose,
    onDispose: opaquePreHelloGate.reset,
    onIntentionalClose: opaquePreHelloGate.reset,
    onReconnectAttempt: (attempt) => onReconnectAttemptRef.current?.(attempt),
    onReconnectDisabled: handleReconnectDisabled,
    onReconnectExhausted: handleReconnectExhausted,
  };
  const socketOptions: UseAgentSocketOptions = {
    ...agentSocketOptions,
    protocols: socketProtocols,
    reportTransport: "terminal",
    callbacks,
  };
  const {
    status: socketStatus,
    send: socketSend,
    close: socketClose,
    closeForReconnect: socketCloseForReconnect,
    reconnectNow: socketReconnectNow,
    recoverOnWake,
  } = useAgentSocket(socketOptions);
  socketSendRef.current = socketSend;
  const closeSocket = useCallback((): void => {
    cancelCurrentHelloExchange();
    socketClose();
  }, [cancelCurrentHelloExchange, socketClose]);
  closeSocketRef.current = closeSocket;

  const send = useCallback((message: ClientMessage): boolean => {
    return socketSendRef.current(JSON.stringify(message));
  }, []);
  const closeForReconnect = useCallback((): void => {
    socketCloseForReconnect();
  }, [socketCloseForReconnect]);

  return {
    status: socketStatus,
    send,
    closeForReconnect,
    reconnectNow: socketReconnectNow,
    recoverOnWake,
  };
}
