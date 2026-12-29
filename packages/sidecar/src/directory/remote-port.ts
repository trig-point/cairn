import {
  directoryListingSchema,
  errorSchema,
  type DirectoryResolveMessage,
  type DirectoryResolvedMessage,
  parseDirectoryRelativePath,
  type DirectoryListMessage,
  type ErrorMessage,
  type ServerMessage,
} from "@cairn/contract";
import { LANE_COPY_REFUSALS, type UplinkActionName } from "@cairn/contract/fleet";
import {
  Deadline,
  directoryListingErrorResponse,
  monotonicNowMs,
  type DirectoryListingPort,
  type DirectoryResolverPort,
  type MonotonicClock,
} from "@cairn/herdr-client";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type DispatchedSettlement,
} from "../connector-uplink/machine-authority.ts";

export type DirectoryReadCaller = (nodeId: string) => AuthorityCaller;

export type RemoteDirectoryListingOptions = Readonly<{
  authority: Pick<MachineAuthorityRegistry, "dispatch">;
  capabilitiesFor: (nodeId: string) => readonly UplinkActionName[];
  isConnectedFor?: (nodeId: string) => boolean;
  callDeadlineMs: number;
  callerForNode?: DirectoryReadCaller;
  clock?: MonotonicClock;
}>;

const defaultDirectoryReadCaller: DirectoryReadCaller = (nodeId) => ({
  sessionKey: { nodeId, sessionId: "directory-read" },
  ownerId: "directory-read",
  epoch: 0,
});

type DirectoryErrorCode = Extract<
  ErrorMessage["code"],
  "feed-unavailable" | "internal" | "machine-not-connected" | "not-implemented" | "not-found" | "path-outside-root"
>;

type DirectoryResolveReason = "outside_root" | "not_found" | "not_directory" | "invalid";

/** No machine answered about the folder itself, so nothing is known about it. */
export const FOLDER_UNASKED = "unasked";
type FolderLookup = Readonly<{ relativePath: string; absolutePath: string }>
  | Readonly<{ reason: "invalid"; detail: string }>
  | Readonly<{ reason: DirectoryResolveReason | typeof FOLDER_UNASKED }>;

function refusalCode(reason: unknown): string | undefined {
  if (typeof reason === "string") {
    return reason;
  }
  if (typeof reason !== "object" || reason === null || !("code" in reason)) {
    return undefined;
  }
  const code = reason.code;
  return typeof code === "string" ? code : undefined;
}

function errorResponse(
  request: DirectoryListMessage,
  code: DirectoryErrorCode,
  message: string,
  fieldPath?: string,
): ErrorMessage {
  return errorSchema.parse({
    type: "error",
    requestId: request.requestId,
    code,
    message,
    ...(fieldPath === undefined ? {} : { fieldPath }),
  });
}

function responseForRefusal(
  request: DirectoryListMessage,
  reason: unknown,
  diagnostic?: string,
): ErrorMessage {
  switch (refusalCode(reason)) {
    case "unsupported":
    case "unsupported-action":
      return errorResponse(
        request,
        "not-implemented",
        "Message type is not implemented: directory.list",
        "type",
      );
    case "no-root-configured":
      return errorResponse(
        request,
        "not-implemented",
        "Directory listing is unavailable because no spawn root is configured",
        "type",
      );
    case "not-found":
      return errorResponse(request, "not-found", "The requested directory was not found");
    case "path-outside-root":
      return errorResponse(
        request,
        "path-outside-root",
        "The requested directory path is outside the configured spawn root",
      );
    case "not-authorized":
      return errorResponse(
        request,
        "machine-not-connected",
        `Directory listing is not authorized for node ${request.nodeId}${diagnostic === undefined ? "" : `: ${diagnostic}`}`,
      );
    case "stale-fence":
    case "stale-daemon-generation":
    case "stale-leg":
      return errorResponse(
        request,
        "machine-not-connected",
        `Node ${request.nodeId} is connected but not yet ready to act`,
      );
    case "not-connected":
    case "no-control-connection":
    case "socket-not-open":
    case "send-failed":
      return errorResponse(
        request,
        "machine-not-connected",
        `Node ${request.nodeId} is not a connected machine`,
      );
    default:
      return errorResponse(
        request,
        "internal",
        `Directory listing failed on node ${request.nodeId}`,
      );
  }
}

function responseForSettlement(
  request: DirectoryListMessage,
  settlement: DispatchedSettlement<"directory.list">,
): ServerMessage {
  if (settlement.outcome === "ok") {
    const parsedResponse = directoryListingSchema.safeParse({
      type: "directory.listing",
      requestId: request.requestId,
      nodeId: request.nodeId,
      relativePath: settlement.result.relativePath,
      absolutePath: settlement.result.absolutePath,
      directories: settlement.result.directories.map((directory) => ({
        name: directory.name,
        relativePath: directory.relativePath ?? directory.name,
      })),
      truncated: settlement.result.truncated,
    });
    if (parsedResponse.success) {
      return parsedResponse.data;
    }
    return errorResponse(
      request,
      "internal",
      `Connector reply for directory.list was malformed on node ${request.nodeId}`,
    );
  }
  if (settlement.outcome === "unknown") {
    if (settlement.cause === "reply") {
      return errorResponse(
        request,
        "feed-unavailable",
        `Directory listing on node ${request.nodeId} could not be confirmed`,
      );
    }
    const message = settlement.cause === "deadline"
      ? `Directory listing on node ${request.nodeId} timed out before the connected machine replied`
      : `Directory listing on node ${request.nodeId} could not be confirmed because its connector disconnected`;
    return errorResponse(
      request,
      "feed-unavailable",
      message,
    );
  }
  return responseForRefusal(request, settlement.reason);
}

