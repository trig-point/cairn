import {
  helloAckSchema,
  helloSchema,
  isUsageMessageType,
  serverMessageSchema,
  USAGE_REQUEST_DEADLINE_MS,
  usageRequestId,
  wireMessageSchemas,
  type ErrorMessage,
  type HelloAckMessage,
  type HelloMessage,
} from "@cairn/contract";
import { randomUUID } from "node:crypto";
import type WebSocket from "ws";
import type { RawData } from "ws";
import {
  negotiateVersion,
  type ProtocolVersionRange,
  VersionMismatchError,
} from "./protocol.ts";

const PROTOCOL_VIOLATION_CLOSE_CODE = 1002;
const VERSION_MISMATCH_CLOSE_CODE = 1000;
const INTERNAL_ERROR_CLOSE_CODE = 1011;

export type ServerHelloOptions = Readonly<{
  protocolVersions: ProtocolVersionRange;
  capabilities: readonly string[];
  capabilitiesForHello?: (hello: HelloMessage, version: number) => readonly string[];
  timeoutMilliseconds: number;
  nodeId?: string | undefined;
  usageConnectionCurrent?: () => boolean;
  /**
   * Decides the identity this connection carries, given whatever resume token the client
   * presented. It keeps the identity behind a token the sidecar can still place and mints a fresh
   * one otherwise, so an unknown or long-departed token arrives as a new visitor rather than a
   * refusal. Left out, every connection gets a fresh id and no token, which is what a sidecar with
   * no identity registry wants.
   */
  resolveIdentity?: (presentedResumeToken: string | undefined) => HelloIdentity;
  /**
   * An identity the connection already proved, which overrides any resume token the client
   * presents. A Cloudflare Access session re-presents its assertion on every upgrade, so it needs
   * no resume token and must not take one from the registry keyed on the id it shares.
   */
  identity?: HelloIdentity;
}>;

export type HelloIdentity = Readonly<{
  ownerId: string;
  resumeToken?: string | undefined;
}>;

export type ClientHelloOptions = ServerHelloOptions &
  Readonly<{
    requestId: string;
    resumeToken?: string | undefined;
  }>;

export type HelloResult = Readonly<{
  version: number;
  peerCapabilities: readonly string[];
  /** Minted by the server side of this handshake; both sides read it off the same acknowledgement. */
  ownerId: string;
  /** The bearer secret that resumes this identity, absent when the server issues none. */
  resumeToken?: string | undefined;
}>;

function cleanupHelloSocket(
  socket: WebSocket,
  timeout: ReturnType<typeof setTimeout>,
  handleMessage: (data: RawData, isBinary: boolean) => void,
  handleClose: () => void,
  handleError: (error: Error) => void,
): void {
  clearTimeout(timeout);
  socket.off("message", handleMessage);
  socket.off("close", handleClose);
  socket.off("error", handleError);
}

