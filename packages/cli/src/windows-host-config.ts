import { win32 } from "node:path";
import type { CairnConfigInput } from "@cairn/contract/config";
import { isWindowsDrivePath } from "@cairn/host-service";

export function windowsHostConfig(config: CairnConfigInput, herdrDirectory: string, connectorTaskName: string): CairnConfigInput {
  if (config.connector === undefined) throw new Error("missing host connector config");
  const pipeUrl = (filename: string): string => {
    const pipe = `//./pipe/${win32.join(herdrDirectory, filename).replaceAll("\\", "/")}`;
    return `unix:///${encodeURIComponent(pipe.slice(1))}`;
  };
  return {
    ...config,
    daemon: { ...config.daemon, stateFeedUrl: pipeUrl("herdr.sock") },
    connector: {
      ...config.connector,
      daemon: { ...config.connector.daemon, clientSocketUrl: pipeUrl("herdr-client.sock") },
      supervisor: { kind: "windows-task", taskName: connectorTaskName },
    },
  };
}

export function windowsHostPathProblem(path: string | undefined, name: string): string | undefined {
  return path === undefined || !isWindowsDrivePath(win32.normalize(path))
    ? `${name}: Windows scheduled tasks need a local drive path`
    : undefined;
}
