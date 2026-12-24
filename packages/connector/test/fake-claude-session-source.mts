import type { ClaudeSessionFileSource } from "../src/claude-session-status.ts";

export type FakeSource = ClaudeSessionFileSource & { opened: string[]; tableReads: number };

/** A pid is alive exactly while the fake table lists it, so a test kills or reuses a pid by editing the map. */
export function fakeSource(
  files: Readonly<Record<string, string>>,
  startedAtByPid: Map<number, number> | "unreadable" = new Map(),
  listing: "ok" | "fails" = "ok",
): FakeSource {
  const opened: string[] = [];
  const source: FakeSource = {
    opened,
    tableReads: 0,
    listFileNames: () => listing === "fails"
      ? Promise.reject(new Error("EACCES: sessions directory"))
      : Promise.resolve(Object.keys(files)),
    readFile: (fileName) => {
      opened.push(fileName);
      return Promise.resolve(files[fileName]);
    },
    readProcessStartTimes: () => {
      source.tableReads += 1;
      return Promise.resolve(startedAtByPid === "unreadable" ? undefined : new Map(startedAtByPid));
    },
    isAlive: (pid) => startedAtByPid !== "unreadable" && startedAtByPid.has(pid),
  };
  return source;
}