export async function runServerHello(
  socket: WebSocket,
  options: ServerHelloOptions,
): Promise<HelloResult> {
  assertValidTimeout(options.timeoutMilliseconds);
  return await new Promise<HelloResult>((resolve, reject) => {
    let settled = false;
    const reserveOutcome = (): boolean => {
      if (settled) {
        return false;
      }
      settled = true;
      cleanupHelloSocket(socket, timeout, handleMessage, handleClose, handleError);
      return true;
    };
    const rejectOnce = (error: Error): void => {
      if (!reserveOutcome()) {
        return;
      }
      reject(error);
    };
    const refuse = async (
      errorFrame: ErrorMessage,
      closeCode: number,
      error: Error,
      canReply?: () => boolean,
    ): Promise<void> => {
      if (!reserveOutcome()) {
        return;
      }
      let sendFailure: Error | undefined;
      try {
        if (canReply?.() !== false) await sendFrame(socket, errorFrame);
      } catch (sendError: unknown) {
        sendFailure = asError(sendError);
      } finally {
        socket.close(
          sendFailure === undefined ? closeCode : INTERNAL_ERROR_CLOSE_CODE,
          sendFailure === undefined ? errorFrame.code : "hello-error-send-failed",
        );
      }
      reject(sendFailure ?? error);
    };
    const acceptHello = async ({ hello, negotiation }: ServerFirstFrame): Promise<void> => {
      if (!negotiation.ok) {
        const mismatchError = new VersionMismatchError(
          hello.protocolVersions,
          options.protocolVersions,
        );
        await refuse(
          versionMismatchFrame(hello, options.protocolVersions, mismatchError.message),
          VERSION_MISMATCH_CLOSE_CODE,
          mismatchError,
        );
        return;
      }
      if (!reserveOutcome()) {
        return;
      }
      const identity = options.identity
        ?? (options.resolveIdentity === undefined
          ? { ownerId: randomUUID(), resumeToken: undefined }
          : options.resolveIdentity(hello.resumeToken));
      const capabilities = options.capabilitiesForHello?.(hello, negotiation.version) ?? options.capabilities;
      const acknowledgement: HelloAckMessage = {
        type: "hello.ack",
        requestId: hello.requestId,
        protocolVersion: negotiation.version,
        protocolVersions: options.protocolVersions,
        capabilities: [...capabilities],
        ...(options.nodeId === undefined ? {} : { nodeId: options.nodeId }),
        ownerId: identity.ownerId,
        ...(identity.resumeToken === undefined ? {} : { resumeToken: identity.resumeToken }),
      };
      let sendFailure: Error | undefined;
      try {
        await sendFrame(socket, acknowledgement);
      } catch (sendError: unknown) {
        sendFailure = asError(sendError);
      } finally {
        if (sendFailure !== undefined) {
          socket.close(INTERNAL_ERROR_CLOSE_CODE, "hello-ack-send-failed");
        }
      }
      if (sendFailure !== undefined) {
        reject(sendFailure);
        return;
      }
      resolve({
        version: negotiation.version,
        peerCapabilities: intersectCapabilities(
          hello.capabilities,
          capabilities,
        ),
        ownerId: identity.ownerId,
        ...(identity.resumeToken === undefined ? {} : { resumeToken: identity.resumeToken }),
      });
    };
    const handleMessage = (data: RawData, isBinary: boolean): void => {
      if (settled) {
        return;
      }
      const receivedAt = performance.now();
      try {
        void acceptHello(handleServerFirstFrame(data, isBinary, options));
      } catch (error: unknown) {
        const handshakeFailure = classifyServerFailure(error);
        void refuse(
          handshakeFailure.frame,
          PROTOCOL_VIOLATION_CLOSE_CODE,
          handshakeFailure.error,
          error instanceof UsageBeforeHelloError ? () => socket.readyState === socket.OPEN
            && socket.bufferedAmount === 0
            && performance.now() < receivedAt + USAGE_REQUEST_DEADLINE_MS
            && options.usageConnectionCurrent?.() !== false : undefined,
        );
      }
    };
    const handleClose = (): void => {
      rejectOnce(new Error("Socket closed before the hello exchange completed"));
    };
    const handleError = (error: Error): void => {
      rejectOnce(error);
    };
    const timeout = setTimeout(() => {
      void refuse(
        {
          type: "error",
          code: "validation-failed",
          message: "Hello timed out",
        },
        PROTOCOL_VIOLATION_CLOSE_CODE,
        new Error("Hello timed out"),
      );
    }, options.timeoutMilliseconds);
    socket.once("message", handleMessage);
    socket.once("close", handleClose);
    socket.once("error", handleError);
  });
}

