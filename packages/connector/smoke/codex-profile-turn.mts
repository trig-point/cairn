import { execFile } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { promisify } from "node:util";
import type { CodexProfileOptions } from "../src/codex-profile.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "../test/support/hang-ceiling.mts";
import { CodexAppServer } from "../src/transcript/codex/app-server.ts";

const execute = promisify(execFile);

export async function codexProfileShell(options: CodexProfileOptions, command: string): Promise<string> {
  const { stdout } = await execute("/bin/sh", ["-c", command], {
    cwd: options.cwd, env: options.environment, signal: options.signal, windowsHide: true,
  });
  return stdout.trim();
}

export async function codexProfileTurn(options: CodexProfileOptions, command: string, flags: readonly string[] = [],
  loginProbe?: { observeInput(input: unknown): void; observeStderr(stderr: string): void }): Promise<string> {
  let toolOutput: string | undefined;
  const server = createServer((request, response) => { void (async () => {
    try {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString()) as { input: Array<{ type: string; output?: string }> };
      loginProbe?.observeInput(body.input);
      const output = body.input.find(item => item.type === "function_call_output");
      if (output !== undefined) toolOutput = output.output;
      const item = output === undefined
        ? { type: "function_call", id: "fc_probe", call_id: "call_probe", status: "completed", name: "exec_command",
          arguments: JSON.stringify({ cmd: command, workdir: options.cwd, login: loginProbe !== undefined }) }
        : { type: "message", id: "msg_probe", role: "assistant", status: "completed",
          content: [{ type: "output_text", text: "complete", annotations: [] }] };
      const result = {
        id: output === undefined ? "resp_tool" : "resp_done", object: "response", created_at: 1,
        status: "completed", output: [item], usage: { input_tokens: 20, output_tokens: 8, total_tokens: 28 },
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, data: object) => response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send("response.created", { response: { ...result, status: "in_progress", output: [] } });
      send("response.output_item.added", { output_index: 0, item });
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", { response: result });
      response.end();
    } catch {
      response.writeHead(500).end();
    }
  })(); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const { port } = server.address() as AddressInfo;
    const run = execute(options.executable, [...flags, ...(loginProbe === undefined ? [] : ["--no-daemon"]),
      "exec", "--skip-git-repo-check", "--ephemeral", "-m", "gpt-5.4",
      "--sandbox", "workspace-write", "-c", 'model_provider="fixture"',
      "-c", `model_providers.fixture={name="Profile fixture",base_url="http://127.0.0.1:${port}/v1",wire_api="responses",stream_max_retries=0,request_max_retries=0}`,
      "Run one tool for the profile proof."], { cwd: options.cwd, env: options.environment, signal: options.signal, windowsHide: true });
    run.child.stdin?.end();
    const { stderr } = await run;
    loginProbe?.observeStderr(stderr);
    if (toolOutput === undefined) throw new Error("Native Codex returned no tool output.");
    return toolOutput;
  } finally {
    server.close();
  }
}

export function codexProfileServer(options: CodexProfileOptions): CodexAppServer {
  return new CodexAppServer({ executablePath: options.executable, configArgs: options.configArgs ?? [], codexHome: options.codexHome, codexHomeSource: "config",
    workingDirectory: options.cwd, env: options.environment, idleStopMilliseconds: CONNECTOR_TEST_HANG_CEILING_MS, clientVersion: "0.1.0",
    timer: { setTimeout, clearTimeout: handle => clearTimeout(handle as NodeJS.Timeout) }, onDiagnostic: () => undefined });
}

export async function codexProfileHookIdentity(options: CodexProfileOptions, index: number) {
  const server = codexProfileServer(options);
  try {
    const result = await server.call({ method: "hooks/list", params: { cwds: [options.cwd] },
      signal: options.signal, remainingMs: () => CONNECTOR_TEST_HANG_CEILING_MS }) as { data: Array<{ hooks: Array<{ currentHash: string; key: string }> }> };
    const native = result.data[0]?.hooks[index];
    if (native === undefined) throw new Error("Missing exact Codex hook");
    return native;
  } finally {
    await server.stopAndWaitForExit();
  }
}
