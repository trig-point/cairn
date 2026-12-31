import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
const CLEARED = ["DOCKER_HOST", "DOCKER_CONTEXT", "DOCKER_TLS_VERIFY", "DOCKER_CERT_PATH", "DOCKER_CONFIG", "WSLENV"];
type Reply = { exitCode: number; stdout: string };
type Run = (program: string, args: string[], input: string, signal: AbortSignal, env: NodeJS.ProcessEnv) => Promise<Reply>;
const failed = { exitCode: 1, stdout: "" };
function runDocker(program: string, args: string[], input: string, signal: AbortSignal, env: NodeJS.ProcessEnv): Promise<Reply> {
  if (signal.aborted) return Promise.resolve(failed);
  return new Promise(resolve => {
    const child = spawn(program, args, { env, signal, killSignal: "SIGKILL", stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const output: Buffer[] = [];
    let bytes = 0;
    child.stdout?.on("data", (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= 4096) output.push(chunk);
      else child.kill("SIGKILL");
    });
    child.on("error", () => resolve(failed));
    child.on("close", code => resolve(code === 0 && bytes <= 4096 ? { exitCode: 0, stdout: Buffer.concat(output).toString("utf8") } : failed));
    if (child.stdin !== null) {
      child.stdin.on("error", () => resolve(failed));
      child.stdin.end(input);
    }
  });
}
const local = (endpoint: string) => /^unix:\/\/\/[\w./ -]+$/u.test(endpoint) || /^npipe:\/\/\/\/\.\/pipe\/[\w.-]+$/iu.test(endpoint);
const contextInspect = ["docker", "context", "inspect", "--format", '{{.Endpoints.docker.Host}}'] as const;
const text = (reply: Reply) => reply.exitCode === 0 ? reply.stdout.trim() : "";
export async function openMuseDocker(signal: AbortSignal, configured: string | undefined, platform = process.platform,
  environment = process.env, launch: Run = runDocker) {
  const values = Object.fromEntries(Object.entries(environment).map(([key, value]) => [key.toUpperCase(), value]));
  if (configured !== undefined || (values.DOCKER_HOST !== undefined && !local(values.DOCKER_HOST))) return undefined;
  const env = Object.fromEntries(Object.entries(environment).filter(([name]) => !CLEARED.includes(name.toUpperCase())));
  const invoke = (program: string, args: string[], input = "", bound = signal, inspectEnv = env) => launch(program, args, input, bound, inspectEnv);
  const context = values.DOCKER_CONTEXT;
  let endpoint = values.DOCKER_HOST ?? "";
  if (context !== undefined || endpoint === "") {
    endpoint = text(await invoke("docker", [...contextInspect.slice(1),
      ...(context === undefined ? [] : ["--", context])], "", signal, { ...env, DOCKER_CONFIG: values.DOCKER_CONFIG }));
    if ((endpoint === "" && (platform !== "win32" || context !== undefined || values.DOCKER_HOST !== undefined)) ||
        (endpoint !== "" && !local(endpoint))) return undefined;
  }
  if (endpoint !== "") {
    const config = await mkdtemp(join(tmpdir(), "cairn-muse-docker-"));
    const run = (args: string[], input: string, bound: AbortSignal) => invoke("docker", ["--host", endpoint, ...args], input, bound, { ...env, DOCKER_CONFIG: config });
    const close = () => rm(config, { recursive: true, force: true });
    if (platform !== "win32" || text(await run(["info", "--format", "{{.ServerVersion}}"], "", signal)) !== "") return { run, close };
    await close();
  }
  if (platform !== "win32" || context !== undefined || values.DOCKER_HOST !== undefined) return undefined;
  const distro = text(await invoke("wsl.exe", ["--exec", "printenv", "WSL_DISTRO_NAME"]));
  if (!/^[A-Za-z0-9_. -]+$/u.test(distro) || distro.startsWith("-")) return undefined;
  const socket = text(await invoke("wsl.exe", ["-d", distro, "--exec", ...contextInspect]));
  if (!socket.startsWith("unix:///") || !local(socket)) return undefined;
  const wsl = (args: string[], input = "", bound = signal) => invoke("wsl.exe", ["-d", distro, "--exec", "env",
    ...CLEARED.flatMap(key => ["-u", key]), ...args], input, bound);
  const config = text(await wsl(["mktemp", "-d", "/tmp/cairn-muse-docker.XXXXXXXX"]));
  if (!/^\/tmp\/cairn-muse-docker\.[A-Za-z0-9]{8}$/u.test(config)) return undefined;
  return {
    run: (args: string[], input: string, bound: AbortSignal) =>
      wsl(["docker", "--config", config, "--host", socket, ...args], input, bound),
    close: async () => {
      const result = await wsl(["rm", "-rf", "--", config], "", AbortSignal.timeout(4000));
      if (result.exitCode !== 0) throw new Error("WSL Docker configuration cleanup failed.");
    },
  };
}
