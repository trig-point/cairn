import { customCodexImageIdSchema } from "@cairn/contract/host-move-view";
import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { GATEWAY_IMAGE_CLEANUP, GATEWAY_PREPARE_CANCEL, GATEWAY_PREPARE_COMMAND } from "@cairn/contract/protocol";
import { GATEWAY_NO_CUSTOM_IMAGE, GATEWAY_TRANSFER_PROGRESS, isGatewayImageStep, preOpenImageFor, GATEWAY_TRANSFER_STOPPED, gatewayPrepareReplySchema, gatewayTransferReplySchema, isGatewayTransfer, permitsGatewayStep, type GatewayPrepareFacts, type GatewayStepRequest } from "@cairn/contract/host-move";
import { readRecordEntries } from "@cairn/contract/host-record";
import { dialMovePipe } from "@cairn/host-service/move-pipe-client";
import { receiveGatewayMove, type createMoveReceiver } from "@cairn/host-service/move-transfer";
// Allow Docker cleanup to finish its bounded inspections and removal retries before killing the child.
export const GATEWAY_PREPARE_CANCEL_LIMIT_MILLISECONDS = 65 * 60_000;
// Docker archives are uncompressed. Bound the staging space independently of the sender.
const MAX_IMAGE_STAGING_BYTES = 8 * 1024 ** 3;
export class GatewayPrepareRefusal extends Error {}
export function runGatewayPrepareChild(cli: string, request: GatewayStepRequest, signal: AbortSignal, clock: RetryClock = systemRetryClock,
  { input, progress, environment, cleanup }: { input?: Readable; progress?: () => void; environment?: NodeJS.ProcessEnv; cleanup?: boolean } = {}): Promise<GatewayPrepareFacts | typeof GATEWAY_NO_CUSTOM_IMAGE | void> {
  signal.throwIfAborted();
  const transfer = isGatewayTransfer(request.step);
  const needsInput = request.step === "unpack" || (request.step === "try-image" && request.image !== undefined && cleanup !== true);
  if (needsInput !== (input !== undefined)) throw new Error("Gateway unpack requires a verified stream.");
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, GATEWAY_PREPARE_COMMAND, ...cleanup === true ? [GATEWAY_IMAGE_CLEANUP] : []], { env: environment, stdio: [input === undefined ? "ignore" : "pipe", "ignore", "ignore", "ipc"], windowsHide: true });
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
    const stdin = child.stdin;
    stdin?.on("error", error => { failure = error; });
    const piped = input === undefined || stdin === null ? undefined : pipeline(input, stdin, { signal }).catch((error: unknown) => {
      failure = error;
      if (child.exitCode === null && child.signalCode === null) stop();
    });
    child.on("message", value => {
      if (transfer && value === GATEWAY_TRANSFER_PROGRESS) progress?.();
      else if (value !== null && typeof value === "object" && "trialImageLeft" in value && !("step" in value)) {
        const image = customCodexImageIdSchema.safeParse(value.trialImageLeft);
        if (image.success) process.stderr.write(`Could not remove trial image ${image.data}.\n`);
      } else reply = value;
    });
    child.once("close", code => {
      signal.removeEventListener("abort", stop);
      watchdog.abort();
      void Promise.resolve(piped).then(() => finish(code));
    });
    function finish(code: number | null) {
      if (forced) {
        const detail = transfer ? "Gateway transfer did not stop in time. Start a new move after going back."
          : "Gateway prepare did not stop in time. A check helper may remain. Retry the check or run cairn role-move end.";
        reject(new GatewayPrepareRefusal(detail, { cause: failure }));
        return;
      }
      const parsed = gatewayPrepareReplySchema.safeParse(reply);
      const moved = transfer ? gatewayTransferReplySchema.safeParse(reply) : undefined;
      if (moved?.success && "refused" in moved.data) reject(new GatewayPrepareRefusal(moved.data.refused, { cause: moved.data.errorClass }));
      else if (!transfer && parsed.success && "refused" in parsed.data) reject(new GatewayPrepareRefusal(parsed.data.refused));
      else if (signal.aborted) reject(new GatewayPrepareRefusal(transfer ? GATEWAY_TRANSFER_STOPPED : "The gateway prepare was stopped."));
      else if (transfer) {
        if (code === 0 && failure === undefined && moved?.success && "step" in moved.data && moved.data.step === request.step
          && (moved.data.note !== undefined) === (isGatewayImageStep(request.step) && request.image === undefined)) resolve(moved.data.note);
        else reject(new Error("The gateway transfer process did not finish.", { cause: failure }));
      }
      else if (code !== 0 || failure !== undefined || !parsed.success) {
        reject(new Error("The gateway prepare process did not finish.", { cause: failure }));
      } else if (!("step" in parsed.data) || parsed.data.step !== request.step) reject(new Error("The prepare reply names a different step."));
      else resolve(parsed.data);
    }
  });
}

export async function runGatewayTransferChild({ cli, request, signal, environment, privateRoot, nodeId, receiverKey, dial, cleanup }: {
  cli: string; request: GatewayStepRequest; signal: AbortSignal; environment: NodeJS.ProcessEnv; privateRoot: string; nodeId: string;
  receiverKey: (fingerprint: string) => Promise<Awaited<ReturnType<typeof createMoveReceiver>> | undefined>; dial?: ReturnType<typeof dialMovePipe>; cleanup?: boolean;
}): Promise<GatewayPrepareFacts | typeof GATEWAY_NO_CUSTOM_IMAGE | void> {
  const image = preOpenImageFor(request);
  if (cleanup === true || request.step === "hold-source" || request.step === "pack" || request.step === "send-image" || (request.step === "try-image" && image === undefined)) {
    return runGatewayPrepareChild(cli, request, signal, undefined, { environment, ...(cleanup === undefined ? {} : { cleanup }) });
  }
  const entries = await readRecordEntries(environment);
  const record = entries.findLast(entry => entry.role === "gateways");
  const fingerprint = image?.receiverKey ?? request.receiverKey;
  if (!permitsGatewayStep(request, nodeId, entries) || fingerprint === undefined ||
    (image === undefined ? record?.outcome !== "open" : !isGatewayImageStep(request.step))) {
    throw new Error("The gateway record does not permit receiving this item.");
  }
  const receiver = await receiverKey(fingerprint);
  if (receiver === undefined) throw Object.assign(new Error("Gateway unpack requires the current receiver."), { code: "MOVE_RECEIVER" });
  return receiveGatewayMove({ record: image ?? record!, dial: dial ?? dialMovePipe(environment), signal,
    ...(image === undefined ? {} : { maxStagingBytes: MAX_IMAGE_STAGING_BYTES }) }, receiver, privateRoot,
  input => runGatewayPrepareChild(cli, request, signal, undefined, { input, environment }));
}
