import {
  PROMPT_ATTACHMENTS_CAPABILITY,
  JOIN_REQUESTS_CAPABILITY,
  UPDATE_NOTICE_CAPABILITY,
  LOCAL_SIGN_IN_LIST_CAPABILITY,
  JOIN_ANSWER_CAPABILITY,
  JOIN_ANSWER_ROLE_CAPABILITY,
  GEMINI_KIND_CAPABILITY,
  LEASE_RENEW_CAPABILITY,
  isMissingOperatorEmailHealth,
  parseServerMessage,
  projectAgentReportBrowserMessage,
  type ErrorMessage,
  type HelloAckMessage,
  type HelloMessage,
  type ServerMessage as SidecarMessage,
} from "@cairn/contract";
import {
  CLIENT_HELLO_TIMEOUT_MILLISECONDS,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  SIDECAR_HEALTHZ_PATH,
  TRANSPORT_DROP_CAPABILITY,
} from "@cairn/contract/protocol";

let nextRequestNumber = 1;
type ClientHelloTimerId = number;

export type ClientHelloFailureType =
  | "credential-refusal"
  /** Cloudflare Access refused the assertion; a passphrase cannot answer it. */
  | "access-refusal"
  | "version-mismatch"
  | "malformed-ack"
  | "parse-failed"
  | "send-failure"
  | "timeout"
  | "subscribe-failure"
  | "server-refusal"
  | "transport-failed";

/** Both mean the sidecar declined this session's credential, so both route the operator to sign in. */
export function isUnauthenticatedFailure(failureType: ClientHelloFailureType): boolean {
  return failureType === "credential-refusal" || failureType === "access-refusal";
}

export function isNamedHelloRefusal(failureType: ClientHelloFailureType): boolean {
  return isUnauthenticatedFailure(failureType)
    || failureType === "version-mismatch"
    || failureType === "server-refusal";
}

const OPAQUE_PRE_HELLO_FAILURE_LIMIT = 3;
export const OPAQUE_UPGRADE_REFUSAL_MESSAGE = (failureCount: number): string => (
  `The connection was refused ${failureCount} times. Check the token.`
);

const SIDECAR_REACHABILITY_TIMEOUT_MS = 5_000;

export type SidecarReachability = "reachable" | "unreachable" | "sign-in-expired";

type ReachabilityFetch = (input: string, init: RequestInit) => Promise<Response>;

export type SidecarHealthStatus = number | "no-answer";

