import type { Page } from "playwright";

export type FakeSidecarSocketScenario =
  | "credential-refusal"
  | "version-mismatch"
  | "transport-failed"
  | "malformed-reply"
  | "timeout"
  | "mismatched-request-id"
  | "accepted";

export type FakeResizeMode = "refused" | "timeout" | "silent";

export type FakePaneResizeSettlementFixture = Readonly<{
  readonly type: "pane.resized";
  readonly outcome: "applied" | "reverted";
  readonly requested?: { readonly width: number; readonly height: number };
  readonly geometry: { readonly width: number; readonly height: number };
  readonly confirmed?: "rows";
}>;

export type FakeSidecarSocketOptions =
  | {
      readonly kind: "terminal";
      readonly epochMode: "fixed" | "incrementing";
      readonly emitNativeRows: boolean;
      /** The desktop window's size; herdr answers every resize by restoring it until this is cleared. */
      readonly revertResizeTo?: { readonly width: number; readonly height: number };
      /** A connector that could read the pane's columns; today's reports rows only. */
      readonly confirmsColumns?: boolean;
      readonly resizeReplyWidthOffset?: number;
      readonly resizeSettlementFixture?: FakePaneResizeSettlementFixture;
      readonly deferFirstResizeReply?: boolean;
      readonly failFirstResizeSend?: boolean;
      readonly failFirstAttachWithResync?: boolean;
      readonly initialOutput?: string;
      readonly deferInitialSnapshot?: boolean;
      readonly deferSnapshotForAttach?: number;
      readonly unsizedAttachGeometry?: { readonly width: number; readonly height: number };
      readonly detachNotFound?: boolean;
      readonly emptySnapshots?: boolean;
      /**
       * A pane that has printed this many numbered lines, drawn the way herdr draws it: every frame
       * addresses screen cells, so no line ever scrolls into the browser's own scrollback.
       */
      readonly printedLines?: number;
    }
  | {
      readonly kind: "login";
      readonly requestedScenario: FakeSidecarSocketScenario;
      readonly acceptedVersion: number;
      readonly connectionOwnerId: string;
    };

