import { readFileSync, writeFileSync } from "node:fs";
import { appendFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";

const { serverName, tools, publication, replay, indexStatus, indexStatusError, cwdFile } = JSON.parse(readFileSync(`${process.argv[1]}.json`, "utf8"));
// A test stalls initialization for good by writing a CWD to the .stall file; a trailing * stalls every CWD with that prefix.
function stalled() {
  try {
    const target = readFileSync(`${process.argv[1]}.stall`, "utf8");
    return target.endsWith("*") ? process.cwd().startsWith(target.slice(0, -1)) : target === process.cwd();
  } catch { return false; }
}
for await (const line of createInterface({ input: process.stdin })) {
  const message = JSON.parse(line);
  if (!("id" in message)) continue;
  let result;
  if (message.method === "initialize") {
    if (cwdFile !== undefined) writeFileSync(cwdFile, process.cwd());
    if (stalled()) await new Promise(() => undefined);
    if (publication) await appendFile(`${publication.calls}.boots`, `${process.pid}\n`);
    result = { protocolVersion: "2024-11-05", capabilities: { tools: {} }, serverInfo: { name: serverName, version: "1" } };
  } else if (message.method === "tools/list") result = { tools };
  else if (message.params?.name === "index_status" && indexStatus !== undefined) result = { ...indexStatusError === true ? { isError: true } : {}, content: [{ type: "text", text: indexStatus }] };
  else if (replay && message.method === "tools/call") {
    const replies = JSON.parse(await readFile(replay.repliesPath, "utf8"));
    await appendFile(replay.calls, `${JSON.stringify(message.params)}\n`);
    if (replies.hang === message.params.name) continue;
    result = replies[message.params.name];
  } else if (publication && message.method === "tools/call") {
    const { name, arguments: args } = message.params;
    await appendFile(publication.calls, `${JSON.stringify({ name, args, configHome: process.env.XDG_CONFIG_HOME })}\n`);
    if (name === "aidb_write") {
      const { aidbWrite } = await import(publication.writeModule);
      result = { content: [{ type: "text", text: JSON.stringify(await aidbWrite({ relativePath: args.relative_path, content: args.content, source: args.source, aidbRoot: publication.root })) }] };
    } else if (name === "aidb_get") {
      try {
        const body = await readFile(join(publication.root, args.relative_path), "utf8");
        result = JSON.parse(await readFile(publication.hitPath, "utf8"));
        const text = result.content[0].text;
        const bodyStart = text.indexOf("\n\n", text.indexOf("note: ")) + 2;
        const bodyEnd = text.lastIndexOf("\n\nread root:");
        if (bodyStart < 2 || bodyEnd < bodyStart) throw new Error("Captured aidb_get envelope is malformed.");
        result.content[0].text = text.slice(0, bodyStart) + body + text.slice(bodyEnd);
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
        result = JSON.parse(await readFile(publication.notFoundPath, "utf8"));
      }
    } else throw new Error(`Unexpected publication tool: ${name}`);
  } else {
    // Node adds NODE_V8_COVERAGE to every child while coverage runs, and no launch allowlist can remove it.
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => name !== "NODE_V8_COVERAGE"));
    result = { content: [{ type: "text", text: JSON.stringify({ env, pid: process.pid }) }] };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }));
}
