#!/usr/bin/env node
/*
 * The MCP host's stand-in for corpus-relay-member-smoke, run as its own process: writes one request
 * line to the connector's relay socket and prints the reply line it reads back.
 */
import { connect } from "node:net";

const [socketPath, requestLine] = process.argv.slice(2);
if (socketPath === undefined || requestLine === undefined) {
  process.stderr.write("usage: corpus-relay-client <socket-path> <request-json>\n");
  process.exit(64);
}
const client = connect(socketPath);
let reply = "";
client.on("connect", () => client.write(`${requestLine}\n`));
client.on("data", (chunk: Buffer) => {
  reply += chunk.toString("utf8");
});
client.on("end", () => process.stdout.write(reply));
client.on("error", (error: Error) => {
  process.stderr.write(`relay socket error: ${error.message}\n`);
  process.exit(2);
});