export async function runClientHello(
  socket: WebSocket,
  options: ClientHelloOptions,
): Promise<HelloResult> {
  assertValidTimeout(options.timeoutMilliseconds);
  return await new Promise<HelloResult>((resolve, reject) => {
    let settled = false;
    const resolveOnce = (result: HelloResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupHelloSocket(socket, timeout, handleMessage, handleClose, handleError);
      resolve(result);
    };
    const rejectOnce = (error: Error, closeCode?: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanupHelloSocket(socket, timeout, handleMessage, handleClose, handleError);
      if (closeCode !== undefined) {
        socket.close(closeCode, "hello-failed");
      }
      reject(error);
    };
    const handleMessage = (data: RawData, isBinary: boolean): void => {
      clearTimeout(timeout);
      try {
        const message = parseServerFrame(data, isBinary);
        if (message.type === "error") {
          if (
            message.code === "version-mismatch" &&
            message.offeredVersions !== undefined &&
            message.supportedVersions !== undefined
          ) {
            rejectOnce(
              new VersionMismatchError(
                message.offeredVersions,
                message.supportedVersions,
              ),
            );
            return;
          }
          rejectOnce(new Error(`Hello refused: ${message.code}: ${message.message}`));
          return;
        }
        if (message.type !== "hello.ack") {
          rejectOnce(
            new Error(`Expected hello.ack, received ${message.type}`),
            PROTOCOL_VIOLATION_CLOSE_CODE,
          );
          return;
        }
        const acknowledgement = helloAckSchema.parse(message);
        const versionNegotiation = negotiateVersion(
          options.protocolVersions,
          acknowledgement.protocolVersions,
        );
        if (
          acknowledgement.requestId !== options.requestId ||
          !versionNegotiation.ok ||
          acknowledgement.protocolVersion !== versionNegotiation.version
        ) {
          rejectOnce(
            new Error("hello.ack selected an invalid protocol version"),
            PROTOCOL_VIOLATION_CLOSE_CODE,
          );
          return;
        }
        resolveOnce({
          version: acknowledgement.protocolVersion,
          peerCapabilities: intersectCapabilities(
            acknowledgement.capabilities,
            options.capabilities,
          ),
          ownerId: acknowledgement.ownerId,
          ...(acknowledgement.resumeToken === undefined
            ? {}
            : { resumeToken: acknowledgement.resumeToken }),
        });
      } catch (error: unknown) {
        rejectOnce(asError(error), PROTOCOL_VIOLATION_CLOSE_CODE);
      }
    };
    const handleClose = (): void => {
      rejectOnce(new Error("Socket closed before the hello exchange completed"));
    };
    const handleError = (error: Error): void => {
      rejectOnce(error);
    };
    const timeout = setTimeout(() => {
      rejectOnce(new Error("Hello timed out"), PROTOCOL_VIOLATION_CLOSE_CODE);
    }, options.timeoutMilliseconds);
    socket.once("message", handleMessage);
    socket.once("close", handleClose);
    socket.once("error", handleError);
    const hello: HelloMessage = {
      type: "hello",
      requestId: options.requestId,
      protocolVersions: options.protocolVersions,
      capabilities: [...options.capabilities],
      ...(options.resumeToken === undefined ? {} : { resumeToken: options.resumeToken }),
    };
    void sendFrame(socket, hello).catch((error: unknown) => rejectOnce(asError(error)));
  });
}

type ServerFirstFrame = Readonly<{
  hello: HelloMessage;
  negotiation: ReturnType<typeof negotiateVersion>;
}>;

function handleServerFirstFrame(
  data: RawData,
  isBinary: boolean,
  options: ServerHelloOptions,
): ServerFirstFrame {
  const parsedValue = parseJsonFrame(data, isBinary);
  const messageType = readMessageType(parsedValue);
  if (isUsageMessageType(messageType)) {
    throw new UsageBeforeHelloError("First message must be hello", "type", usageRequestId((parsedValue as Record<string, unknown>).requestId));
  }
  if (!Object.hasOwn(wireMessageSchemas, messageType)) {
    throw new UnknownMessageTypeError(messageType);
  }
  if (messageType !== "hello") {
    throw new InvalidHelloError("First message must be hello", "type", requestIdFrom(parsedValue));
  }
  const parseResult = helloSchema.safeParse(parsedValue);
  if (!parseResult.success) {
    const firstIssue = parseResult.error.issues[0];
    throw new InvalidHelloError(
      firstIssue?.message ?? "Invalid hello",
      firstIssue?.path.map(String).join(".") || undefined,
      requestIdFrom(parsedValue),
    );
  }
  return {
    hello: parseResult.data,
    negotiation: negotiateVersion(parseResult.data.protocolVersions, options.protocolVersions),
  };
}

