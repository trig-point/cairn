import type { ModelGatewayDockerAdapter } from "../../src/model-gateway-runtime.ts";

/** A machine with no docker on PATH: every command fails to start, so nothing reaches a real daemon. */
export const ABSENT_DOCKER: ModelGatewayDockerAdapter = {
  run: () => Promise.resolve({ exitCode: 127, stdout: "", spawnErrorCode: "ENOENT" }),
  hostPath: (path) => Promise.resolve(path),
};
