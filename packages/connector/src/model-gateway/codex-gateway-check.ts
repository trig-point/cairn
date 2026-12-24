import { get } from "node:http";
import { CODEX_BASE_PATH } from "./lane-ingress.ts";

/** Under Codex's default 5 s wait for an auth command, Node's start included. */
const CHECK_MILLISECONDS = 2_000;

/** The HTTP status, or why there is none. */
async function status(port: number, signal: AbortSignal): Promise<number | string> {
  return await new Promise((resolve) => {
    // node:http reads no proxy variables unless asked, so this stays on loopback.
    get({ host: "127.0.0.1", port, path: `${CODEX_BASE_PATH}/models?client_version=0.0.0`, signal }, (response) => {
      response.resume();
      resolve(response.statusCode ?? 0);
    }).on("error", (error: NodeJS.ErrnoException) => resolve(signal.aborted ? "no answer in time" : error.code ?? "not reachable"));
  });
}

/**
 * Codex's auth command for the machine default. It prints a placeholder, which the ingress drops, only
 * when the gateway answers; the connector adds the key, so none is read here.
 */
export async function checkCodexGateway(argument: string | undefined, output: Readonly<{
  print: (text: string) => void; fail: (text: string) => void;
}> = { print: (text) => process.stdout.write(text), fail: (text) => process.stderr.write(text) },
signal: AbortSignal = AbortSignal.timeout(CHECK_MILLISECONDS)): Promise<number> {
  const port = Number(argument);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    output.fail("Cairn gateway check needs a port.\n");
    return 1;
  }
  const answered = await status(port, signal);
  if (answered === 200) {
    output.print("cairn-gateway\n");
    return 0;
  }
  const cause = typeof answered === "number" ? `HTTP ${String(answered)}` : answered;
  output.fail(`Cairn gateway down on 127.0.0.1:${String(port)} (${cause}).\n`);
  return 1;
}
