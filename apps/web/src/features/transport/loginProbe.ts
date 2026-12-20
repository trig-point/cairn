import {
  classifyClientHelloTransportFailure,
  createClientHelloExchange,
  parseServerMessageFrame,
  type ClientHelloFailure,
} from "./hello.ts";
import { createSidecarSocketProtocols } from "./sidecar.ts";

const SOCKET_CONNECTING_STATE = 0;
const SOCKET_OPEN_STATE = 1;

interface LoginCredentialProbeOptions {
  readonly url: string;
  readonly token: string;
  readonly environment?: LoginCredentialProbeEnvironment;
}

interface LoginCredentialProbeEnvironment {
  readonly createSocket: (url: string, protocols: string[]) => WebSocket;
}

type LoginCredentialProbeResult =
  | { readonly accepted: true }
  | { readonly accepted: false; readonly failure: ClientHelloFailure };

const browserLoginCredentialProbeEnvironment: LoginCredentialProbeEnvironment = {
  createSocket: (url, protocols) => new WebSocket(url, protocols),
};

export function probeLoginCredential(
  options: LoginCredentialProbeOptions,
): Promise<LoginCredentialProbeResult> {
  const environment = options.environment ?? browserLoginCredentialProbeEnvironment;

  return new Promise<LoginCredentialProbeResult>((resolvePromise) => {
    let socket: WebSocket | null = null;
    let helloExchange: ReturnType<typeof createClientHelloExchange> | null = null;
    let settled = false;
    let socketAuthenticated = false;

    const closeSocket = (): void => {
      if (
        socket !== null
        && (
          socket.readyState === SOCKET_CONNECTING_STATE
          || socket.readyState === SOCKET_OPEN_STATE
        )
      ) {
        socket.close();
      }
    };

    const complete = (result: LoginCredentialProbeResult): void => {
      if (settled) {
        return;
      }
      settled = true;
      resolvePromise(result);
      closeSocket();
    };

    const completeFailure = (failure: ClientHelloFailure): void => {
      complete({ accepted: false, failure });
    };

    const reportFailure = (failure: ClientHelloFailure): void => {
      if (settled) {
        return;
      }
      if (helloExchange?.fail(failure) === true) {
        return;
      }
      completeFailure(failure);
    };

    try {
      socket = environment.createSocket(
        options.url,
        createSidecarSocketProtocols(options.token),
      );
    } catch (error: unknown) {
      completeFailure(classifyClientHelloTransportFailure(error));
      return;
    }

    const activeSocket = socket;
    helloExchange = createClientHelloExchange({
      send: (payload: string): boolean => {
        if (activeSocket.readyState !== SOCKET_OPEN_STATE) {
          return false;
        }
        activeSocket.send(payload);
        return true;
      },
      markAuthenticated: (): boolean => {
        if (
          settled
          || socketAuthenticated
          || activeSocket.readyState !== SOCKET_OPEN_STATE
        ) {
          return false;
        }
        socketAuthenticated = true;
        return true;
      },
      onAuthenticated: (): boolean => {
        complete({ accepted: true });
        return true;
      },
      closeForReconnect: closeSocket,
      onFailure: completeFailure,
    });

    activeSocket.onopen = (): void => {
      if (!settled) {
        helloExchange?.start();
      }
    };
    activeSocket.onmessage = (messageEvent: MessageEvent): void => {
      if (settled || helloExchange === null) {
        return;
      }
      try {
        const message = parseServerMessageFrame(messageEvent.data);
        if (!helloExchange.handleMessage(message)) {
          reportFailure({
            type: "malformed-ack",
            error: new Error("Sidecar sent a message before hello started"),
          });
        }
      } catch (error: unknown) {
        reportFailure({
          type: "parse-failed",
          error: asError(error),
        });
      }
    };
    activeSocket.onerror = (errorEvent: Event): void => {
      reportFailure(classifyClientHelloTransportFailure(errorEvent));
    };
    activeSocket.onclose = (): void => {
      reportFailure({
        type: "transport-failed",
        error: new Error("Sidecar socket closed before authentication"),
      });
    };
  });
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}