export class RemoteDirectoryListing implements DirectoryListingPort {
  readonly #authority: RemoteDirectoryListingOptions["authority"];
  readonly #capabilitiesFor: RemoteDirectoryListingOptions["capabilitiesFor"];
  readonly #isConnectedFor: ((nodeId: string) => boolean) | undefined;
  readonly #callDeadlineMs: number;
  readonly #callerForNode: DirectoryReadCaller;
  readonly #clock: MonotonicClock;

  public constructor(options: RemoteDirectoryListingOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#callerForNode = options.callerForNode ?? defaultDirectoryReadCaller;
    this.#clock = options.clock ?? monotonicNowMs;
  }

  public async list(message: DirectoryListMessage): Promise<ServerMessage> {
    if (this.#isConnectedFor?.(message.nodeId) === false) {
      return responseForRefusal(message, "not-connected");
    }
    if (!this.#capabilitiesFor(message.nodeId).includes("directory.list")) {
      return errorResponse(
        message,
        "not-implemented",
        "Message type is not implemented: directory.list",
        "type",
      );
    }
    if (parseDirectoryRelativePath(message.relativePath) === null) {
      return directoryListingErrorResponse(message.requestId, { kind: "path-outside-root" });
    }
    const outcome = this.#authority.dispatch(
      message.nodeId,
      this.#callerForNode(message.nodeId),
      "directory.list",
      { relativePath: message.relativePath },
      {
        deadline: Deadline.after(this.#callDeadlineMs, this.#clock),
        mutation: false,
      },
    );
    if (outcome.kind === "refused") {
      return responseForRefusal(message, outcome.reason, outcome.diagnostic);
    }
    const settled = await outcome.settled;
    return responseForSettlement(message, settled.settlement);
  }
}

export type RemoteDirectoryResolverOptions = RemoteDirectoryListingOptions;

function resolveResponse(
  request: DirectoryResolveMessage,
  result: Readonly<{ relativePath: string; absolutePath: string }> | Readonly<{ reason: DirectoryResolveReason }>,
): DirectoryResolvedMessage {
  return { type: "directory.resolved", requestId: request.requestId, nodeId: request.nodeId, ...result };
}

function resolveRefusalReason(reason: unknown): DirectoryResolveReason | typeof FOLDER_UNASKED {
  switch (refusalCode(reason)) {
    case "path-outside-root": return "outside_root";
    case "not-found": return "not_found";
    case "not-directory": return "not_directory";
    case "invalid-payload": return "invalid";
    default: return FOLDER_UNASKED;
  }
}

export class RemoteDirectoryResolver implements DirectoryResolverPort {
  readonly #authority: RemoteDirectoryResolverOptions["authority"];
  readonly #capabilitiesFor: RemoteDirectoryResolverOptions["capabilitiesFor"];
  readonly #isConnectedFor: ((nodeId: string) => boolean) | undefined;
  readonly #callDeadlineMs: number;
  readonly #callerForNode: DirectoryReadCaller;
  readonly #clock: MonotonicClock;

  public constructor(options: RemoteDirectoryResolverOptions) {
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    this.#authority = options.authority;
    this.#capabilitiesFor = options.capabilitiesFor;
    this.#isConnectedFor = options.isConnectedFor;
    this.#callDeadlineMs = options.callDeadlineMs;
    this.#callerForNode = options.callerForNode ?? ((nodeId) => defaultDirectoryReadCaller(nodeId));
    this.#clock = options.clock ?? monotonicNowMs;
  }

  public async resolve(message: DirectoryResolveMessage): Promise<ServerMessage> {
    const found = await this.lookUp(message);
    if (!("reason" in found)) return resolveResponse(message, found);
    if ("detail" in found) {
      return { type: "error", requestId: message.requestId, code: "not-found", message: found.detail, fieldPath: "workingDirectory" };
    }
    return resolveResponse(message, { reason: found.reason === FOLDER_UNASKED ? "invalid" : found.reason });
  }

  /** Like `resolve`, keeping apart a machine that could not be asked. */
  public async lookUp(message: DirectoryResolveMessage): Promise<FolderLookup> {
    if (this.#isConnectedFor?.(message.nodeId) === false) {
      return { reason: FOLDER_UNASKED };
    }
    if (!this.#capabilitiesFor(message.nodeId).includes("directory.resolve")) {
      return { reason: FOLDER_UNASKED };
    }
    const outcome = this.#authority.dispatch(
      message.nodeId,
      this.#callerForNode(message.nodeId),
      "directory.resolve",
      { path: message.path },
      { deadline: Deadline.after(this.#callDeadlineMs, this.#clock), mutation: false },
    );
    if (outcome.kind === "refused") {
      return { reason: resolveRefusalReason(outcome.reason) };
    }
    const settled = await outcome.settled;
    if (settled.settlement.outcome === "ok") {
      return settled.settlement.result;
    }
    if (settled.settlement.outcome === "refused") {
      const { reason } = settled.settlement;
      if (refusalCode(reason) === "source-held" && typeof reason === "object" && reason !== null && "cause" in reason) {
        const detail = Object.values(LANE_COPY_REFUSALS).find(line => line === reason.cause);
        if (detail !== undefined) return { reason: "invalid", detail };
      }
      return { reason: resolveRefusalReason(reason) };
    }
    return { reason: FOLDER_UNASKED };
  }
}

export function createRemoteDirectoryListing(
  options: RemoteDirectoryListingOptions,
): RemoteDirectoryListing {
  return new RemoteDirectoryListing(options);
}

export function createRemoteDirectoryResolver(
  options: RemoteDirectoryResolverOptions,
): RemoteDirectoryResolver {
  return new RemoteDirectoryResolver(options);
}
