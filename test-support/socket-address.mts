import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { posix } from "node:path";

export type SocketFixtureAddress = Readonly<{ socketPath: string; socketUrl: string }>;

export function socketFixtureAddress(
  platform: NodeJS.Platform,
  socketName = `cairn-${randomUUID()}.sock`,
  temporaryDirectory = tmpdir(),
): SocketFixtureAddress {
  const isWindows = platform === "win32";
  const socketPath = isWindows
    ? `//./pipe/${socketName}`
    : posix.join(temporaryDirectory, socketName);
  const socketUrl = isWindows
    ? `unix:///${encodeURIComponent(socketPath.slice(1))}`
    : `unix://${socketPath}`;

  return {
    socketPath,
    socketUrl,
  };
}
