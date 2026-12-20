import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, readdir, readFile, realpath } from "node:fs/promises";
import { userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { HANG_CEILING_MS } from "./processes.mts";

export const CAPTURE_STAGES = ["inventory", "save", "install", "signins", "machine-check"] as const;
type StageResult = { status: "passed" } | { status: "not-applicable"; gatewayKinds: [] };
type Stage = typeof CAPTURE_STAGES[number];

export async function captureResults(folder: string): Promise<Record<Stage, StageResult>> {
  const results = {} as Record<Stage, StageResult>;
  for (const stage of CAPTURE_STAGES) {
    const expected: StageResult = stage === "save" || stage === "signins" ? { status: "not-applicable", gatewayKinds: [] } : { status: "passed" };
    const result = await readFile(join(folder, `capture-${stage}.json`), "utf8").then(text => JSON.parse(text) as unknown).catch(() => undefined);
    if (!isDeepStrictEqual(result, expected)) throw new Error(`Mac capture stage result refused: ${stage}`);
    results[stage] = expected;
  }
  return results;
}

const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
// SHA-256 of the CAI-4536 guest tool deployed on the runner.
const deployedToolDigest = "d6c10ae5f5726f3cce389cf030b36a74bca8cc73dcd30cd8b9a1bcf49cf3e4d1";

export async function requireCaptureTool(tool: string): Promise<void> {
  const refusal = () => new Error("Mac capture requires the verified CAI-4536 guest tool on this runner");
  const info = await lstat(tool).catch(() => undefined);
  if (!info?.isFile() || info.uid !== userInfo().uid || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
      await realpath(tool).catch(() => undefined) !== tool) throw refusal();
  const bytes = await readFile(tool).catch(() => undefined);
  if (!bytes || digest(bytes) !== deployedToolDigest) throw refusal();
}

const localImageName = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

const imageRefusal = () => new Error("Mac capture image operation refused (MAC_CAPTURE_IMAGE_NOT_LOCAL)");

export const captureNodeId = (capture: string) => "mac-capture-" + capture;

export async function requireLocalCaptureCommand(
  config: { root: string; image: string; namePrefix: string }, driver: "tart" | "guest-tool", args: readonly string[],
): Promise<void> {
  const [command, first, second, third] = args;
  const base = config.namePrefix + "base", guest = config.namePrefix + "run";
  const owned = (name: string | undefined) => name !== undefined && localImageName.test(name)
    && name.startsWith(config.namePrefix) && name !== config.image;
  const exec = first === "-i" ? args.slice(2) : args.slice(1);
  const allowed = driver === "guest-tool"
    ? command === "reset" && args.length === 3 && first === base && second === guest
      || command === "boot" && args.length === 2 && first === guest
    : command === "list" && args.length === 3 && first === "--format" && second === "json"
      || command === "clone" && args.length === 3 && first === config.image && localImageName.test(first) && second === base
      || command === "stop" && args.length === 4 && first === "--timeout" && /^[1-9]\d*$/u.test(second ?? "") && owned(third)
      || command === "delete" && args.length === 2 && owned(first)
      || command === "exec" && exec.length >= 5 && exec[0] === guest && exec[1] === "/bin/zsh" && exec[2] === "-c" && exec[4] === "zsh";
  assert(allowed && owned(base) && owned(guest) && isAbsolute(config.root) && resolve(config.root) === config.root, imageRefusal());
  const store = await privateCaptureImageDirectory(config.root);
  const source = command === "exec" ? exec[0] : command === "stop" ? third : first;
  if (command !== "list") await checkImageEntry(join(store, source!));
  if (command === "clone" || command === "reset") await checkImageEntry(join(store, second!), true);
}

async function checkImageEntry(path: string, mayCreate = false): Promise<void> {
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (mayCreate && error.code === "ENOENT") return undefined;
    throw imageRefusal();
  });
  if (entry && (!entry.isDirectory() || entry.uid !== userInfo().uid || (entry.mode & 0o022) !== 0)) throw imageRefusal();
}

