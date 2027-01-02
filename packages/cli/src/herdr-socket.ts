import { lstat, unlink } from "node:fs/promises";
import { connect } from "node:net";

/** `stale` is only this user's socket that refused a connection; `other` is any entry that is not one of this user's sockets. */
export type HerdrSocketState = "absent" | "stale" | "live" | "other" | "unreadable";

const SOCKET_PROBE_TIMEOUT_MS = 250;

export async function readHerdrSocket(path: string): Promise<HerdrSocketState> {
  const entry = await herdrSocketEntry(path);
  return typeof entry === "string" ? entry : probe(path);
}

/** Unlinks the socket only when it is stale and is still the same file after the probe. */
export async function removeStaleHerdrSocket(path: string): Promise<HerdrSocketState> {
  const entry = await herdrSocketEntry(path);
  if (typeof entry === "string") return entry;
  const state = await probe(path);
  if (state !== "stale") return state;
  const after = await herdrSocketEntry(path);
  if (typeof after === "string") return after;
  // eslint-disable-next-line cairn/no-rounded-ino -- Unix domain socket check (isSocket + getuid) is POSIX-only.
  if (after.dev !== entry.dev || after.ino !== entry.ino) return "other";
  try { await unlink(path); } catch (error) { return code(error) === "ENOENT" ? "absent" : "unreadable"; }
  return "stale";
}

/** Reads the entry without connecting: a socket of this user, or why it is not one. */
export async function herdrSocketEntry(path: string): Promise<Readonly<{ dev: number; ino: number }> | "absent" | "other" | "unreadable"> {
  try {
    const entry = await lstat(path);
    return entry.isSocket() && entry.uid === process.getuid?.() ? entry : "other";
  } catch (error) { return code(error) === "ENOENT" ? "absent" : "unreadable"; }
}

function probe(path: string): Promise<HerdrSocketState> {
  return new Promise((settle) => {
    const socket = connect(path);
    const finish = (state: HerdrSocketState) => { socket.destroy(); settle(state); };
    // A listener that never answers still holds the path, so a timeout counts as live.
    socket.setTimeout(SOCKET_PROBE_TIMEOUT_MS, () => finish("live"));
    socket.once("connect", () => finish("live"));
    socket.once("error", (error) => finish(code(error) === "ECONNREFUSED" ? "stale" : code(error) === "ENOENT" ? "absent" : "unreadable"));
  });
}

function code(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}
