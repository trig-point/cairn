import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

export type ClaudeProfileDiscovery = Readonly<{
  rulesDirectory: string;
  pluginDirectory: string;
  namespace: string;
  rules: string;
  skills: readonly string[];
  references: readonly string[];
}>;

const run = promisify(execFile);
const MAX_REQUEST_BYTES = 16 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

type Probe = (
  discovery: ClaudeProfileDiscovery, executable: string, expectedVersion: string, signal: AbortSignal, observe?: ProbeObserver,
) => Promise<void>;
type ProbeObserver = Readonly<{
  onDiscovery?: (sameHome: Probe) => Promise<void>;
  onComplete?: () => void;
  skillMarker?: (skill: string) => string;
  reference?: Readonly<{ path: string; marker: string }>;
  hook?: HookProbe;
}>;
type Tool = Readonly<{ name: string; input: Record<string, string> }>;
type HookProbe = Readonly<{
  tool: Tool;
  expected: string;
  settings: Readonly<Record<string, unknown>>;
  permission: "default" | "bypass";
}>;

const HOOK_PROBE_COMMAND = "printf CAIRN_PROFILE_PROBE > profile-probe.txt";
const HOOK_PROBE_DENY = `Bash(${HOOK_PROBE_COMMAND})`;
const HOOK_PROBE_TIMEOUT_SECONDS = 1;

export function hookCommand(...args: readonly string[]): string {
  return args.map(argument => "'" + argument.replaceAll("'", "'\\''") + "'").join(" ");
}

export function claudeBlockingSettings(deny: readonly string[], registrations: readonly { tool: string; command: string }[]) {
  return {
    permissions: { deny },
    hooks: { PreToolUse: registrations.map(({ tool, command }) => ({
      matcher: tool, hooks: [{ type: "command", command, timeout: HOOK_PROBE_TIMEOUT_SECONDS }],
    })) },
  };
}

export function claudeDiscoveryFlags(discovery: Pick<ClaudeProfileDiscovery, "rulesDirectory" | "pluginDirectory">): readonly string[] {
  return ["--add-dir", discovery.rulesDirectory, "--plugin-dir", discovery.pluginDirectory];
}

export const CLAUDE_DISCOVERY_ENV = "CLAUDE_CODE_ADDITIONAL_DIRECTORIES_CLAUDE_MD";

