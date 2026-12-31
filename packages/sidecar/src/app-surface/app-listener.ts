import { constants } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { createServer } from "node:https";
import type { Duplex } from "node:stream";
import type { AppListenerConfig } from "@cairn/contract/config";
import { createProfileStoragePrivacy } from "@cairn/host-service";
import { APP_PATH, appError, parseRequestTarget, type AppRequestHandler } from "./request.ts";

const windowsPrivacy = createProfileStoragePrivacy();

async function readPrivatePem(path: string, field: "certPath" | "keyPath") {
  try {
    if (!(await lstat(path)).isFile()) throw new Error("Expected a regular file");
    const windows = process.platform === "win32";
    const flags = constants.O_RDONLY | (windows ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = await open(path, flags);
    try {
      const info = await file.stat({ bigint: true });
      if (!info.isFile()) throw new Error("Expected a regular file");
      const owned = windows
        ? await windowsPrivacy.judge(path, "file", info)
        : process.geteuid?.() === Number(info.uid) && (info.mode & 0o477n) === 0o400n;
      if (!owned) throw new Error("Expected an owner-only file");
      return await file.readFile();
    } finally {
      await file.close();
    }
  } catch (error) {
    throw new Error(`App listener TLS ${field} must be a readable, owner-only regular file`, { cause: error });
  }
}

export async function createAppListener(config: AppListenerConfig | undefined, hasRouter: boolean, serve: AppRequestHandler) {
  if (config === undefined) return undefined;
  if (!hasRouter) throw new Error("App listener requires the app router");
  const cert = await readPrivatePem(config.certPath, "certPath");
  const key = await readPrivatePem(config.keyPath, "keyPath");
  const server = makeServer();
  function makeServer() {
    try {
      return createServer({ cert, key }, (request, response) => {
        const target = parseRequestTarget(request);
        const prefix = `${APP_PATH}/`;
        if (target === null || !target.path.startsWith(prefix) || !/^v\d+(?:\/|$)/u.test(target.path.slice(prefix.length))) {
          return appError(response, "not_found");
        }
        serve(request, response, target);
      });
    } catch (error) {
      throw new Error("App listener TLS certificate or private key is invalid", { cause: error });
    }
  }
  const sockets = new Set<Duplex>();
  server.on("clientError", (_error, socket) => socket.destroy());
  server.on("connection", socket => {
    sockets.add(socket);
    socket.once("close", () => { sockets.delete(socket); });
  });
  const close = () => new Promise<void>((resolve, reject) => {
    server.close(error => {
      if (error && (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") reject(error);
      else resolve();
    });
    for (const socket of sockets) socket.destroy();
  });
  return { server, close, bindHost: config.bindHost, port: config.port };
}
