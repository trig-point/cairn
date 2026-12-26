/** Replaces the page's WebSocket with a recording one that greets, so a pane attaches with no server. */
export function installFakePaneSocket() {
  type Frame = { type: string; requestId: string; [field: string]: unknown };
  const sent: Frame[] = [];
  let closed = 0;
  let holdHello = false;
  let helloAcknowledged = false;
  const sockets: FakeSocket[] = [];
  class FakeSocket {
    static readonly OPEN = 1;
    readyState = 0;
    onopen: ((event: Event) => void) | null = null;
    onmessage: ((event: MessageEvent) => void) | null = null;
    onclose: ((event: CloseEvent) => void) | null = null;
    constructor() {
      sockets.push(this);
      queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event("open")); });
    }
    send(payload: string): void {
      const message = JSON.parse(payload) as Frame;
      if (message.type !== "hello") { sent.push(message); return; }
      if (holdHello) { sent.push(message); return; }
      const versions = message.protocolVersions as { max: number };
      queueMicrotask(() => {
        this.deliver({ type: "hello.ack", requestId: message.requestId, protocolVersion: versions.max,
          protocolVersions: versions, capabilities: [], ownerId: "fixture-owner" });
        helloAcknowledged = true;
      });
    }
    deliver(message: Record<string, unknown>): void { this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent); }
    close(): void { closed += 1; this.readyState = 3; }
    addEventListener(): void {}
    removeEventListener(): void {}
  }
  window.WebSocket = FakeSocket as unknown as typeof WebSocket;
  return {
    sent,
    closed: () => closed,
    holdHello: (): void => { holdHello = true; },
    closeBeforeEvent: (): void => { const socket = sockets.at(-1); if (socket !== undefined) socket.readyState = 3; },
    helloAcknowledged: () => helloAcknowledged,
    drop: (): void => {
      const socket = sockets.at(-1);
      if (socket === undefined) return;
      socket.readyState = 3;
      socket.onclose?.(new CloseEvent("close", { code: 1006 }));
    },
    emit: (message: Record<string, unknown>): void => sockets.at(-1)?.deliver(message),
  };
}
