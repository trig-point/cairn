import { spawn } from "node:child_process";
import { PassThrough, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { DockerStream } from "./model-gateway-runtime.ts";

const STDERR_TAIL_BYTES = 4096;

/** `output` ends only after a clean exit and errors otherwise, so a cut stream never reads as complete. */
export function runDockerStream(program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, input?: Readable, signal?: AbortSignal): DockerStream {
  const output = new PassThrough();
  const child = spawn(program, [...argumentsList], { env: environment, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], signal, killSignal: "SIGKILL", windowsHide: true });
  let errors = Buffer.alloc(0);
  let failure: Error | undefined;
  child.on("error", (error) => { failure = error; });
  child.stderr!.on("data", (chunk: Buffer) => { errors = Buffer.concat([errors, chunk]).subarray(-STDERR_TAIL_BYTES); });
  // `pipe` holds the source back while the reader is slow.
  child.stdout!.pipe(output, { end: false });
  // A reader that gives up must not leave the program blocked on a full pipe.
  output.on("close", () => {
    if (child.exitCode === null) child.kill("SIGKILL");
    child.stdout!.destroy();
    child.stderr!.destroy();
  });
  // A paused reader would otherwise keep the program's output full, and "close" would never come.
  const stop = () => output.destroy(new Error("Stopped."));
  signal?.addEventListener("abort", stop, { once: true });
  child.on("close", () => signal?.removeEventListener("abort", stop));
  let fed: Promise<void> = Promise.resolve();
  if (input !== undefined) {
    child.stdin!.on("error", (error) => { failure ??= error; });
    // A source that fails kills the program: a closed stdin would otherwise read as a complete input.
    fed = pipeline(input, child.stdin!).catch((error: unknown) => { failure ??= error instanceof Error ? error : new Error(String(error)); child.kill("SIGKILL"); });
  }
  const result = new Promise<Awaited<DockerStream["result"]>>((resolve) => {
    child.on("close", (code) => {
      void fed.then(() => {
        const exitCode = failure === undefined ? code ?? 1 : code === 0 || code === null ? 1 : code;
        const stderr = errors.toString("utf8").trim() || failure?.message || "";
        if (exitCode === 0) output.end();
        else output.destroy(new Error(`Docker exited with code ${exitCode}${stderr ? `: ${stderr}` : ""}`));
        resolve({ exitCode, stdout: "", stderr });
      });
    });
  });
  // The caller may only watch `result`.
  output.on("error", () => undefined);
  return { output, result };
}
