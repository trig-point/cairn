import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ContentBlock } from "@modelcontextprotocol/sdk/types.js";
import { CORPUS_MEMBER_READ_DEADLINE_MS } from "@cairn/contract/fleet";
import { MESSAGE_LIMIT, startToolProcess } from "./seat-stdio.ts";

export function connectCorpus(server: string, settings: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; inSeatSession?: boolean }) {
  const client = new Client({ name: "cairn-critic", version: "1" });
  const buffer = new ReadBuffer({ maxBufferSize: MESSAGE_LIMIT });
  let connection: ReturnType<typeof startToolProcess> | undefined;
  const transport: Transport = {
    start() {
      return new Promise<void>((resolve) => {
        connection = startToolProcess({
          ...settings, command: process.execPath, args: [server],
          disconnected() { buffer.clear(); transport.onclose?.(); },
          receive(chunk) {
            buffer.append(chunk);
            for (let message = buffer.readMessage(); message; message = buffer.readMessage()) {
              transport.onmessage?.(message);
            }
          },
        });
        resolve();
      });
    },
    close() { connection?.close(); return Promise.resolve(); },
    send(message) {
      return new Promise<void>((resolve, reject) => {
        if (!connection) { reject(new Error("Corpus connection unavailable")); return; }
        connection.send(serializeMessage(message));
        resolve();
      });
    },
  };
  // Outlasts the corpus host's own limit, so its refusal arrives instead of a timeout.
  const options = { timeout: CORPUS_MEMBER_READ_DEADLINE_MS + 5_000, signal: settings.signal };
  const ready = client.connect(transport, options);
  void ready.catch(() => connection?.close());
  return {
    close() { connection?.close(); },
    async callTool(name: string, args: Record<string, unknown>) {
      if (name !== "aidb_search" && name !== "aidb_get") throw new Error("Corpus tool unavailable");
      await ready;
      const answer = await client.callTool({ name, arguments: args }, undefined, options);
      if (!Array.isArray(answer.content)) throw new Error("Corpus read failed");
      const text = (answer.content as ContentBlock[]).map((block) => block.type === "text" ? block.text : "").join("\n").trim();
      if (answer.isError) throw new Error(text || "Corpus read failed");
      return text;
    },
  };
}
