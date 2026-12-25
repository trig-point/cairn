import { execFile } from "node:child_process";

/** Each process's command line, or undefined where they cannot be read. They can hold keys, so only match them. */
export async function readPosixCommandLines(timeoutMs: number, maxBufferBytes: number): Promise<readonly string[] | undefined> {
  return await new Promise((resolveRead) => {
    execFile("ps", ["-A", "-ww", "-o", "args="], { encoding: "utf8", timeout: timeoutMs, maxBuffer: maxBufferBytes,
      killSignal: "SIGKILL", env: { ...process.env, LC_ALL: "C" }, windowsHide: true }, (error, stdout) => {
      resolveRead(error === null ? stdout.split("\n").filter(line => line !== "") : undefined);
    });
  });
}
