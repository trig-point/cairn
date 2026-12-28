import { connect } from "node:net";
import { CAIRN_CREATED_LABEL } from "./model-gateway-record.ts";

export const PROBE_PORT = 8080;

/** Such a Docker publishes its ports on the other computer's loopback, so they cannot be read from here. */
export const isSshDocker = (adapter: Readonly<{ commandPrefix?: string }>) => adapter.commandPrefix?.startsWith("docker --host ssh://") === true;

/** A throwaway that ends by itself and leaves no container. `command` must end it, for a run that is killed. */
export const probeArguments = (name: string, publish: string, entrypoint: string, image: string, command: readonly string[], options: readonly string[] = []) =>
  ["run", "--detach", "--rm", "--init", "--name", name, "--label", CAIRN_CREATED_LABEL, ...options, "--publish", publish, "--entrypoint", entrypoint, image, ...command];

/** Everything that uses a gateway dials it on 127.0.0.1 of its own machine, so that is where the port must answer. */
export async function answersOnLoopback(port: number, nonce: string, clock: Readonly<{ now: () => number; wait: (milliseconds: number) => Promise<void> }>,
  end: number, stopped: () => void): Promise<boolean> {
  do {
    if (await reads(port, nonce)) return true;
    stopped();
    await clock.wait(250);
  } while (clock.now() < end);
  return false;
}

function reads(port: number, expected: string): Promise<boolean> {
  return new Promise((resolve) => {
    let text = "";
    const socket = connect(port, "127.0.0.1");
    // A forwarder can accept and then say nothing.
    socket.setTimeout(1_000, () => socket.destroy());
    socket.on("data", (chunk) => { text += chunk.toString("utf8"); if (text.includes(expected)) socket.destroy(); });
    socket.on("error", () => socket.destroy());
    socket.on("close", () => resolve(text.includes(expected)));
  });
}