export async function privateCaptureImageDirectory(root: string): Promise<string> {
  const home = join(root, "tart-home"), directory = join(home, "vms");
  for (const path of [root, home, directory]) {
    const info = await lstat(path).catch(() => undefined);
    assert(info?.isDirectory() && info.uid === userInfo().uid && (info.mode & (path === home ? 0o077 : 0o022)) === 0 &&
      await realpath(path).catch(() => undefined) === path, imageRefusal());
  }
  return directory;
}

type RunCaptureCommand = (program: string, args: string[], options?: { signal?: AbortSignal }) =>
  Promise<{ code: number; stdout: string; stderr: string }>;

async function stopCaptureServices(home: string, execute: RunCaptureCommand): Promise<void> {
  const [{ HOST_INSTALL_SERVICE_PREFIX, LEGACY_SNAPSHOT_PRODUCER_LABEL }, { launchdInventory, macRunning }, { createLaunchdServiceManager }] =
    await Promise.all([import("@cairn/contract/install-config"), import("./install-inventory.mts"), import("@cairn/host-service")]);
  const run = async (program: string, args: string[]) => {
    const result = await execute(program, args);
    if (result.code !== 0) throw new Error("Mac capture launch agent command failed");
    return result.stdout;
  };
  const agents = join(home, "Library/LaunchAgents"), domain = "gui/" + userInfo().uid;
  const agentDirectory = await lstat(agents);
  assert(agentDirectory.isDirectory() && agentDirectory.uid === userInfo().uid && await realpath(agents) === agents, "Mac capture launch agents directory is unsafe");
  const labels = (await readdir(agents)).filter(name => name.endsWith(".plist") &&
    (name.startsWith(HOST_INSTALL_SERVICE_PREFIX) || name === LEGACY_SNAPSHOT_PRODUCER_LABEL + ".plist")).map(name => name.slice(0, -6));
  const loaded = launchdInventory(await run("/bin/launchctl", ["list"]));
  if (!["sidecar", "herdr", "connector", "tunnel"].every(name => labels.includes(HOST_INSTALL_SERVICE_PREFIX + name)) ||
      !loaded.every(label => labels.includes(label))) throw new Error("Mac capture launch agents are incomplete");
  const manager = createLaunchdServiceManager({ platform: "darwin", agentsDirectory: agents, runTool: async (program, args, signal) => {
    const result = await execute(program, [...args], signal ? { signal } : undefined);
    return { ...result, exitCode: result.code };
  } });
  for (const label of labels) {
    const path = join(agents, label + ".plist"), info = await lstat(path);
    assert(localImageName.test(label) && info.isFile() && info.nlink === 1 && info.uid === userInfo().uid && (info.mode & 0o022) === 0 &&
      (await run("/usr/bin/plutil", ["-extract", "Label", "raw", "-o", "-", "--", path])).trim() === label, "Mac capture launch agent is unsafe");
    await run("/bin/launchctl", ["disable", domain + "/" + label]);
    await manager.unload(label);
  }
  const disabled = [...(await run("/bin/launchctl", ["print-disabled", domain])).matchAll(/^\s*"([^"]+)"\s*=>\s*(?:true|disabled)\s*$/gmu)].map(match => match[1]);
  assert(labels.every(label => disabled.includes(label)) && (await macRunning(home, run)).length === 0, "Mac capture services did not stop");
}

export const TUNNEL_UNCONFIRMED = "MAC_CAPTURE_TUNNEL_UNCONFIRMED";
export const TUNNEL_UNCONFIRMED_EXIT = 42;

type TunnelIntent = { version?: unknown; attempted?: unknown; reused?: unknown; accountId?: unknown; tunnelId?: unknown; name?: unknown };
type TunnelCredentials = { AccountTag?: unknown; TunnelID?: unknown };
const tunnelUuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;