function parseServerFrame(data: RawData, isBinary: boolean) {
  const parsedValue = parseJsonFrame(data, isBinary);
  const messageType = readMessageType(parsedValue);
  if (!Object.hasOwn(wireMessageSchemas, messageType)) {
    throw new UnknownMessageTypeError(messageType);
  }
  return serverMessageSchema.parse(parsedValue);
}

function parseJsonFrame(data: RawData, isBinary: boolean): unknown {
  if (isBinary) {
    throw new InvalidHelloError("Hello must be a text JSON frame");
  }
  let text: string;
  if (Array.isArray(data)) {
    text = Buffer.concat(data).toString("utf8");
  } else if (data instanceof ArrayBuffer) {
    text = Buffer.from(data).toString("utf8");
  } else {
    text = data.toString("utf8");
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new InvalidHelloError("Hello must be valid JSON");
  }
}

function readMessageType(value: unknown): string {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new InvalidHelloError("Hello must be a JSON object");
  }
  const messageType = (value as Record<string, unknown>).type;
  if (typeof messageType !== "string" || messageType.length === 0) {
    throw new InvalidHelloError("Hello must carry a message type", "type", requestIdFrom(value));
  }
  return messageType;
}

function requestIdFrom(value: unknown): string | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  const { requestId } = value as Record<string, unknown>;
  return typeof requestId === "string" && requestId.length > 0 ? requestId : undefined;
}

function classifyServerFailure(error: unknown): Readonly<{
  frame: ErrorMessage;
  error: Error;
}> {
  if (error instanceof UnknownMessageTypeError) {
    return {
      frame: {
        type: "error",
        code: "unknown-message-type",
        message: error.message,
        fieldPath: "type",
      },
      error,
    };
  }
  const invalidHello = error instanceof InvalidHelloError
    ? error
    : new InvalidHelloError(asError(error).message);
  return {
    frame: {
      type: "error",
      ...(invalidHello.requestId === undefined ? {} : { requestId: invalidHello.requestId }),
      code: "validation-failed",
      message: invalidHello.message,
      ...(invalidHello.fieldPath === undefined ? {} : { fieldPath: invalidHello.fieldPath }),
    },
    error: invalidHello,
  };
}

function versionMismatchFrame(
  hello: HelloMessage,
  supportedVersions: ProtocolVersionRange,
  message: string,
): ErrorMessage {
  return {
    type: "error",
    requestId: hello.requestId,
    code: "version-mismatch",
    message,
    offeredVersions: hello.protocolVersions,
    supportedVersions,
  };
}

function intersectCapabilities(
  peerCapabilities: readonly string[],
  localCapabilities: readonly string[],
): readonly string[] {
  const localCapabilitySet = new Set(localCapabilities);
  return [...new Set(peerCapabilities.filter((capability) => localCapabilitySet.has(capability)))];
}

async function sendFrame(socket: WebSocket, frame: object): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    socket.send(JSON.stringify(frame), (error) => {
      if (error === undefined || error === null) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

function assertValidTimeout(timeoutMilliseconds: number): void {
  if (!Number.isInteger(timeoutMilliseconds) || timeoutMilliseconds <= 0) {
    throw new RangeError("Hello timeout must be a positive integer");
  }
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

class InvalidHelloError extends Error {
  public readonly fieldPath: string | undefined;
  public readonly requestId: string | undefined;

  public constructor(
    message: string,
    fieldPath?: string,
    requestId?: string,
  ) {
    super(message);
    this.name = "InvalidHelloError";
    this.fieldPath = fieldPath;
    this.requestId = requestId;
  }
}

class UsageBeforeHelloError extends InvalidHelloError {}

class UnknownMessageTypeError extends Error {
  public readonly messageType: string;

  public constructor(messageType: string) {
    super(`Unknown message type: ${messageType}`);
    this.name = "UnknownMessageTypeError";
    this.messageType = messageType;
  }
}
