import { randomBytes } from "node:crypto";
import WebSocket from "ws";
import { startSelfRevokeListener } from "../../src/self-revoke.ts";
import { shutdownConnector } from "../../src/bin.ts";
import { webSocketUplink } from "../../src/uplink/socket.ts";
import { shutdownFixture } from "./shutdown-fixture.mts";

const socketPath = process.argv[2]!;
const uplinkUrl = process.argv[3]!;
const credential = { nodeId: "revoke-member", secret: randomBytes(32).toString("hex") };
const connector = shutdownFixture({
  credential, uplinkUrl,
  socketFactory: (url, protocols) => webSocketUplink(new WebSocket(url, [...protocols])),
  onDiagnostic: (message) => {
    if (message === `connector admitted as node ${credential.nodeId}`) process.send?.(credential);
  },
  onRevoked: () => {
    shutdown.arm(true);
    void shutdown.run().then(() => process.disconnect());
  },
});
const listener = await startSelfRevokeListener(socketPath, credential.secret, (request) => connector.revokeSelf(request));
const shutdown = shutdownConnector({
  connectorStop: () => connector.stop(), relayClose: () => listener.close(),
  gatewayStop: () => undefined, codexStop: () => undefined,
});
connector.start();
