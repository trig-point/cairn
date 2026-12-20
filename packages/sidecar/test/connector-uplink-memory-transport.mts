import type { UplinkSocket, UplinkSocketFactory } from "@cairn/connector";
import { decodeMachineSubprotocol, WEBSOCKET_CLOSE_REASON_LIMIT_BYTES } from "@cairn/contract/fleet";
import type {
  UplinkLegSocket,
  UplinkTransport,
  UplinkTransportFactory,
} from "../src/connector-uplink/server.ts";

/**
 * What a link does with the close its owner asks for. Every one of these is behaviour the real ws
 * seam has: a reason it refuses, a socket that will not go, a peer that answers nothing, a
 * handshake that lands late, and a close that beats the open.
 */
export type LinkHazard =
  | "none"
  | "close-throws"
  | "ignores-close"
  | "delayed-open"
  | "close-before-open";

/** What a close this transport reports carries when nothing named a code. */
const MEMORY_CLOSE_NORMAL = 1000;

/** Which side dialled: only a link the connector itself opened is a leg the connector owns. */
export type LinkOrigin = "connector" | "raw";

type LinkRole = "unknown" | "control" | "session";

type MemoryTransportState = {
  readonly admitLeg: (
    nodeId: string,
    credentialGeneration: number,
    leg: UplinkLegSocket,
  ) => void;
  admitting: boolean;
  readonly quietWaiters: Array<() => void>;
};

/** What a test can see of one dial: who made it, what it carries and what became of it. */
export type LinkRecord = Readonly<{
  id: number;
  origin: LinkOrigin;
  role: LinkRole;
  hazard: LinkHazard;
  /** The observation this link bound, read off its bind frame rather than guessed from order. */
  observationId: string | undefined;
  closed: boolean;
  terminated: boolean;
}>;

/** One dial, held as the two ends the connector and the uplink each write against. */
type MemoryLink = {
  readonly id: number;
  readonly nodeId: string;
  readonly origin: LinkOrigin;
  readonly hazard: LinkHazard;
  readonly transport: MemoryTransportState;
  role: LinkRole;
  observationId: string | undefined;
  closed: boolean;
  terminated: boolean;
  closeLink(reason: string, code?: number): void;
  terminate(): void;
};

export type MemoryUplink = Readonly<{
  transportFactory: UplinkTransportFactory;
  connectorSocketFactory: UplinkSocketFactory;
  /** Applied to the next link the connector dials, so one leg can be made to misbehave. */
  setNextConnectorHazard(hazard: LinkHazard): void;
  /** Every dial ever made, which is what proves a stopped connector opened nothing more. */
  linkCount(): number;
  /** Links the transport admitted and has not seen close, which is what shutdown waits on. */
  liveLegCount(): number;
  /** Live session links the connector itself owns, which is what its leg map must agree with. */
  liveConnectorSessionCount(): number;
  terminationCount(): number;
  /** Buffers what the uplink sends the connector, so a command can be delivered late on purpose. */
  holdConnectorInbox(): void;
  releaseConnectorInbox(): void;
  /** Makes the next uplink-to-connector send throw before the connector receives it. */
  throwOnNextUplinkSend(): void;
  /**
   * Makes every leg answer `isOpen` false while its send still delivers. That is harsher than ws,
   * which calls `sendAfterClose` and returns without sending
   * (`ws/lib/websocket.js:467`): a transport that refused to deliver could not tell a send gated on
   * the answer from a send the transport dropped, so this one delivers and lets the assertion catch
   * an ungated send.
   */
  reportLegsNotOpen(): void;
  /** The observation id the uplink asked this pane to open, read off the wire rather than cast out of the source. */
  observationIdFor(paneId: string): string | undefined;
  dropControlLink(reason?: string): boolean;
  dropNewestSessionLink(): boolean;
  /** A leg the test drives frame by frame, for the schedules a well-behaved connector never sends. */
  dialRawLeg(secret: string, hazard?: LinkHazard): UplinkSocket | undefined;
  /** Every dial this transport ever made, so a test can attribute each one to a leg. */
  links(): readonly LinkRecord[];
}>;