export const LEFTOVER_UNRESOLVED = "MAC_CAPTURE_LEFTOVER_UNRESOLVED";
export const LEFTOVER_UNRESOLVED_EXIT = 43;
const accountOrRecordId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{32}$/u.test(value);
type Tunnel = { id: string; account_tag: string; name: string; status: string; deleted_at: string | null };
type Page = { total_count?: number; total_pages?: number; page?: number };
type Reply<Value> = { result: Value; result_info?: Page };
async function captureCloudflare(token: string, request: typeof fetch) {
  assert(token);
  const { SETUP_CLOUDFLARE_API } = await import("@cairn/contract/config");
  const signal = AbortSignal.timeout(HANG_CEILING_MS);
  return async <Value,>(path: string, method = "GET", allowMissing = false): Promise<Reply<Value | null>> => {
    const response = await request(SETUP_CLOUDFLARE_API + path, { method, headers: { Authorization: "Bearer " + token }, redirect: "error", signal });
    const body = await response.json() as Reply<Value> & { success?: unknown; errors?: { code?: unknown }[] };
    if (allowMissing && response.status === 404 && body.success === false && body.result === null &&
        Array.isArray(body.errors) && body.errors.length === 1 && body.errors[0]?.code === 1003) return { result: null };
    assert(response.ok && body.success === true && Array.isArray(body.errors) && body.errors.length === 0 && "result" in body && body.result !== null);
    return body;
  };
}
const tunnelPath = (account: string, id: string) => "/accounts/" + account + "/cfd_tunnel/" + id;
const deletedAt = (value: unknown) => {
  const stamp = typeof value === "string" && /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/u.exec(value);
  return Boolean(stamp && new Date(stamp[1] + "Z").toISOString().slice(0, 19) === stamp[1]);
};
async function confirmTunnelDeletion(call: Awaited<ReturnType<typeof captureCloudflare>>, account: string, id: string): Promise<string> {
  const path = tunnelPath(account, id);
  await call(path, "DELETE", true);
  const { result } = await call<Tunnel>(path, "GET", true);
  assert(result === null || result.id === id && result.account_tag === account && deletedAt(result.deleted_at));
  return id;
}
function completePage<Value>({ result, result_info: info }: Reply<Value[] | null>): Value[] {
  assert(Array.isArray(result) && (info === undefined || info && typeof info === "object" && (info.page ?? 1) === 1 &&
    [0, 1].includes(info.total_pages ?? 1) && (info.total_count ?? result.length) === result.length));
  return result;
}
export async function recoverCaptureDns(zone: string, hosts: readonly string[], account: string, tokenFile: string, request = fetch): Promise<void> {
  try {
    const { privateAccessFile, MAC_CAPTURE_DNS_PREFIX } = await import("./install-access.mts");
    assert(isDeepStrictEqual(hosts, ["b", "u"].map(label => label + "-" + MAC_CAPTURE_DNS_PREFIX + "." + zone)) && accountOrRecordId(account));
    const call = await captureCloudflare((await privateAccessFile(tokenFile, false)).bytes.toString().trim(), request);
    type Zone = { id: string; name: string; account: { id: string } };
    const zones = completePage(await call<Zone[]>("/zones?name=" + encodeURIComponent(zone))), selected = zones[0];
    assert(zones.length === 1 && selected?.name === zone && selected.account?.id === account && accountOrRecordId(selected.id));
    const dns = "/zones/" + selected.id + "/dns_records", { SETUP_CLOUDFLARE_TUNNEL_SUFFIX: suffix } = await import("@cairn/contract/config");
    const readHost = async (name: string) => completePage(await call<{ id: string; name: string; type: string; content: string }[]>(dns + "?name=" + encodeURIComponent(name)));
    const records = (await Promise.all(hosts.map(async name => {
      const rows = await readHost(name);
      const row = rows[0];
      if (!row && rows.length === 0) return [];
      assert(rows.length === 1 && row?.name === name && row.type === "CNAME" && accountOrRecordId(row.id) && row.content.endsWith(suffix));
      const id = row.content.slice(0, -suffix.length);
      assert(tunnelUuid.test(id));
      return [{ id, recordId: row.id }];
    }))).flat();
    assert(new Set(records.map(row => row.recordId)).size === records.length);
    // Only capture-owned DNS can authorize deleting a tunnel from an earlier attempt.
    const live = await Promise.all([...new Set(records.map(row => row.id))].map(async id => {
      const path = tunnelPath(account, id), { result } = await call<Tunnel>(path, "GET", true);
      if (result === null) return;
      assert(result.id === id && result.account_tag === account && result.name.startsWith("cairn-mac-capture-") &&
        tunnelUuid.test(result.name.slice("cairn-mac-capture-".length)));
      if (deletedAt(result.deleted_at)) return;
      assert(result.deleted_at === null && ["down", "inactive"].includes(result.status) &&
        completePage(await call<unknown[]>(path + "/connections")).length === 0);
      return id;
    }));
    for (const id of live) if (id) await confirmTunnelDeletion(call, account, id);
    for (const { recordId } of records) assert((await call<{ id: string }>(dns + "/" + recordId, "DELETE")).result?.id === recordId);
    if (records.length) for (const name of hosts) assert((await readHost(name)).length === 0);
  } catch {
    throw new Error(LEFTOVER_UNRESOLVED);
  }
}

