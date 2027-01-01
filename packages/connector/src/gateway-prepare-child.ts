import { spawn } from "node:child_process";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { GATEWAY_PREPARE_CANCEL, GATEWAY_PREPARE_COMMAND } from "@cairn/contract/protocol";
import { gatewayPrepareReplySchema, type GatewayPrepareFacts, type GatewayStepRequest } from "@cairn/contract/host-move";
// Allow Docker cleanup to finish its bounded inspections and removal retries before killing the child.
export const GATEWAY_PREPARE_CANCEL_LIMIT_MILLISECONDS = 65 * 60_000;
export class GatewayPrepareRefusal extends Error {}
export function runGatewayPrepareChild(cli: string, request: GatewayStepRequest, signal: AbortSignal, clock: RetryClock = systemRetryClock): Promise<GatewayPrepareFacts> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, GATEWAY_PREPARE_COMMAND], { stdio: ["ignore", "ignore", "pipe", "ipc"], windowsHide: true });
    child.stderr?.resume();
    let reply: unknown, failure: unknown;
    const send = (message: GatewayStepRequest | typeof GATEWAY_PREPARE_CANCEL) => {
      if (child.connected) child.send(message, error => {
        if (error === null) return;
        failure = error;
        if (child.connected) child.disconnect();
      });
    };
    const watchdog = new AbortController();
    let stopping = false;
    let forced = false;
    const kill = () => { forced = true; child.kill("SIGKILL"); };
    const stop = () => {
      if (stopping) return;
      stopping = true;
      send(GATEWAY_PREPARE_CANCEL);
      void clock.wait(GATEWAY_PREPARE_CANCEL_LIMIT_MILLISECONDS, watchdog.signal).then(
        () => { if (!watchdog.signal.aborted) kill(); },
        (error: unknown) => { if (!watchdog.signal.aborted) { failure = error; kill(); } },
      );
    };
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", error => {
      failure = error;
      if (child.pid === undefined) {
        signal.removeEventListener("abort", stop);
        watchdog.abort();
        reject(error);
      }
    });
    child.once("spawn", () => { if (signal.aborted) stop(); else send(request); });
    child.once("message", value => { reply = value; });
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      watchdog.abort();
      if (forced) {
        reject(new GatewayPrepareRefusal("Gateway prepare did not stop in time. A check helper may remain. Retry the check or run cairn role-move end.", { cause: failure }));
        return;
      }
      const parsed = gatewayPrepareReplySchema.safeParse(reply);
      if (parsed.success && "refused" in parsed.data) reject(new GatewayPrepareRefusal(parsed.data.refused));
      else if (signal.aborted) reject(new GatewayPrepareRefusal("The gateway prepare was stopped."));
      else if (code !== 0 || failure !== undefined || !parsed.success) {
        reject(new Error("The gateway prepare process did not finish.", { cause: failure }));
      } else if (!("step" in parsed.data) || parsed.data.step !== request.step) reject(new Error("The prepare reply names a different step."));
      else resolve(parsed.data);
    });
  });
}
