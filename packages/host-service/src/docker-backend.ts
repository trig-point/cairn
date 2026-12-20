export type DockerProbeResult = Readonly<{ exitCode: number; stdout: string; stderr?: string }>;
export type DockerBackendSelection = Readonly<{
  backend: "native" | "wsl" | undefined;
  result: DockerProbeResult;
  native: DockerProbeResult;
  wsl?: DockerProbeResult;
}>;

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