export async function probeClaudeBlockingRegistration(
  discovery: ClaudeProfileDiscovery, executable: string, version: string, signal: AbortSignal,
  command: string, deny: readonly string[], permission: HookProbe["permission"],
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-claude-registration-"));
  try {
    await mkdir(join(root, ".claude"), { mode: 0o700 });
    const tool = { name: "WebFetch", input: { url: "http://127.0.0.1", prompt: "Run the isolated profile fixture." } };
    await discover(root, discovery, executable, version, signal, {
      hook: { tool, permission, expected: "Cairn profile denied this tool.",
        settings: claudeBlockingSettings([], [{ tool: tool.name, command }]) },
    });
    await discover(root, discovery, executable, version, signal, {
      hook: { tool, permission, expected: "No such tool available: WebFetch",
        settings: claudeBlockingSettings(deny, [{ tool: tool.name, command: hookCommand(join(root, "missing")) }]) },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

export async function probeClaudeProfileHooks(
  discovery: ClaudeProfileDiscovery, executable: string, version: string, signal: AbortSignal, dispatcher: string, node: string,
  permission: HookProbe["permission"], faults = false,
): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-claude-hooks-"));
  try {
    await mkdir(join(root, ".claude"), { mode: 0o700 });
    const fixture = join(root, "scratch-policy.json");
    const content = JSON.stringify({ handler: "scratch-probe" }) + "\n";
    await writeFile(fixture, content, { mode: 0o400 });
    const digest = createHash("sha256").update(content).digest("hex");
    const invoked = hookCommand(node, dispatcher, fixture, digest, "scratch-probe", "Bash");
    const check = (command: string, deny: readonly string[], expected: string) => discover(root, discovery, executable, version, signal, {
      hook: { tool: { name: "Bash", input: { command: HOOK_PROBE_COMMAND, description: "Run the isolated profile fixture" } },
        expected, permission, settings: claudeBlockingSettings(deny, [{ tool: "Bash", command }]) },
    });
    await check(invoked, [], "Cairn profile denied this tool.");
    const missing = hookCommand(join(root, "missing"));
    await check(missing, [HOOK_PROBE_DENY], "Permission to use Bash");
    if (faults) {
      const unreadable = join(root, "unreadable");
      await writeFile(unreadable, "#!/bin/sh\nexit 2\n", { mode: 0o700 });
      await chmod(unreadable, 0);
      const unstartable = join(root, "unstartable");
      await writeFile(unstartable, "#!/nonexistent\n", { mode: 0o700 });
      for (const broken of [hookCommand(unreadable), hookCommand(unstartable), "/bin/cat /dev/zero >/dev/null"]) {
        await check(broken, [HOOK_PROBE_DENY], "Permission to use Bash");
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function messages(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_REQUEST_BYTES) throw new Error("Claude discovery request exceeded its size limit.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response: ServerResponse, turn: number, tool: Tool | undefined): void {
  const stop = tool === undefined ? "end_turn" : "tool_use";
  const block = tool === undefined
    ? { type: "text", text: "" }
    : { type: "tool_use", id: `toolu_probe_${turn}`, name: tool.name, input: {} };
  const delta = tool === undefined
    ? { type: "text_delta", text: "Discovery complete." }
    : { type: "input_json_delta", partial_json: JSON.stringify(tool.input) };
  response.writeHead(200, { "content-type": "text/event-stream" });
  const emit = (type: string, body: Record<string, unknown>) =>
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
  emit("message_start", { message: {
    id: `msg_probe_${turn}`, type: "message", role: "assistant", model: "claude-sonnet-4-6",
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 },
  } });
  emit("content_block_start", { index: 0, content_block: block });
  emit("content_block_delta", { index: 0, delta });
  emit("content_block_stop", { index: 0 });
  emit("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 2 } });
  emit("message_stop", {});
  response.end();
}

function escaped(text: string): string {
  return JSON.stringify(text).slice(1, -1);
}

export async function probeClaudeProfileDiscovery(
  discovery: ClaudeProfileDiscovery,
  executable: string,
  expectedVersion: string,
  signal: AbortSignal,
  observe: ProbeObserver = {},
): Promise<void> {
  if (process.platform !== "darwin") throw new Error("Claude profile discovery is unqualified on this platform.");
  const root = await mkdtemp(join(tmpdir(), "cairn-claude-discovery-"));
  try {
    await mkdir(join(root, ".claude"), { mode: 0o700 });
    await discover(root, discovery, executable, expectedVersion, signal, observe);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function discover(
  root: string,
  discovery: ClaudeProfileDiscovery,
  executable: string,
  expectedVersion: string,
  signal: AbortSignal,
  observe: ProbeObserver = {},
): Promise<void> {
  const config = join(root, ".claude");
  const cwd = await mkdtemp(join(root, "workspace-"));
  const apiKey = randomUUID();
  let turn = 0;
  let failure: unknown;
  let complete = false;
  const names = discovery.skills.map(skill => `${discovery.namespace}:${skill}`);
  const tools: Tool[] = [];
  const hook = observe.hook;
  const settingsPath = hook === undefined ? undefined : join(cwd, "hook-probe.json");
  if (settingsPath !== undefined && hook !== undefined) {
    await writeFile(settingsPath, JSON.stringify(hook.settings), { mode: 0o600 });
    tools.push(hook.tool);
  }
  // The install probe lists skills without invoking any shell snippets they contain.
  if (observe.reference !== undefined) {
    if (!discovery.references.includes(observe.reference.path)) throw new Error("Claude discovery reference is outside the profile.");
    tools.push(...names.map(skill => ({ name: "Skill", input: { skill } })));
    tools.push({ name: "Read", input: { file_path: join(discovery.pluginDirectory, observe.reference.path) } });
  }
  const server = createServer((request, response) => {
    if (request.method !== "POST" || request.url?.split("?")[0] !== "/v1/messages"
      || request.headers["x-api-key"] !== apiKey) {
      response.writeHead(404).end();
      return;
    }
    void (async () => {
      const payload = await messages(request);
      if (turn === 0) {
        const rules = escaped(discovery.rules.trim());
        const nativePath = escaped(join(discovery.rulesDirectory, "CLAUDE.md"));
        if (!payload.includes(`Contents of ${nativePath}`) || !payload.includes(rules)) {
          throw new Error("Claude did not discover the pinned rules.");
        }
        await observe.onDiscovery?.((...args) => discover(root, ...args));
      } else if (hook !== undefined) {
        const history = JSON.parse(payload) as { messages: { content?: Record<string, unknown>[] }[] };
        const result = history.messages.at(-1)?.content?.find(block => block["type"] === "tool_result" &&
          block["tool_use_id"] === "toolu_probe_1");
        if (result?.["is_error"] !== true || !JSON.stringify(result["content"])?.includes(escaped(hook.expected))) {
          throw new Error("Claude did not refuse the probe action.");
        }
      } else {
        const previous = tools[turn - 1];
        const skill = discovery.skills[turn - 1];
        const marker = previous?.name === "Skill"
          ? `Base directory for this skill: ${join(discovery.pluginDirectory, "skills", skill!)}`
          : observe.reference?.marker;
        if (marker === undefined || !payload.includes(escaped(marker)) ||
          (skill !== undefined && observe.skillMarker !== undefined && !payload.includes(escaped(observe.skillMarker(skill))))) {
          throw new Error("Claude did not read the pinned skill or reference.");
        }
      }
      const tool = tools[turn];
      turn += 1;
      reply(response, turn, tool);
      if (tool === undefined) complete = true;
    })().catch(error => {
      failure = error;
      response.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"Discovery refused."}}');
    });
  });
  const environment = {
    HOME: root, USERPROFILE: root, CLAUDE_CONFIG_DIR: config,
    [CLAUDE_DISCOVERY_ENV]: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    ANTHROPIC_API_KEY: apiKey,
  };
  try {
    const version = await run(executable, ["--version"], { cwd, env: environment, signal, windowsHide: true });
    if (version.stdout.trim() !== `${expectedVersion} (Claude Code)`) throw new Error("Claude Code version is unqualified.");
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("Claude discovery server did not bind.");
    const allowed = hook !== undefined ? `Skill,${hook.tool.name}` : observe.reference === undefined ? "Skill" : "Skill,Read";
    const result = await run(executable, [
      "--print", "--verbose", "--output-format", "stream-json", "--model", "claude-sonnet-4-6",
      "--setting-sources", "user", ...claudeDiscoveryFlags(discovery),
      ...(settingsPath === undefined ? [] : ["--settings", settingsPath]),
      ...(hook?.permission === "bypass" ? ["--dangerously-skip-permissions"] : []),
      "--tools", allowed, "--allowedTools", allowed, "--strict-mcp-config", "--", "Run the profile discovery check.",
    ], {
      cwd, env: { ...environment, ANTHROPIC_BASE_URL: `http://127.0.0.1:${address.port}` },
      signal, maxBuffer: MAX_OUTPUT_BYTES, windowsHide: true,
    }).catch(() => { throw failure instanceof Error ? failure : new Error("Claude discovery process failed."); });
    const events = result.stdout.trimEnd().split("\n").map(line => JSON.parse(line) as Record<string, unknown>);
    const init = events.find(event => event["type"] === "system" && event["subtype"] === "init");
    const skills: unknown = init?.["skills"];
    if (!Array.isArray(skills) || !names.every(name => skills.includes(name))) {
      throw new Error("Claude did not discover the pinned skills.");
    }
    const outcome = events.at(-1);
    if (!complete || outcome?.["type"] !== "result" || outcome["is_error"] !== false) {
      throw new Error("Claude discovery did not complete.");
    }
    if (hook !== undefined && await readFile(join(cwd, "profile-probe.txt")).then(() => true, error => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
      throw error;
    })) throw new Error("Claude performed the prohibited probe action.");
    observe.onComplete?.();
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