export function memoryUplink(
  resolveNodeId: (secret: string) => string | undefined,
): MemoryUplink {
  const links: MemoryLink[] = [];
  let activeTransport: MemoryTransportState | undefined;
  let terminations = 0;
  let holdingInbox = false;
  let throwNextUplinkSend = false;
  let legsReportNotOpen = false;
  let nextConnectorHazard: LinkHazard = "none";
  let nextLinkId = 0;
  const heldForConnector: Array<() => void> = [];
  const observationIdByPane = new Map<string, string>();

  const liveLinks = (): MemoryLink[] => links.filter((link) => !link.closed);

  const liveLinksFor = (transport: MemoryTransportState): MemoryLink[] =>
    links.filter((link) => link.transport === transport && !link.closed);

  const recordObserveOpen = (text: string): void => {
    if (!text.includes("connector.observe.open")) {
      return;
    }
    const frame = JSON.parse(text) as Readonly<{ paneId?: string; observationId?: string }>;
    if (frame.paneId !== undefined && frame.observationId !== undefined) {
      observationIdByPane.set(frame.paneId, frame.observationId);
    }
  };

  const openLink = (
    nodeId: string,
    origin: LinkOrigin,
    hazard: LinkHazard,
    transport: MemoryTransportState,
  ): UplinkSocket => {
    let connectorOpen: (() => void) | undefined;
    let connectorMessage: ((text: string) => void) | undefined;
    let connectorClose: ((close: Readonly<{ code: number; reason: string }>) => void) | undefined;
    let legMessage: ((text: string) => void) | undefined;
    let legClose: (() => void) | undefined;

    nextLinkId += 1;
    const link: MemoryLink = {
      id: nextLinkId,
      nodeId,
      origin,
      hazard,
      transport,
      role: "unknown",
      observationId: undefined,
      closed: false,
      terminated: false,
      closeLink: (reason, code = MEMORY_CLOSE_NORMAL) => {
        if (link.closed) {
          return;
        }
        link.closed = true;
        legClose?.();
        connectorClose?.({ code, reason });
        if (liveLinksFor(transport).length === 0) {
          for (const waiter of transport.quietWaiters.splice(0, transport.quietWaiters.length)) {
            waiter();
          }
        }
      },
      terminate: () => {
        if (link.closed) {
          return;
        }
        terminations += 1;
        link.terminated = true;
        link.closeLink("terminated by the uplink transport");
      },
    };
    links.push(link);

    /**
     * The close contract both ends share, modelled on ws: an over-long reason is refused, and a
     * refusal leaves the link where it was, so only a terminate can still release it.
     */
    const requestClose = (reason: string, code = MEMORY_CLOSE_NORMAL): void => {
      if (Buffer.byteLength(reason, "utf8") > WEBSOCKET_CLOSE_REASON_LIMIT_BYTES) {
        throw new RangeError("The message must not be greater than 123 bytes");
      }
      if (link.hazard === "close-throws") {
        throw new Error("this socket refuses to close");
      }
      if (link.hazard === "ignores-close") {
        return;
      }
      link.closeLink(reason, code);
    };

    const toConnector = (text: string): void => {
      recordObserveOpen(text);
      if (holdingInbox) {
        // A held frame was already received, so it is delivered even if the socket closes first:
        // ws hands up what it read before the close echo, and that is the hazard worth modelling.
        heldForConnector.push(() => connectorMessage?.(text));
        return;
      }
      if (!link.closed) {
        connectorMessage?.(text);
      }
    };

    const leg: UplinkLegSocket = {
      isOpen: () => !link.closed && !legsReportNotOpen,
      send: (text) => {
        if (throwNextUplinkSend) {
          throwNextUplinkSend = false;
          throw new Error("this socket refuses the uplink send");
        }
        if (!link.closed) {
          toConnector(text);
        }
      },
      close: (code, reason) => {
        requestClose(reason, code);
      },
      terminate: () => {
        link.terminate();
      },
      onMessage: (listener) => {
        legMessage = listener;
      },
      onClose: (listener) => {
        legClose = listener;
      },
      onError: () => undefined,
    };

    const connectorSocket: UplinkSocket = {
      isOpen: () => !link.closed,
      send: (text) => {
        if (link.closed) {
          return;
        }
        if (text.includes("connector.session.bind")) {
          link.role = "session";
          const frame = JSON.parse(text) as Readonly<{ observationId?: string }>;
          link.observationId = frame.observationId;
        }
        if (text.includes("connector.feed.status")) {
          link.role = "control";
        }
        legMessage?.(text);
      },
      close: (_code, reason) => {
        requestClose(reason);
      },
      terminate: () => {
        link.terminate();
      },
      bufferedBytes: () => 0,
      onOpen: (listener) => {
        connectorOpen = listener;
      },
      onMessage: (listener) => {
        connectorMessage = listener;
      },
      onClose: (listener) => {
        connectorClose = listener;
      },
      onUnexpectedResponse: () => undefined,
      onError: () => undefined,
    };

    // Generation zero throughout: this transport models leg ownership, and revocation is proven
    // against the real HTTP transport where the refusal header is what a connector reads.
    transport.admitLeg(nodeId, 0, leg);
    if (hazard === "close-before-open") {
      // The uplink hung up during the handshake, so the dial's caller is owed an outcome it will
      // never get from an open.
      queueMicrotask(() => {
        link.closeLink("the uplink closed this leg before it opened");
      });
      return connectorSocket;
    }
    const announceOpen = (): void => {
      if (!link.closed) {
        connectorOpen?.();
      }
    };
    if (hazard === "delayed-open") {
      setTimeout(announceOpen, 1).unref?.();
      return connectorSocket;
    }
    // The dial completes after its caller has registered listeners, as a real handshake does.
    queueMicrotask(announceOpen);
    return connectorSocket;
  };

  const refusedSocket = (): UplinkSocket => {
    let refusalClose: ((close: Readonly<{ code: number; reason: string }>) => void) | undefined;
    let refusalError: ((error: Error) => void) | undefined;
    queueMicrotask(() => {
      refusalError?.(new Error("the uplink refused this dial"));
      refusalClose?.({ code: MEMORY_CLOSE_NORMAL, reason: "the uplink refused this dial" });
    });
    return {
      isOpen: () => false,
      send: () => undefined,
      close: () => undefined,
      terminate: () => undefined,
      bufferedBytes: () => 0,
      onOpen: () => undefined,
      onMessage: () => undefined,
      onClose: (listener) => {
        refusalClose = listener;
      },
      onUnexpectedResponse: () => undefined,
      onError: (listener) => {
        refusalError = listener;
      },
    };
  };

  const dial = (
    secret: string,
    origin: LinkOrigin,
    hazard: LinkHazard,
    transport: MemoryTransportState | undefined,
  ): UplinkSocket | undefined => {
    const nodeId = resolveNodeId(secret);
    if (transport === undefined || !transport.admitting || nodeId === undefined) {
      return undefined;
    }
    return openLink(nodeId, origin, hazard, transport);
  };

  return {
    transportFactory: async (options): Promise<UplinkTransport> => {
      const transport: MemoryTransportState = {
        admitLeg: options.admit,
        admitting: true,
        quietWaiters: [],
      };
      activeTransport = transport;
      return await Promise.resolve({
        address: () => ({ host: "memory", port: 0 }),
        stopAdmitting: async () => {
          transport.admitting = false;
          if (activeTransport === transport) {
            activeTransport = undefined;
          }
          await Promise.resolve();
        },
        whenQuiet: async () => {
          // Woken by the last link's close rather than polled for it. A poll that never finds
          // quiet is an immortal setImmediate loop, which holds the whole test file open.
          if (liveLinksFor(transport).length === 0) {
            return;
          }
          await new Promise<void>((resolve) => {
            transport.quietWaiters.push(resolve);
          });
        },
        terminate: () => {
          for (const link of liveLinksFor(transport)) {
            link.terminate();
          }
        },
      });
    },
    connectorSocketFactory: (_url, subprotocols) => {
      const presented = subprotocols
        .map((subprotocol) => decodeMachineSubprotocol(subprotocol))
        .filter((secret): secret is string => secret !== undefined);
      const [secret] = presented;
      const hazard = nextConnectorHazard;
      nextConnectorHazard = "none";
      const socket = secret === undefined
        ? undefined
        : dial(secret, "connector", hazard, activeTransport);
      return socket ?? refusedSocket();
    },
    setNextConnectorHazard: (hazard) => {
      nextConnectorHazard = hazard;
    },
    dialRawLeg: (secret, hazard = "none") => dial(secret, "raw", hazard, activeTransport),
    observationIdFor: (paneId) => observationIdByPane.get(paneId),
    linkCount: () => links.length,
    links: () =>
      links.map((link) => ({
        id: link.id,
        origin: link.origin,
        role: link.role,
        hazard: link.hazard,
        observationId: link.observationId,
        closed: link.closed,
        terminated: link.terminated,
      })),
    liveLegCount: () => liveLinks().length,
    liveConnectorSessionCount: () =>
      liveLinks().filter((link) => link.origin === "connector" && link.role === "session").length,
    terminationCount: () => terminations,
    holdConnectorInbox: () => {
      holdingInbox = true;
    },
    releaseConnectorInbox: () => {
      holdingInbox = false;
      const held = heldForConnector.splice(0, heldForConnector.length);
      for (const deliver of held) {
        deliver();
      }
    },
    reportLegsNotOpen: () => {
      legsReportNotOpen = true;
    },
    throwOnNextUplinkSend: () => {
      throwNextUplinkSend = true;
    },
    dropControlLink: (reason = "the machine's control connection dropped") => {
      const control = liveLinks().filter((link) => link.role === "control").at(-1);
      if (control === undefined) {
        return false;
      }
      control.closeLink(reason);
      return true;
    },
    dropNewestSessionLink: () => {
      const session = liveLinks().filter((link) => link.role === "session").at(-1);
      if (session === undefined) {
        return false;
      }
      session.closeLink("the session connection dropped");
      return true;
    },
  };
}
