import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";

// Stands in for the pinned mux: `status` prints the scenario's status, and `serve` answers tool calls with the scenario's replies, or never answers `initialize` if told to hang.
const [, , scenarioFile, mode] = process.argv;
const scenario = JSON.parse(readFileSync(scenarioFile, "utf8"));
if (mode === "status") {
  console.log(JSON.stringify(scenario.status));
  process.exit(0);
}
createInterface({ input: process.stdin }).on("line", line => {
  const message = JSON.parse(line);
  if (!("id" in message)) return;
  let result;
  if (message.method === "initialize" && scenario.hangInitialize === true) return;
  if (message.method === "initialize") result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: "mux-fixture", version: "1" } };
  else {
    const reply = scenario.tools[message.params.name];
    result = { ...reply.isError === true ? { isError: true } : {}, content: [{ type: "text", text: reply.text }] };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
});
