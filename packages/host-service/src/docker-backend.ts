export type DockerProbeResult = Readonly<{ exitCode: number; stdout: string; stderr?: string; spawnErrorCode?: string }>;
export type GatewayDockerBackend = "native" | "wsl";
export type DockerBackendSelection = Readonly<{ backend: GatewayDockerBackend | undefined; result: DockerProbeResult; native: DockerProbeResult; wsl?: DockerProbeResult }>;
export type GatewayDockerTargets = Readonly<{ ids: ReadonlySet<string>; names?: ReadonlySet<string> }>;
export type GatewayDockerProbe = Readonly<{ status: "absent" | "not-installed" | "unavailable"; result: DockerProbeResult }>;
export type GatewayDockerSearch =
  | Readonly<{ kind: "found"; backend: GatewayDockerBackend; matchedBy: "id" | "name" }>
  | Readonly<{ kind: "absent"; native: GatewayDockerProbe; wsl: GatewayDockerProbe }>
  | Readonly<{ kind: "unavailable"; native: GatewayDockerProbe; wsl: GatewayDockerProbe }>;

const CONTAINER_LIST_ARGS = ["container", "ls", "--all", "--no-trunc", "--format", "{{.ID}}\t{{.Names}}"] as const;
const WSL_DOCKER_PRESENT_ARGS = ["--exec", "sh", "-c", "if command -v docker >/dev/null 2>&1; then echo installed; else echo missing; fi"] as const;

function spawnErrorCodeOf(error: unknown): string | undefined {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : undefined;
}

function classifyListing(result: DockerProbeResult, targets: GatewayDockerTargets): Readonly<{ match: "id" | "name" }> | GatewayDockerProbe {
  if (result.exitCode !== 0) return { status: result.spawnErrorCode === "ENOENT" ? "not-installed" : "unavailable", result };
  let nameMatched = false;
  for (const line of result.stdout.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const [rawId = "", rawName = ""] = trimmed.split("\t");
    const id = rawId.trim();
    const name = rawName.trim();
    if (id.length > 0 && targets.ids.has(id)) return { match: "id" };
    if (name.length > 0 && targets.names?.has(name) === true) nameMatched = true;
  }
  return nameMatched ? { match: "name" } : { status: "absent", result };
}

async function resolveWslPresence(
  probe: (program: string, argumentsList: readonly string[]) => Promise<DockerProbeResult>,
  wsl: GatewayDockerProbe,
): Promise<GatewayDockerProbe> {
  if (wsl.status !== "unavailable" || wsl.result.exitCode === 124) return wsl;
  try {
    const presence = await probe("wsl.exe", WSL_DOCKER_PRESENT_ARGS);
    if (presence.spawnErrorCode === "ENOENT" || (presence.exitCode === 0 && presence.stdout.trim() === "missing")) {
      return { status: "not-installed", result: presence };
    }
    return presence.exitCode === 124 ? { status: "unavailable", result: presence } : wsl;
  } catch (error) {
    const spawnErrorCode = spawnErrorCodeOf(error);
    return spawnErrorCode === "ENOENT"
      ? { status: "not-installed", result: { exitCode: 127, stdout: "", spawnErrorCode } }
      : { status: "unavailable", result: { ...wsl.result, stderr: error instanceof Error ? error.message : "command failed" } };
  }
}

export async function findGatewayDockerBackend(
  probe: (program: string, argumentsList: readonly string[]) => Promise<DockerProbeResult>,
  targets: GatewayDockerTargets,
): Promise<GatewayDockerSearch> {
  const inspect = async (program: string, argumentsList: readonly string[]): Promise<Readonly<{ match: "id" | "name" }> | GatewayDockerProbe> => {
    try { return classifyListing(await probe(program, argumentsList), targets); }
    catch (error) {
      const spawnErrorCode = spawnErrorCodeOf(error);
      return {
        status: spawnErrorCode === "ENOENT" ? "not-installed" : "unavailable",
        result: { exitCode: 127, stdout: "", stderr: error instanceof Error ? error.message : "command failed", ...(spawnErrorCode === undefined ? {} : { spawnErrorCode }) },
      };
    }
  };
  const native = await inspect("docker", CONTAINER_LIST_ARGS);
  if ("match" in native && native.match === "id") return { kind: "found", backend: "native", matchedBy: "id" };
  const wslListing = await inspect("wsl.exe", ["--exec", "docker", ...CONTAINER_LIST_ARGS]);
  if ("match" in wslListing && wslListing.match === "id") return { kind: "found", backend: "wsl", matchedBy: "id" };
  if ("match" in native) return { kind: "found", backend: "native", matchedBy: "name" };
  if ("match" in wslListing) return { kind: "found", backend: "wsl", matchedBy: "name" };
  const wsl = await resolveWslPresence(probe, wslListing);
  return native.status !== "unavailable" && wsl.status !== "unavailable"
    ? { kind: "absent", native, wsl } : { kind: "unavailable", native, wsl };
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