export async function finishCapture(
  home: string, work: string, directory: string, capture: { run: string; attempt: string; sha: string; build: string; capture: string },
  run: RunCaptureCommand, request = fetch,
): Promise<void> {
  const [{ privateAccessFile, writePrivateNewFile }, { resolveConfigFilePath }, { resolveHostInstallPaths }] =
    await Promise.all([import("./install-access.mts"), import("@cairn/contract/config"), import("@cairn/contract/install-config")]);
  const read = async (path: string) => (await privateAccessFile(path, false)).bytes;
  const axes = { HOME: home, XDG_CONFIG_HOME: join(directory, "config"), XDG_STATE_HOME: join(directory, "state") };
  const agentPaths = [join(home, ".codex/config.toml"), join(home, ".claude/settings.json"), join(home, ".claude.json")];
  const agentConfigSha256 = await Promise.all(agentPaths.map(async path => {
    const info = await lstat(path);
    assert(info.isFile() && info.uid === userInfo().uid && info.nlink === 1 && await realpath(path) === path, "Mac capture agent config is unsafe");
    await chmod(path, 0o600);
    return digest(await read(path));
  }));
  await stopCaptureServices(home, run);
  let deletedTunnelId: string;
  try {
    const config = JSON.parse((await read(resolveConfigFilePath(axes))).toString()) as {
      daemon?: { nodeId?: unknown }; tunnel?: { id?: unknown; credentialsFile?: unknown };
    };
    const node = config.daemon?.nodeId;
    if (node !== captureNodeId(capture.capture)) throw new Error(TUNNEL_UNCONFIRMED);
    const root = join(resolveHostInstallPaths(axes, node).cairnState, "setup-cloudflare", node);
    const credentials = join(root, "credentials.json");
    if (config.tunnel?.credentialsFile !== credentials) throw new Error(TUNNEL_UNCONFIRMED);
    const intent = JSON.parse((await read(join(root, "intent.json"))).toString()) as TunnelIntent | null;
    const installed = JSON.parse((await read(credentials)).toString()) as TunnelCredentials | null, { accountId, tunnelId } = intent ?? {};
    assert(intent?.version === 1 && intent.attempted === true && intent.reused === undefined && intent.name === "cairn-" + node &&
      typeof accountId === "string" && accountOrRecordId(accountId) && accountId === installed?.AccountTag &&
      typeof tunnelId === "string" && tunnelUuid.test(tunnelId) && tunnelId === config.tunnel.id && tunnelId === installed.TunnelID);
    deletedTunnelId = await confirmTunnelDeletion(await captureCloudflare((await read(join(work, "cloudflare-token"))).toString().trim(), request), accountId, tunnelId);
  } catch {
    throw new Error(TUNNEL_UNCONFIRMED);
  }
  await writePrivateNewFile(join(directory, "capture-baseline.json"), Buffer.from(JSON.stringify({ version: 1, ...capture, agentConfigSha256, deletedTunnelId })));
}
