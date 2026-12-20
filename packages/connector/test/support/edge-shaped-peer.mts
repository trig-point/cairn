import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { decodeSocketText, serializeFrame } from "@cairn/contract/fleet";
import { WebSocket, WebSocketServer } from "ws";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./hang-ceiling.mts";
import { waitUntil } from "./settle.mts";

const LOOPBACK_HOST = "127.0.0.1";

export type EdgeShapedPeer = Readonly<{
  server: WebSocketServer;
  url: string;
  received: string[];
  awaitConnection: () => Promise<WebSocket>;
  echo: (nonce: string) => void;
}>;

export async function edgeShapedPeer(): Promise<EdgeShapedPeer> {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0, autoPong: true });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const received: string[] = [];
  let peerSocket: WebSocket | undefined;
  server.on("connection", (socket) => {
    peerSocket = socket;
    socket.on("message", (data) => received.push(decodeSocketText(data)));
  });
  const serverPort = (server.address() as AddressInfo).port;
  return {
    server,
    url: `ws://${LOOPBACK_HOST}:${String(serverPort)}`,
    received,
    awaitConnection: async () => {
      assert.equal(await waitUntil(() => peerSocket !== undefined, CONNECTOR_TEST_HANG_CEILING_MS), true, "the peer accepted");
      return peerSocket as WebSocket;
    },
    echo: (nonce) => peerSocket?.send(serializeFrame({ type: "connector.heartbeat.ack", nonce })),
  };
}

export async function closePeer(peer: EdgeShapedPeer): Promise<void> {
  for (const client of peer.server.clients) client.terminate();
  await new Promise<void>((resolve) => peer.server.close(() => resolve()));
}
