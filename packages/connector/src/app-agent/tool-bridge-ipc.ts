import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MAXIMUM_TIMER_DELAY_MILLISECONDS } from "@cairn/contract/config";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolResultSchema, type CallToolRequest } from "@modelcontextprotocol/sdk/types.js";
import { authenticateLocalClient, authenticateLocalServer, closeServer, listenOwnerOnly, prepareOwnerOnlySocket } from "../local-socket.ts";
import { startWindowsPrivatePipe } from "../windows-private-pipe.ts";

export type WorkerBinding = { conversationId: string; workerGeneration: number };
export type BridgeEndpoint = WorkerBinding & { address: string; tokenFile: string };

const mcpIdentity = { name: "cairn-tool-bridge", version: "1" };

function domain({ conversationId, workerGeneration }: WorkerBinding) {
  return "cairn-app-tool-bridge-v1:" + Buffer.from(JSON.stringify([conversationId, workerGeneration])).toString("base64url");
}

export async function listenBridge(binding: WorkerBinding, server: Server, disconnected: () => void) {
  const prefix = join(tmpdir(), "cairn-app-");
  const directory = process.platform === "win32" ? prefix + randomUUID() : await mkdtemp(prefix);
  const address = process.platform === "win32" ? `\\\\.\\pipe\\cairn-app-${randomUUID()}` : join(directory, "ipc");
  const tokenFile = join(directory, "token");
  const token = randomBytes(32);
  const sockets = new Set<Socket>();
  let bound = false;
  let ownsDirectory = process.platform !== "win32";
  let closeListener: (() => Promise<void>) | undefined;
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    for (const socket of sockets) socket.destroy();
    try { await closeListener?.(); }
    finally { if (ownsDirectory) await rm(directory, { recursive: true, force: true }); }
  })();
  const accept = (socket: Socket) => {
    sockets.add(socket);
    socket.on("error", () => socket.destroy());
    socket.once("end", () => socket.destroy());
    socket.once("close", () => sockets.delete(socket));
    void (async () => {
      await authenticateLocalClient(socket, token, undefined, domain(binding));
      if (bound || closing !== undefined || socket.destroyed) { socket.destroy(); return; }
      bound = true;
      server.onerror = () => socket.destroy();
      socket.once("close", () => {
        disconnected();
        void server.close().catch(error => process.emitWarning("Tool bridge protocol close failed", { detail: String(error) }));
      });
      await server.connect(new StdioServerTransport(socket, socket));
      socket.resume();
    })().catch((error: unknown) => socket.destroy(error instanceof Error ? error : undefined));
  };
  try {
    const text = token.toString("hex");
    if (process.platform === "win32") {
      const files = createWindowsConfigWriteOperations();
      await files.createPrivateDirectory(directory);
      ownsDirectory = true;
      await files.writeNewFile(tokenFile, text);
      closeListener = (await startWindowsPrivatePipe(address, accept, disconnected)).close;
    } else {
      await chmod(directory, 0o700);
      await writeFile(tokenFile, text, { mode: 0o600, flag: "wx" });
      await prepareOwnerOnlySocket(address, "app-tool-bridge");
      const listener = createServer({ allowHalfOpen: true }, accept);
      await listenOwnerOnly(listener, address);
      closeListener = () => closeServer(listener);
    }
    return { endpoint: { ...binding, address, tokenFile }, close };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function connectBridge(endpoint: BridgeEndpoint) {
  const text = await readFile(endpoint.tokenFile, "utf8");
  if (text.length !== 64 || !/^[a-f0-9]{64}$/u.test(text)) throw new Error("Invalid bridge credential");
  const socket = connect(endpoint.address);
  const client = new Client(mcpIdentity);
  client.onerror = () => socket.destroy();
  socket.on("error", () => socket.destroy());
  socket.once("close", () => {
    void client.close().catch(error => process.emitWarning("Tool bridge connection close failed", { detail: String(error) }));
  });
  try {
    await once(socket, "connect");
    await authenticateLocalServer(socket, Buffer.from(text, "hex"), undefined, domain(endpoint));
    const connecting = client.connect(new StdioServerTransport(socket, socket));
    socket.resume();
    await connecting;
    return {
      call: (call: CallToolRequest["params"], signal: AbortSignal) =>
        client.request({ method: "tools/call", params: call }, CallToolResultSchema, { signal, timeout: MAXIMUM_TIMER_DELAY_MILLISECONDS }),
      close: () => socket.destroy(),
    };
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
