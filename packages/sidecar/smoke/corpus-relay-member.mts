#!/usr/bin/env node
/*
 * The member half of corpus-relay-smoke, run as its own process: dials the uplink, sends one
 * connector.corpus.write, prints the reply it reads back, and exits non-zero if the leg is closed.
 */
import { WebSocket } from "ws";

const [uplinkUrl, subprotocols, hello, request] = process.argv.slice(2);
if (uplinkUrl === undefined || subprotocols === undefined || hello === undefined || request === undefined) {
  process.stderr.write("usage: corpus-relay-member <uplink-url> <subprotocols-json> <hello> <request>\n");
  process.exit(64);
}
const socket = new WebSocket(uplinkUrl, JSON.parse(subprotocols) as string[]);
socket.on("open", () => {
  socket.send(hello);
  socket.send(JSON.stringify({ type: "connector.feed.status", status: "feed-available" }));
  socket.send(request);
});
socket.on("message", (data: Buffer) => {
  const frame = JSON.parse(data.toString("utf8")) as Readonly<{ type?: unknown }>;
  if (frame.type === "connector.corpus.write.reply") {
    process.stdout.write(JSON.stringify(frame));
    socket.close(1000, "done");
  }
});
socket.on("close", (code: number, reason: Buffer) => {
  if (code !== 1000) {
    process.stderr.write(`member leg closed ${String(code)} ${reason.toString("utf8")}\n`);
    process.exit(2);
  }
});