export async function installFakeSidecarSocket(
  page: Pick<Page, "addInitScript">,
  options: FakeSidecarSocketOptions,
): Promise<void> {
  await page.addInitScript((installOptions: FakeSidecarSocketOptions) => {
    const browserWindow = window as Window & {
      __cairnPaneAttachMessages?: unknown[];
      __cairnPaneFitRows?: number[];
      __cairnPaneResizeMessages?: unknown[];
      __cairnPaneResizeReplies?: unknown[];
      __cairnPaneSocketTrace?: string[];
      __cairnPaneResizeReplyHeld?: boolean;
      __cairnPaneResizeMode?: FakeResizeMode;
      __cairnPaneXtermRenderedColumns?: number[];
      __cairnPaneResizeRevertsTo?: { readonly width: number; readonly height: number } | undefined;
    };
    let paneEpoch = 0;
    let initialSnapshotDeferred = false;
    let attachFailureSent = false;
    let resizeSendsStillFail = installOptions.kind === "terminal" && installOptions.failFirstResizeSend === true;
    let firstResizeReplyDeferred = false;
    let releaseResizeReply: (() => void) | undefined;
    let releaseLoginReply: (() => void) | undefined;
    let loginReplyReleased = false;
    let sendPaneOutput: ((text: string) => void) | undefined;
    let paneStreamStranded = false;
    let currentSocket: { drop(): void } | undefined;
    let paneScreenRows = 0;
    let appliedGeometry: { width: number; height: number } | undefined;
    let lastPaneOutput: string | undefined;
    const printedLines = installOptions.kind === "terminal" && installOptions.printedLines !== undefined
      ? Array.from({ length: installOptions.printedLines }, (_unusedValue, lineIndex) => `line ${String(lineIndex + 1)}`)
      : undefined;
    const screenOfPrintedLines = (screenRows: number): string[] => {
      const shown = (printedLines ?? []).slice(-screenRows);
      return [...shown, ...Array.from({ length: screenRows - shown.length }, () => "")];
    };
    const drawPrintedScreen = (screenRows: number): string => screenOfPrintedLines(screenRows)
      .map((rowText, rowIndex) => `\u001b[${String(rowIndex + 1)};1H${rowText}\u001b[K`)
      .join("");
    if (printedLines !== undefined) {
      const fakePaneWindow = window as Window & {
        __cairnFakePaneRecent?: () => unknown;
        __cairnFakePaneRecentReads?: number;
        __cairnFakePaneRecentCoverage?: string;
      };
      fakePaneWindow.__cairnFakePaneRecentReads = 0;
      // herdr's recent read: the newest 1,000 rows as text, ending with the screen as it is now.
      fakePaneWindow.__cairnFakePaneRecent = () => {
        fakePaneWindow.__cairnFakePaneRecentReads = (fakePaneWindow.__cairnFakePaneRecentReads ?? 0) + 1;
        const coverage = fakePaneWindow.__cairnFakePaneRecentCoverage
          ?? (printedLines.length > 1_000 ? "limit-reached" : "complete");
        const rows = coverage === "screen-only"
          ? screenOfPrintedLines(paneScreenRows)
          : printedLines.slice(-1_000);
        return { kind: "rows", text: rows.join("\r\n"), truncated: printedLines.length > 1_000, coverage };
      };
      // The pane prints more lines; herdr redraws the screen cells that changed.
      window.addEventListener("cairn-fake-pane-print", (event) => {
        const lineCount = Number((event as CustomEvent<number>).detail);
        for (let lineIndex = 0; lineIndex < lineCount; lineIndex += 1) {
          printedLines.push(`line ${String(printedLines.length + 1)}`);
        }
        sendPaneOutput?.(drawPrintedScreen(paneScreenRows));
      });
    }

    // Closes the page's socket the way a dropped connection does, so the page reconnects and reattaches.
    window.addEventListener("cairn-fake-pane-socket-drop", () => {
      currentSocket?.drop();
    });

    // Paints one more frame on the last attached pane, for a test that needs a frame after some point.
    window.addEventListener("cairn-fake-pane-output", (event) => {
      lastPaneOutput = String((event as CustomEvent<string>).detail);
      sendPaneOutput?.(lastPaneOutput);
    });

    window.addEventListener("cairn-fake-pane-stream-drop", () => {
      paneStreamStranded = true;
      sendPaneOutput = undefined;
    });

    // The login reply waits for the test, so the page's checking state lasts as long as the test needs it.
    window.addEventListener("cairn-release-login-reply", () => {
      loginReplyReleased = true;
      const release = releaseLoginReply;
      releaseLoginReply = undefined;
      release?.();
    });

    window.addEventListener("cairn-release-pane-resize-reply", () => {
      const release = releaseResizeReply;
      releaseResizeReply = undefined;
      browserWindow.__cairnPaneResizeReplyHeld = false;
      release?.();
    });

    if (installOptions.kind === "terminal") {
      browserWindow.__cairnPaneAttachMessages = [];
      browserWindow.__cairnPaneResizeMessages = [];
      browserWindow.__cairnPaneResizeReplies = [];
      browserWindow.__cairnPaneSocketTrace = [];
      browserWindow.__cairnPaneResizeReplyHeld = false;
      const renderedColumns: number[] = [];
      renderedColumns.push = (...columns: number[]): number => {
        const count = Array.prototype.push.apply(renderedColumns, columns);
        window.dispatchEvent(new Event("cairn-xterm-render"));
        return count;
      };
      browserWindow.__cairnPaneXtermRenderedColumns = renderedColumns;
      browserWindow.__cairnPaneResizeRevertsTo = installOptions.revertResizeTo;
      if (installOptions.emitNativeRows) {
        const fittedRows: number[] = [];
        fittedRows.push = (...rows: number[]): number => {
          const count = Array.prototype.push.apply(fittedRows, rows);
          window.dispatchEvent(new Event("cairn-terminal-fit"));
          return count;
        };
        browserWindow.__cairnPaneFitRows = fittedRows;
      }
    }

    class FakeSidecarSocket {
      public static readonly CONNECTING = 0;
      public static readonly OPEN = 1;
      public static readonly CLOSING = 2;
      public static readonly CLOSED = 3;
      public readonly CONNECTING = 0;
      public readonly OPEN = 1;
      public readonly CLOSING = 2;
      public readonly CLOSED = 3;
      public readonly url: string;
      public readonly protocol = "cairn-auth-v1";
      public readonly extensions = "";
      public binaryType: BinaryType = "blob";
      public bufferedAmount = 0;
      public readyState = FakeSidecarSocket.CONNECTING;
      public onopen: ((event: Event) => void) | null = null;
      public onmessage: ((event: MessageEvent) => void) | null = null;
      public onerror: ((event: Event) => void) | null = null;
      public onclose: ((event?: CloseEvent) => void) | null = null;

      public constructor(url: string | URL, protocols?: string | string[]) {
        this.url = String(url);
        void protocols;
        currentSocket = { drop: () => this.drop() };
        globalThis.setTimeout(() => {
          this.readyState = FakeSidecarSocket.OPEN;
          this.onopen?.(new Event("open"));
        }, 0);
      }

      public send(payload: string | ArrayBufferLike | Blob | ArrayBufferView): void {
        if (typeof payload !== "string") {
          throw new TypeError("the terminal fixture accepts text frames only");
        }
        if (installOptions.kind === "terminal") {
          const sentMessage = JSON.parse(payload) as { readonly type?: unknown };
          browserWindow.__cairnPaneSocketTrace?.push(`sent:${String(sentMessage.type)}`);
        }
        if (installOptions.kind === "login") {
          this.sendLoginMessage(payload);
          return;
        }
        this.sendTerminalMessage(
          JSON.parse(payload) as Record<string, unknown>,
          installOptions,
        );
      }

      public close(): void {
        this.readyState = FakeSidecarSocket.CLOSED;
        paneStreamStranded = false;
        if (installOptions.kind === "terminal") {
          this.onclose?.(new CloseEvent("close", { code: 1000, reason: "fixture closed" }));
        }
      }

      public drop(): void {
        this.readyState = FakeSidecarSocket.CLOSED;
        paneStreamStranded = false;
        this.onclose?.(new CloseEvent("close", { code: 1006, reason: "fixture dropped the connection" }));
      }

      public addEventListener(): void {}
      public removeEventListener(): void {}
      public dispatchEvent(): boolean {
        return true;
      }

      private sendTerminalMessage(
        message: Record<string, unknown>,
        terminalOptions: Extract<FakeSidecarSocketOptions, { readonly kind: "terminal" }>,
      ): void {
        if (message.type === "pane.detach") {
          paneStreamStranded = false;
          sendPaneOutput = undefined;
          if (terminalOptions.detachNotFound === true) {
            this.deliver({ type: "error", requestId: message.requestId, code: "not-found", message: "Attachment expired" });
            return;
          }
          this.deliver({ type: "pane.detached", requestId: message.requestId, paneId: message.paneId,
            ...(message.sessionId === undefined ? { occurrenceId: message.occurrenceId } : { sessionId: message.sessionId }) });
          return;
        }
        if (message.type === "hello") {
          this.deliver({
            type: "hello.ack",
            requestId: message.requestId,
            // Echoes the client's own offer, so a protocol bump never strands this fake.
            protocolVersion: (message.protocolVersions as { max: number }).max,
            protocolVersions: message.protocolVersions,
            capabilities: [],
            ownerId: "fixture-owner",
          });
          return;
        }
        if (message.type === "pane.resize") {
          this.sendPaneResizeMessage(message, terminalOptions);
          return;
        }
        if (message.type === "pane.attach") {
          this.sendPaneAttachMessage(message, terminalOptions);
        }
      }

      private sendPaneResizeMessage(
        message: Record<string, unknown>,
        terminalOptions: Extract<FakeSidecarSocketOptions, { readonly kind: "terminal" }>,
      ): void {
        browserWindow.__cairnPaneResizeMessages?.push(message);
        const mode = browserWindow.__cairnPaneResizeMode;
        if (mode === "silent") {
          return;
        }
        const desktopGeometry = browserWindow.__cairnPaneResizeRevertsTo;
        const requested = message.geometry as { width: number; height: number };
        // herdr applies the resize when no desktop client holds the pane, and restores the
        // desktop split's size when one does. The connector reads back rows only, so the
        // width it reports comes from the request (connector daemon/resize.ts confirmedGeometry).
        const settledHeight = desktopGeometry?.height ?? requested.height;
        const confirmsColumns = terminalOptions.confirmsColumns === true && desktopGeometry !== undefined;
        const reply: Record<string, unknown> = mode === "refused"
          ? { type: "error", requestId: message.requestId, code: "stale-owner", message: "Resize refused" }
          : terminalOptions.resizeSettlementFixture === undefined
          ? {
              type: "pane.resized",
              requestId: message.requestId,
              nodeId: message.nodeId,
              paneId: message.paneId,
              geometry: {
                width: confirmsColumns
                  ? desktopGeometry.width
                  : requested.width + (terminalOptions.resizeReplyWidthOffset ?? 0),
                height: settledHeight,
              },
              outcome: settledHeight === requested.height ? "applied" : "reverted",
              requested,
              ...(confirmsColumns ? {} : { confirmed: "rows" }),
            }
          : {
              ...terminalOptions.resizeSettlementFixture,
              requestId: message.requestId,
              nodeId: message.nodeId,
              paneId: message.paneId,
            };
        browserWindow.__cairnPaneResizeReplies?.push(reply);
        if (mode !== undefined || (terminalOptions.deferFirstResizeReply === true && !firstResizeReplyDeferred)) {
          firstResizeReplyDeferred = true;
          browserWindow.__cairnPaneResizeReplyHeld = true;
          releaseResizeReply = () => this.deliver(reply);
          return;
        }
        appliedGeometry = requested;
        this.deliver(reply);
      }

      private sendPaneAttachMessage(
        message: Record<string, unknown>,
        terminalOptions: Extract<FakeSidecarSocketOptions, { readonly kind: "terminal" }>,
      ): void {
        browserWindow.__cairnPaneAttachMessages?.push(message);
        if (terminalOptions.failFirstAttachWithResync === true && !attachFailureSent) {
          attachFailureSent = true;
          this.deliver({ type: "error", requestId: message.requestId,
            code: "resync-required", message: "Baseline unavailable" });
          return;
        }
        const geometry = (message.geometry as { width: number; height: number } | undefined)
          ?? terminalOptions.unsizedAttachGeometry;
        if (geometry === undefined) {
          return;
        }
        if (resizeSendsStillFail) {
          resizeSendsStillFail = false;
          this.readyState = FakeSidecarSocket.CLOSED;
        }
        if ((terminalOptions.deferSnapshotForAttach !== undefined
          && terminalOptions.deferSnapshotForAttach === browserWindow.__cairnPaneAttachMessages?.length)
          || (terminalOptions.deferInitialSnapshot === true && !initialSnapshotDeferred)) {
          initialSnapshotDeferred = true;
          return;
        }
        const desktopWidth = browserWindow.__cairnPaneResizeRevertsTo?.width;
        const rows = Array.from(
          { length: geometry.height },
          (_unusedValue, rowIndex) => {
            const rowText = rowIndex === 60 ? "NATIVE FOOTER" : `row ${String(rowIndex + 1)}`;
            // A desktop-held pane is only that wide, so its lines end there regardless of the requested width.
            return desktopWidth === undefined
              ? rowText
              : `${rowText} `.padEnd(Math.min(desktopWidth, geometry.width), "=");
          },
        );
        if (terminalOptions.emitNativeRows) {
          window.dispatchEvent(new CustomEvent("cairn-native-rows", { detail: { height: geometry.height } }));
        }
        const snapshotEpoch = terminalOptions.epochMode === "incrementing"
          ? ++paneEpoch
          : 1;
        let outputSequence = 0;
        sendPaneOutput = paneStreamStranded ? undefined : (text) => {
          outputSequence += 1;
          this.deliver({
            type: "pane.output",
            paneId: message.paneId,
            epoch: snapshotEpoch,
            sequence: outputSequence,
            full: false,
            geometry: browserWindow.__cairnPaneResizeMode === undefined ? geometry : appliedGeometry,
            epochReason: "resubscribe",
            data: btoa(text),
          });
        };
        paneScreenRows = geometry.height;
        const snapshotBytes = terminalOptions.emptySnapshots === true
          ? new Uint8Array()
          : printedLines !== undefined
            ? new TextEncoder().encode(`\u001b[2J${drawPrintedScreen(geometry.height)}`)
            : browserWindow.__cairnPaneResizeMode !== undefined
                && geometry.width === appliedGeometry?.width && lastPaneOutput !== undefined
              ? new TextEncoder().encode(lastPaneOutput)
              : new TextEncoder().encode(`${rows.join("\r\n")}\r\n${terminalOptions.initialOutput ?? ""}`);
        const snapshotText = Array.from(
          snapshotBytes,
          (byteValue) => String.fromCharCode(byteValue),
        ).join("");
        this.deliver({
          type: "pane.snapshot",
          requestId: message.requestId,
          paneId: message.paneId,
          epoch: snapshotEpoch,
          sequence: 0,
          truncated: false,
          full: true,
          geometry,
          epochReason: "resubscribe",
          data: btoa(snapshotText),
        });
      }

      private sendLoginMessage(payload: string): void {
        if (installOptions.kind !== "login" || installOptions.requestedScenario === "timeout") {
          return;
        }

        const helloMessage = JSON.parse(payload) as { requestId: string };
        releaseLoginReply = () => {
          if (installOptions.kind !== "login") {
            return;
          }
          if (installOptions.requestedScenario === "malformed-reply") {
            this.onmessage?.({ data: { malformed: true } } as MessageEvent);
            return;
          }

          if (installOptions.requestedScenario === "mismatched-request-id") {
            this.onmessage?.({
              data: JSON.stringify({
                type: "hello.ack",
                requestId: `${helloMessage.requestId}-mismatch`,
                protocolVersion: installOptions.acceptedVersion,
                protocolVersions: {
                  min: installOptions.acceptedVersion,
                  max: installOptions.acceptedVersion,
                },
                capabilities: [],
                ownerId: installOptions.connectionOwnerId,
              }),
            } as MessageEvent);
            return;
          }

          if (installOptions.requestedScenario === "transport-failed") {
            this.readyState = FakeSidecarSocket.CLOSED;
            this.onerror?.(new Event("error"));
            this.onclose?.();
            return;
          }

          if (installOptions.requestedScenario === "accepted") {
            this.onmessage?.({
              data: JSON.stringify({
                type: "hello.ack",
                requestId: helloMessage.requestId,
                protocolVersion: installOptions.acceptedVersion,
                protocolVersions: {
                  min: installOptions.acceptedVersion,
                  max: installOptions.acceptedVersion,
                },
                capabilities: [],
                ownerId: installOptions.connectionOwnerId,
              }),
            } as MessageEvent);
            return;
          }

          const errorFrame = installOptions.requestedScenario === "credential-refusal"
            ? {
                type: "error",
                requestId: helloMessage.requestId,
                code: "unauthorized",
                message: "temporary failure",
              }
            : {
                type: "error",
                requestId: helloMessage.requestId,
                code: "version-mismatch",
                message: "temporary failure",
                offeredVersions: { min: 10, max: 10 },
                supportedVersions: { min: 9, max: 9 },
              };
          this.onmessage?.({ data: JSON.stringify(errorFrame) } as MessageEvent);
        };
        if (loginReplyReleased) {
          const release = releaseLoginReply;
          releaseLoginReply = undefined;
          globalThis.setTimeout(release, 0);
        }
      }

      private deliver(message: Record<string, unknown>): void {
        if (installOptions.kind === "terminal") {
          browserWindow.__cairnPaneSocketTrace?.push(`reply:${String(message.type)}`);
        }
        globalThis.setTimeout(() => {
          this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(message) }));
        }, 0);
      }
    }

    globalThis.WebSocket = FakeSidecarSocket;
  }, options);
}
