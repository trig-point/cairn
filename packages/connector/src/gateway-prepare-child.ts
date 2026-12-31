import { spawn } from "node:child_process";
import { GATEWAY_PREPARE_CANCEL, GATEWAY_PREPARE_COMMAND, gatewayPrepareReplySchema, type GatewayPrepareFacts, type GatewayStepRequest } from "@cairn/contract/host-move";

export function runGatewayPrepareChild(cli: string, request: GatewayStepRequest, signal: AbortSignal): Promise<GatewayPrepareFacts> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, GATEWAY_PREPARE_COMMAND], { stdio: ["ignore", "ignore", "ignore", "ipc"], windowsHide: true });
    let reply: unknown;
    let failure: unknown;
    const send = (message: GatewayStepRequest | typeof GATEWAY_PREPARE_CANCEL) => {
      if (child.connected) child.send(message, error => {
        if (error === null) return;
        failure = error;
        if (child.connected) child.disconnect();
      });
    };
    const stop = () => send(GATEWAY_PREPARE_CANCEL);
    signal.addEventListener("abort", stop, { once: true });
    child.on("error", error => {
      failure = error;
      if (child.pid === undefined) {
        signal.removeEventListener("abort", stop);
        reject(error);
      }
    });
    child.once("spawn", () => { if (signal.aborted) stop(); else send(request); });
    child.once("message", value => { reply = value; });
    child.once("exit", code => {
      signal.removeEventListener("abort", stop);
      const parsed = gatewayPrepareReplySchema.safeParse(reply);
      if (code !== 0 || failure !== undefined || !parsed.success) {
        reject(new Error("The gateway prepare process did not finish.", { cause: failure }));
      } else if ("refused" in parsed.data) reject(new Error(parsed.data.refused));
      else if (signal.aborted || parsed.data.step !== request.step) reject(new Error("The prepare reply names a different step."));
      else resolve(parsed.data);
    });
  });
}
