#!/usr/bin/env node
import { fstatSync } from "node:fs";
import { createInterface } from "node:readline";

// Node reports isFIFO and isSocket as false on Windows, so a pipe there is read from the mode bits.
function isPipe(descriptor: number): boolean {
  const stats = fstatSync(descriptor);
  return process.platform === "win32" ? (stats.mode & 0o170000) === 0o010000 : stats.isFIFO() || stats.isSocket();
}

const input = createInterface({input: process.stdin});
for await (const line of input) {
  const request = JSON.parse(line) as {id?: number; method: string};
  if (request.id === undefined) continue;
  const result = request.method === "initialize"
    ? {serverInfo: {version: "test"}}
    : {content: [{type: "text", text: JSON.stringify({fd: process.env.CAIRN_PUBLISHER_LIFETIME_FD, pipe: isPipe(3)})}]};
  process.stdout.write(`${JSON.stringify({jsonrpc: "2.0", id: request.id, result})}\n`);
}