/** The browser hides upgrade status. Only a same-origin Access probe can identify expiry. */
export async function probeSidecarReachability(
  socketUrl: string,
  pageOrigin: string | undefined = globalThis.location?.origin,
  fetchResource: ReachabilityFetch = (input, init) => globalThis.fetch(input, init),
  accessSession = false,
  sessionSignal?: AbortSignal,
): Promise<{ reading: SidecarReachability; status: SidecarHealthStatus }> {
  let status: SidecarHealthStatus = "no-answer";
  const controller = new AbortController();
  const signal = sessionSignal === undefined ? controller.signal : AbortSignal.any([controller.signal, sessionSignal]);
  if (signal.aborted) return { reading: "unreachable", status };
  const deadline = setTimeout(() => controller.abort(), SIDECAR_REACHABILITY_TIMEOUT_MS);
  let onAbort: (() => void) | undefined;
  const expired = new Promise<SidecarReachability>((resolve) => {
    onAbort = () => resolve("unreachable");
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const read = async (): Promise<SidecarReachability> => {
    try {
      const healthUrl = new URL(SIDECAR_HEALTHZ_PATH, new URL(socketUrl, pageOrigin));
      healthUrl.protocol = healthUrl.protocol === "wss:" || healthUrl.protocol === "https:" ? "https:" : "http:";
      const sameOrigin = healthUrl.origin === pageOrigin;
      const response = await fetchResource(healthUrl.toString(), {
        cache: "no-store",
        signal,
        ...(sameOrigin
          ? {
            credentials: "same-origin",
            redirect: "manual",
            ...(accessSession ? { headers: { "X-Requested-With": "XMLHttpRequest" } } : {}),
          }
          : { mode: "no-cors" }),
      });
      if (signal.aborted) return "unreachable";
      status = response.status;
      if (sameOrigin && accessSession && (response.type === "opaqueredirect" || response.status === 401)) {
        return "sign-in-expired";
      }
      if (!sameOrigin || response.type === "opaqueredirect") return "reachable";
      return response.ok || await isMissingOperatorEmailHealth(response) ? "reachable" : "unreachable";
    } catch {
      return "unreachable";
    }
  };
  try {
    return { reading: await Promise.race([read(), expired]), status };
  } finally {
    clearTimeout(deadline);
    if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
  }
}

export interface OpaquePreHelloGate {
  /** True means refusal was reported, so the caller must stop handling this failure. */
  readonly recordOpaqueFailure: () => boolean;
  readonly reset: () => void;
  readonly authenticated: () => void;
}

export function createSignInExpiryGuard(onChange: (expired: boolean) => void) {
  let helloGeneration = 0;
  return {
    helloGeneration: () => helloGeneration,
    authenticated: () => {
      helloGeneration += 1;
      onChange(false);
    },
    expired: () => onChange(true),
  };
}

export type SignInExpiryGuard = ReturnType<typeof createSignInExpiryGuard>;

/** Only a threshold probe can report expiry or arm credential refusal. */
export function createOpaquePreHelloGate(options: {
  readonly probe: () => Promise<SidecarReachability>;
  readonly onRefused: (failureCount: number) => void;
  readonly signInExpiry?: SignInExpiryGuard | undefined;
}): OpaquePreHelloGate {
  const session = options.signInExpiry;
  let generation = 0;
  let helloGeneration = session?.helloGeneration();
  let failureCount = 0;
  let probing = false;
  let refusalArmed = false;
  const reset = (): void => {
    generation += 1;
    helloGeneration = session?.helloGeneration();
    failureCount = 0;
    refusalArmed = false;
  };
  return {
    recordOpaqueFailure: () => {
      if (helloGeneration !== session?.helloGeneration()) reset();
      if (refusalArmed) {
        refusalArmed = false;
        const refusalCount = failureCount + 1;
        failureCount = 0;
        options.onRefused(refusalCount);
        return true;
      }
      failureCount += 1;
      if (!probing && failureCount >= OPAQUE_PRE_HELLO_FAILURE_LIMIT) {
        probing = true;
        const startedIn = generation;
        const startedAfterHello = helloGeneration;
        void options.probe().catch((): SidecarReachability => "unreachable").then((reading) => {
          probing = false;
          if (startedIn !== generation || startedAfterHello !== session?.helloGeneration()) return;
          refusalArmed = reading === "reachable";
          if (!refusalArmed) failureCount = 0;
          if (reading === "sign-in-expired") session?.expired();
        });
      }
      return false;
    },
    reset,
    authenticated: () => {
      session?.authenticated();
      reset();
    },
  };
}

export interface ProtocolVersionRange {
  readonly min: number;
  readonly max: number;
}

export interface ClientHelloFailure {
  readonly type: ClientHelloFailureType;
  readonly error: Error;
  readonly protocolVersion?: number;
  readonly clientVersions?: ProtocolVersionRange;
  readonly advertisedVersions?: ProtocolVersionRange;
  readonly serverError?: {
    readonly requestId?: string;
    readonly code: ErrorMessage["code"];
    readonly message: string;
  };
}

export interface ClientHelloExchangeOptions {
  /** The bearer secret this tab was issued before; the sidecar keeps the identity behind it. */
  resumeToken?: string | undefined;
  reportTransportDrops?: boolean;
  send: (payload: string) => boolean;
  markAuthenticated: () => boolean;
  onAuthenticated: (
    send: (payload: string) => boolean,
    acknowledgement: HelloAckMessage,
  ) => boolean;
  closeForReconnect: () => void;
  onFailure?: (failure: ClientHelloFailure) => void;
  setTimeout?: (callback: () => void, delayMs: number) => ClientHelloTimerId;
  clearTimeout?: (timerId: ClientHelloTimerId) => void;
}

export interface ClientHelloExchange {
  start: () => boolean;
  handleMessage: (message: SidecarMessage) => boolean;
  fail: (failure: ClientHelloFailure) => boolean;
  cancel: () => void;
}

type ClientHelloFailureHandler = (failure: ClientHelloFailure) => void;

function failForHelloError(
  message: Extract<SidecarMessage, { type: "error" }>,
  fail: ClientHelloFailureHandler,
): void {
  const failureType: Extract<ClientHelloFailureType, "credential-refusal" | "access-refusal" | "version-mismatch" | "server-refusal"> = message.code === "unauthorized"
    ? "credential-refusal"
    : message.code === "access-assertion-invalid"
      ? "access-refusal"
      : message.code === "version-mismatch"
        ? "version-mismatch"
        : "server-refusal";
  fail({
    type: failureType,
    error: new Error(isUnauthenticatedFailure(failureType)
      ? `The sidecar refused this sign-in (${message.code}).`
      : `Sidecar hello refused: ${message.code}: ${message.message}`),
    ...(failureType === "server-refusal"
      ? {
          serverError: {
            ...(message.requestId === undefined ? {} : { requestId: message.requestId }),
            code: message.code,
            message: message.message,
          },
        }
      : {}),
    ...(failureType === "version-mismatch"
      ? {
          clientVersions: {
            min: PROTOCOL_VERSION_MIN,
            max: PROTOCOL_VERSION_MAX,
          },
          ...(message.supportedVersions === undefined
            ? {}
            : { advertisedVersions: message.supportedVersions }),
        }
      : {}),
  });
}

function validateHelloAcknowledgement(
  message: SidecarMessage,
  helloRequestId: string,
  fail: ClientHelloFailureHandler,
): message is Extract<SidecarMessage, { type: "hello.ack" }> {
  if (message.type !== "hello.ack") {
    fail({
      type: "malformed-ack",
      error: new Error(`Expected hello.ack, received ${message.type}`),
    });
    return false;
  }
  if (message.requestId !== helloRequestId) {
    fail({
      type: "malformed-ack",
      error: new Error("Sidecar hello acknowledgement did not match the request"),
    });
    return false;
  }
  if (!isValidHelloAcknowledgement(message)) {
    fail({
      type: "version-mismatch",
      error: new Error("Sidecar hello acknowledgement selected an invalid protocol version"),
      protocolVersion: message.protocolVersion,
      clientVersions: {
        min: PROTOCOL_VERSION_MIN,
        max: PROTOCOL_VERSION_MAX,
      },
      advertisedVersions: message.protocolVersions,
    });
    return false;
  }
  return true;
}

function markHelloAuthenticated(
  options: ClientHelloExchangeOptions,
  fail: ClientHelloFailureHandler,
): boolean {
  let markedAuthenticated = false;
  try {
    markedAuthenticated = options.markAuthenticated();
  } catch (error: unknown) {
    fail({
      type: "malformed-ack",
      error: asError(error),
    });
    return false;
  }
  if (!markedAuthenticated) {
    fail({
      type: "malformed-ack",
      error: new Error("Sidecar socket could not be marked authenticated"),
    });
    return false;
  }
  return true;
}

function completeAuthenticatedSetup(
  options: ClientHelloExchangeOptions,
  fail: ClientHelloFailureHandler,
  acknowledgement: HelloAckMessage,
): void {
  try {
    if (!options.onAuthenticated(options.send, acknowledgement)) {
      fail({
        type: "subscribe-failure",
        error: new Error("Unable to complete authenticated sidecar setup"),
      });
    }
  } catch (error: unknown) {
    fail({
      type: "subscribe-failure",
      error: asError(error),
    });
  }
}

export function createClientHelloExchange(
  options: ClientHelloExchangeOptions,
): ClientHelloExchange {
  const helloRequestId = nextRequestId("hello");
  let started = false;
  let authenticated = false;
  let failed = false;
  let timeoutId: ClientHelloTimerId | undefined;

  const scheduleTimeout = options.setTimeout ?? ((callback: () => void, delayMs: number): ClientHelloTimerId => (
    Number(globalThis.setTimeout(callback, delayMs))
  ));
  const cancelTimeout = options.clearTimeout ?? ((timerId: ClientHelloTimerId): void => {
    globalThis.clearTimeout(timerId);
  });

  const clearHandshakeTimeout = (): void => {
    if (timeoutId === undefined) {
      return;
    }
    cancelTimeout(timeoutId);
    timeoutId = undefined;
  };

  const fail = (failure: ClientHelloFailure): void => {
    if (failed) {
      return;
    }
    failed = true;
    clearHandshakeTimeout();
    try {
      options.onFailure?.(failure);
    } finally {
      options.closeForReconnect();
    }
  };

  const cancel = (): void => {
    failed = true;
    clearHandshakeTimeout();
  };

  return {
    start: (): boolean => {
      if (started || failed) {
        return false;
      }
      started = true;
      const hello: HelloMessage = {
        type: "hello",
        requestId: helloRequestId,
        protocolVersions: {
          min: PROTOCOL_VERSION_MIN,
          max: PROTOCOL_VERSION_MAX,
        },
        capabilities: [PROMPT_ATTACHMENTS_CAPABILITY, JOIN_REQUESTS_CAPABILITY, JOIN_ANSWER_CAPABILITY, JOIN_ANSWER_ROLE_CAPABILITY, GEMINI_KIND_CAPABILITY, LEASE_RENEW_CAPABILITY, UPDATE_NOTICE_CAPABILITY, LOCAL_SIGN_IN_LIST_CAPABILITY, ...(options.reportTransportDrops ? [TRANSPORT_DROP_CAPABILITY] : [])],
        ...(options.resumeToken === undefined ? {} : { resumeToken: options.resumeToken }),
      };
      try {
        if (!options.send(JSON.stringify(hello))) {
          fail({
            type: "send-failure",
            error: new Error("Unable to send the sidecar hello"),
          });
          return false;
        }
      } catch (error: unknown) {
        fail({
          type: "send-failure",
          error: asError(error),
        });
        return false;
      }
      timeoutId = scheduleTimeout(() => {
        fail({
          type: "timeout",
          error: new Error(
            `Sidecar hello timed out after ${CLIENT_HELLO_TIMEOUT_MILLISECONDS} milliseconds`,
          ),
        });
      }, CLIENT_HELLO_TIMEOUT_MILLISECONDS);
      return true;
    },
    handleMessage: (message: SidecarMessage): boolean => {
      if (!started || failed || authenticated) {
        return false;
      }
      clearHandshakeTimeout();
      if (message.type === "error") {
        failForHelloError(message, fail);
        return true;
      }
      if (!validateHelloAcknowledgement(message, helloRequestId, fail)) {
        return true;
      }
      if (!markHelloAuthenticated(options, fail)) {
        return true;
      }
      authenticated = true;
      completeAuthenticatedSetup(options, fail, message);
      return true;
    },
    fail: (failure: ClientHelloFailure): boolean => {
      if (!started || failed || authenticated) {
        return false;
      }
      fail(failure);
      return true;
    },
    cancel,
  };
}

export function decodeServerMessageFrame(data: unknown): unknown {
  if (typeof data !== "string") {
    throw new Error("Sidecar messages must arrive as text frames");
  }
  return JSON.parse(data) as unknown;
}

export function parseDecodedServerMessageFrame(frame: unknown, version?: number): SidecarMessage {
  return parseServerMessage(projectAgentReportBrowserMessage(frame, version));
}

export function parseServerMessageFrame(data: unknown, version?: number): SidecarMessage {
  return parseDecodedServerMessageFrame(decodeServerMessageFrame(data), version);
}

/** A prompt's request ID is also its delivery ID, which the agent's record keeps, so no two tabs may share one. */
export function createPromptRequestId(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export function createClientRequestId(prefix: string): string {
  return nextRequestId(prefix);
}

export function classifyClientHelloTransportFailure(error: unknown): ClientHelloFailure {
  const errorValue = isOpaqueTransportFailure(error)
    ? new Error(describeSocketEvent(error))
    : asError(error);
  return {
    type: isAuthenticationUpgradeFailure(errorValue) ? "credential-refusal" : "transport-failed",
    error: errorValue,
  };
}

export function isOpaqueTransportFailure(error: unknown): error is Event {
  return typeof Event !== "undefined" && error instanceof Event;
}

// A browser socket event stringifies to "[object Event]"; only a close event carries a code and reason.
function describeSocketEvent(event: Event): string {
  const closeDetail = event as Event & { readonly code?: unknown; readonly reason?: unknown };
  if (typeof closeDetail.code === "number") {
    const reasonText = typeof closeDetail.reason === "string" && closeDetail.reason !== ""
      ? `: ${closeDetail.reason}`
      : "";
    return `closed ${String(closeDetail.code)}${reasonText}`;
  }
  return event.type === "close" ? "socket closed" : "socket error";
}

function isValidHelloAcknowledgement(
  message: Extract<SidecarMessage, { type: "hello.ack" }>,
): boolean {
  return message.protocolVersion >= PROTOCOL_VERSION_MIN
    && message.protocolVersion <= PROTOCOL_VERSION_MAX
    && message.protocolVersion >= message.protocolVersions.min
    && message.protocolVersion <= message.protocolVersions.max;
}

function nextRequestId(prefix: string): string {
  const requestNumber = nextRequestNumber;
  nextRequestNumber += 1;
  return `web-${prefix}-${requestNumber}`;
}

function isAuthenticationUpgradeFailure(error: Error): boolean {
  const errorWithStatus = error as Error & {
    readonly status?: unknown;
    readonly statusCode?: unknown;
  };
  if (errorWithStatus.status === 401 || errorWithStatus.status === 403) {
    return true;
  }
  if (errorWithStatus.statusCode === 401 || errorWithStatus.statusCode === 403) {
    return true;
  }
  return /(?:unexpected server response|http(?: status)?)[^0-9]*(?:401|403)\b/iu.test(error.message);
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
