import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import fc from "fast-check";
import {
  HERDR_DAEMON_PROTOCOL_VERSION,
  HerdrDaemonClient,
  type DaemonSocket,
} from "../src/index.ts";

const ALLOW_INPUT = { admit: () => ({ kind: "ok" as const }) };
const FROZEN_CLOCK = (): number => 0;

class FramingSocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  public writtenFrames: string[] = [];

  public connect(): void {
    this.emitter.emit("connect");
  }

  public setEncoding(encoding: BufferEncoding): this {
    void encoding;
    return this;
  }

  public once(event: "connect", listener: () => void): this;
  public once(event: "error", listener: (error: Error) => void): this;
  public once(event: "close", listener: () => void): this;
  public once(
    event: "connect" | "error" | "close",
    listener: (() => void) | ((error: Error) => void),
  ): this {
    this.emitter.once(event, listener);
    return this;
  }

  public on(event: "data", listener: (chunk: string) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  public write(data: string): boolean {
    this.writtenFrames.push(data);
    const request = JSON.parse(data) as { id: string; method: string };
    const result = request.method === "ping"
      ? { type: "pong", protocol: HERDR_DAEMON_PROTOCOL_VERSION }
      : { type: "ok" };
    queueMicrotask(() => {
      this.emitter.emit("data", `${JSON.stringify({ id: request.id, result })}\n`);
    });
    return true;
  }

  public destroy(): this {
    return this;
  }
}

void test("daemon client framing round-trips arbitrary prompt text", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.string(),
          fc.constant("line one\nline two \"quoted\" café 東京"),
        ),
        async (text) => {
          const sockets: FramingSocket[] = [];
          const client = new HerdrDaemonClient({
            nodeId: "node-local",
            stateFeedUrl: "unix:///daemon-socket",
            callDeadlineMs: 100,
            maxReplyFrameBytes: 4_096,
            clock: FROZEN_CLOCK,
            socketFactory: () => {
              const socket = new FramingSocket();
              sockets.push(socket);
              queueMicrotask(() => socket.connect());
              return socket;
            },
          });
          client.setFeedGeneration(1);
          await client.request(
            "node-local",
            "pane.send_text",
            { pane_id: "pane-1", text },
            "ok",
            { admission: ALLOW_INPUT },
          );
          const writtenFrame = sockets[1]?.writtenFrames[0];
          assert.notEqual(writtenFrame, undefined);
          if (writtenFrame === undefined) {
            throw new Error("input request frame was not written");
          }
          assert.equal(writtenFrame.endsWith("\n"), true);
          assert.equal(writtenFrame.slice(0, -1).includes("\n"), false);
          const parsedFrame = JSON.parse(writtenFrame) as {
            method: string;
            params: { text: string };
          };
          assert.equal(parsedFrame.method, "pane.send_text");
          assert.equal(parsedFrame.params.text, text);
        },
      ),
      { numRuns: 100 },
    );
  } finally {
    context.mock.timers.reset();
  }
});
