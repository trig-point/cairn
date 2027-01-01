import { loadConfig } from "@cairn/contract/config";
import { nodeConfigWriteOperations } from "@cairn/contract/config-writer";
import { GATEWAY_NO_CUSTOM_IMAGE, isGatewayImageStep, preOpenImageFor, preOpenImageItem, permitsGatewayStep, type GatewayStepRequest } from "@cairn/contract/host-move";
import { readRecordEntries } from "@cairn/contract/host-record";
import { createWindowsConfigWriteOperations } from "@cairn/host-service";
import { sendMoveItems } from "@cairn/host-service/move-transfer";
import { dialMovePipe } from "@cairn/host-service/move-pipe-client";
import { withGatewayCheckHelpers } from "./gateway-move-check-helpers.ts";
import { GATEWAY_IMAGE_CLEANUP } from "@cairn/contract/protocol";
import { gatewayMoveDockerSteps } from "./gateway-move-docker-steps.ts";
import { sendGatewayMove } from "./gateway-move-stream.ts";
import { unpackGateway } from "./gateway-move-unpack.ts";
import { createLoggedDockerAdapter } from "./setup-command-runner.ts";

export async function transferGatewayMachine(request: GatewayStepRequest, environment: NodeJS.ProcessEnv,
  signal: AbortSignal, progress: () => void) {
  const { daemon, connector } = await loadConfig({ environment });
  const entries = await readRecordEntries(environment);
  const entry = entries.findLast(candidate => candidate.role === "gateways");
  if (isGatewayImageStep(request.step) && connector !== undefined && permitsGatewayStep(request, daemon.nodeId, entries)) {
    const record = preOpenImageFor(request);
    if (record === undefined) return { step: request.step, note: GATEWAY_NO_CUSTOM_IMAGE };
    const { exportImage, stagePreOpenCodexImage } = await import("./gateway-move-images.ts");
    const adapter = createLoggedDockerAdapter({ platform: process.platform, architecture: process.arch, environment, signal: new AbortController().signal });
    if (request.step === "try-image" && process.argv[3] === GATEWAY_IMAGE_CLEANUP) {
      await withGatewayCheckHelpers(environment, adapter, [], () => Promise.resolve(), record.imageId);
    } else if (request.step === "send-image") {
      const { output, result } = await exportImage(adapter, record.imageId, signal);
      try {
        await sendMoveItems({ record, dial: dialMovePipe(environment), signal }, [{ name: preOpenImageItem(record), chunks: output }]);
      } finally { output.destroy(); await result; }
    } else {
      const refused = await stagePreOpenCodexImage(environment, adapter, record.imageId, process.stdin, signal);
      if (refused !== undefined) return { refused };
    }
    return { step: request.step };
  }
  if ((request.step !== "pack" && request.step !== "unpack") || connector === undefined || entry?.outcome !== "open"
    || !permitsGatewayStep(request, daemon.nodeId, entries)) {
    return { refused: "The local gateway record does not permit this move step." };
  }
  const platform = process.platform;
  const dockerHost = connector.modelGateway?.mode === "gateway" ? connector.modelGateway.dockerHost ?? null : null;
  const dockerContext = { platform, architecture: process.arch, environment, signal: new AbortController().signal };
  const steps = gatewayMoveDockerSteps({
    entry, environment, dockerHost, operations: platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations,
    dockerAt: host => createLoggedDockerAdapter(dockerContext, undefined, () => host),
    print: progress, progress: { write: progress, isTerminal: false },
  });
  const connectorStateRoot = connector.paths.stateRoot;
  if (request.step === "pack") {
    await steps.packSource({ connector, connectorStateRoot, signal }, input =>
      sendGatewayMove({ record: entry, dial: dialMovePipe(environment), signal }, input));
  } else {
    await steps.unpackStopped({ input: process.stdin, connectorStateRoot, platform, signal }, unpackGateway);
  }
  return { step: request.step };
}
