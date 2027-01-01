export type DockerProbeResult = Readonly<{ exitCode: number; stdout: string; stderr?: string }>;
export type GatewayDockerBackend = "native" | "wsl";
export type DockerBackendSelection = Readonly<{ backend: GatewayDockerBackend | undefined; result: DockerProbeResult; native: DockerProbeResult; wsl?: DockerProbeResult }>;
export type GatewayDockerProbe = Readonly<{ status: "absent" | "unavailable"; result: DockerProbeResult }>;
export type GatewayDockerSearch =
  | Readonly<{ kind: "found"; backend: "native" }>
  | Readonly<{ kind: "found"; backend: "wsl"; native: GatewayDockerProbe }>
  | Readonly<{ kind: "not-found"; native: GatewayDockerProbe; wsl: GatewayDockerProbe }>;

const CONTAINER_LIST_ARGS = ["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}"] as const;

export async function findGatewayDockerBackend(
  probe: (program: string, argumentsList: readonly string[]) => Promise<DockerProbeResult>,
  containerIds: ReadonlySet<string>,
): Promise<GatewayDockerSearch> {
  const inspect = async (program: string, argumentsList: readonly string[]): Promise<"found" | GatewayDockerProbe> => {
    try {
      const result = await probe(program, argumentsList);
      if (result.exitCode !== 0) return { status: "unavailable", result };
      return result.stdout.split(/\r?\n/u).some((id) => { const trimmed = id.trim(); return trimmed.length > 0 && containerIds.has(trimmed); })
        ? "found" : { status: "absent", result };
    } catch (error) {
      return { status: "unavailable", result: { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : "command failed" } };
    }
  };
  const native = await inspect("docker", CONTAINER_LIST_ARGS);
  if (native === "found") return { kind: "found", backend: "native" };
  const wsl = await inspect("wsl.exe", ["--exec", "docker", ...CONTAINER_LIST_ARGS]);
  return wsl === "found" ? { kind: "found", backend: "wsl", native } : { kind: "not-found", native, wsl };
}

export function createDockerBackendSelector(
  probe: (program: string, argumentsList: readonly string[]) => Promise<DockerProbeResult>,
): () => Promise<DockerBackendSelection> {
  let selection: Promise<DockerBackendSelection> | undefined;
  const inspect = async (program: string, argumentsList: readonly string[]): Promise<DockerProbeResult> => {
    try { return await probe(program, argumentsList); }
    catch (error) { return { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : "command failed" }; }
  };
  return () => selection ??= (async (): Promise<DockerBackendSelection> => {
    const native = await inspect("docker", ["info", "--format", "{{.ServerVersion}}"]);
    if (native.exitCode === 0 && native.stdout.trim().length > 0) return { backend: "native", result: native, native };
    const wsl = await inspect("wsl.exe", ["--exec", "docker", "info", "--format", "{{.ServerVersion}}"]);
    if (wsl.exitCode === 0 && wsl.stdout.trim().length > 0) return { backend: "wsl", result: wsl, native, wsl };
    return { backend: undefined, result: { exitCode: 1, stdout: "" }, native, wsl };
  })().then((chosen) => {
    // Failed discovery must not prevent a later operation from finding Docker.
    if (chosen.backend === undefined) selection = undefined;
    return chosen;
  });
}
