import { randomUUID } from "node:crypto";
import { CLIPROXY_AUTH_DIR } from "@cairn/contract/install-config";
import { museReadingSchema } from "@cairn/contract/fleet";
import { assertCliproxyDebugSafe, cliproxyDeadline, CliproxyReadError, verifiedTarget } from "./cliproxy-management.ts";
export { openMuseDocker } from "./cliproxy-muse-docker.ts";
import { inspectInstalledGemini } from "./cliproxy-record.ts";
export const CLIPROXY_MUSE_IMAGE = "node@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202";
const HEX = /^[a-f0-9]{64}$/u;
const NAMESPACE = /^net:\[\d+\]$/u;
const PROBE_MS = 12_000;
const OUTPUT_BYTES = 4096;
export function parseMuseUsage(payload: unknown) {
  const record = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
  const numeric = (value: unknown, pattern: RegExp) => typeof value === "number" ? value
    : typeof value === "string" && pattern.test(value.trim()) ? Number(value) : NaN;
  function window(value: unknown, short: boolean) {
    if (value === undefined || value === null) return "not-reported" as const;
    const read = record(value);
    if (read === undefined) return "not-understood" as const;
    const { used_percent: used, resets_at: reset, window_duration_mins: duration } = read;
    if (short && duration != null && numeric(duration, /^300$/u) !== 300) return "not-understood" as const;
    if (used == null || used === "") return "not-reported" as const;
    const percent = numeric(used, /^(?:0|[1-9]\d*)(?:\.\d+)?$/u);
    const seconds = numeric(reset, /^[1-9]\d{9}$/u);
    const hasReset = reset != null && reset !== "";
    if (!Number.isFinite(percent) || percent < 0 || percent > 100 ||
      (hasReset && (!Number.isInteger(seconds) || seconds < 1_577_836_800 || seconds > 4_102_444_800))) return "not-understood" as const;
    const rounded = Math.round(percent);
    return { percentUsed: rounded === 0 ? 0 : rounded, resetAt: hasReset ? new Date(seconds * 1000).toISOString() : null };
  }
  const body = record(payload);
  if (body === undefined || (body.subs_usage != null && record(body.subs_usage) === undefined) ||
      (body.is_subs_active !== undefined && typeof body.is_subs_active !== "boolean")) return "failed" as const;
  if (body.is_subs_active === false) return "subscription-inactive" as const;
  const usage = record(body.subs_usage);
  return { fiveHour: window(usage?.window, true), weekly: window(usage?.weekly, false) };
}
type Reading = ReturnType<typeof museReadingSchema.parse>;
type MuseProbe = Reading | "refused" | "failed" | "lost" | "subscription-inactive";
type Docker = (args: string[], input: string, signal: AbortSignal) => Promise<{ exitCode: number; stdout: string }>;
type Install = Parameters<typeof inspectInstalledGemini>[0];
function helper(selector: string, network: string, deadline: number) {
  return `
import { constants, openSync, readSync, fstatSync, closeSync, readdirSync, readlinkSync, lstatSync } from "node:fs";
import { request } from "node:https";
import { createHash } from "node:crypto";
const emit = value => process.stdout.write(JSON.stringify(value));
const timer = setTimeout(() => process.exit(1), Math.max(0, ${deadline} - Date.now()));
const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const fingerprint = value => createHash("sha256").update(value).digest("hex");
try {
  const dir = openSync(${JSON.stringify(CLIPROXY_AUTH_DIR)}, flags | constants.O_DIRECTORY);
  const folder = "/proc/self/fd/" + dir, entries = readdirSync(folder);
  const identity = (name, stat) => fingerprint([name, stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join("\\0"));
  if (entries.length > 256) throw new Error();
  let credential;
  for (const name of entries) {
    if (!name.endsWith(".json")) continue;
    if (!/^[A-Za-z0-9._@+-]+$/.test(name)) throw new Error();
    const fd = openSync(folder + "/" + name, flags);
    const info = fstatSync(fd, { bigint: true }), bytes = Buffer.alloc(131073);
    let size = 0;
    try {
      if (!info.isFile()) throw new Error();
      for (let count; size < bytes.length && (count = readSync(fd, bytes, size, bytes.length - size, null));) size += count;
      if (identity(name, info) !== identity(name, fstatSync(fd, { bigint: true }))) throw new Error();
    } finally { closeSync(fd); }
    if (size === bytes.length) throw new Error();
    const auth = JSON.parse(bytes.subarray(0, size).toString("utf8"));
    if (auth.type !== "meta" || auth.disabled === true) continue;
    if (credential || auth.auth_kind !== "oauth" || typeof auth.dca_token !== "string" || !/^dca:[^\\s]+$/.test(auth.dca_token)) throw new Error();
    credential = { name, token: auth.dca_token, id: identity(name, info) };
  }
  const selector = ${JSON.stringify(selector)};
  if (!selector) emit(credential ? credential.id : "no-account");
  else if (credential?.id !== selector || readlinkSync("/proc/self/ns/net") !== ${JSON.stringify(network)} || Date.now() >= ${deadline}) emit("failed");
  else {
    const { name, token } = credential, selected = lstatSync(folder + "/" + name, { bigint: true, throwIfNoEntry: false });
    if (!selected?.isFile() || identity(name, selected) !== selector) emit("failed");
    else emit(await new Promise((resolve, reject) => {
      const send = request("https://api.meta.ai/muse-code/key", {
        method: "POST", agent: false, headers: { Accept: "application/json", "Content-Type": "application/json",
          "Content-Length": 2, "x-api-version": "1.0.0", Authorization: "Bearer " + token },
      }, async response => {
        try {
          if ([401, 403, 429].includes(response.statusCode)) { resolve("refused"); response.destroy(); return; }
          if (response.statusCode !== 200) { resolve("failed"); response.destroy(); return; }
          let size = 0;
          const chunks = [];
          for await (const chunk of response) {
            if ((size += chunk.length) > 65536) throw new Error();
            chunks.push(chunk);
          }
          resolve((${parseMuseUsage.toString()})(JSON.parse(Buffer.concat(chunks).toString("utf8"))));
        } catch { resolve("failed"); }
      });
      send.on("error", reject);
      send.end("{}");
    }));
  }
  closeSync(dir);
} catch { process.exitCode = 1; }
finally { clearTimeout(timer); }`;
}
export async function openCliproxyMuseUsage(docker: Docker, record: Install, signal: AbortSignal) {
  assertCliproxyDebugSafe();
  const adapter = { run: (args: readonly string[], _mode?: "capture", bound = signal) => docker([...args], "", bound) };
  const inspection = await inspectInstalledGemini(record, adapter, cliproxyDeadline(signal));
  if (inspection.status !== "verified") throw new CliproxyReadError("Muse gateway could not be verified.", inspection.status);
  const { target } = inspection;
  if (!target.running) throw new CliproxyReadError("Muse gateway is stopped.", "container-stopped");
  const verify = () => verifiedTarget(adapter, target.id, target.name, target.image, signal, target.startedAt);
  if (!await verify()) throw new CliproxyReadError("Muse gateway run changed.", "container-identity-mismatch");
  const image = await docker(["image", "inspect", "--format", "{{.Id}}", CLIPROXY_MUSE_IMAGE], "", signal);
  if (image.exitCode !== 0 || !/^sha256:[a-f0-9]{64}$/u.test(image.stdout.trim())) return "helper-unavailable" as const;
  const ns = await docker(["exec", target.id, "readlink", "/proc/self/ns/net"], "", signal), network = ns.stdout.trim();
  if (ns.exitCode !== 0 || !NAMESPACE.test(network) || !await verify()) return "failed" as const;
  async function run(selector: string, deadline: number) {
    const name = `cairn-muse-usage-${randomUUID()}`;
    try {
      const result = await docker(["run", "--rm", "-i", "--name", name, "--pull=never", "--read-only", "--cap-drop", "ALL",
        "--security-opt", "no-new-privileges", "--log-driver", "none", "--ulimit", "core=0:0",
        "--network", selector ? `container:${target.id}` : "none",
        "--mount", `type=volume,src=${target.volume},dst=/data,volume-nocopy,readonly`,
        "--entrypoint", "/usr/bin/env", CLIPROXY_MUSE_IMAGE, "-i", "/usr/local/bin/node", "--input-type=module", "-"],
      helper(selector, network, deadline), AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, deadline - Date.now()))]));
      return result.exitCode === 0 && Buffer.byteLength(result.stdout) <= OUTPUT_BYTES ? JSON.parse(result.stdout) as unknown : undefined;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return undefined;
    } finally {
      await docker(["rm", "-f", name], "", AbortSignal.timeout(4000)).catch((error: unknown) => ({ error }));
    }
  }
  const account = await run("", Date.now() + 5000);
  if (account === "no-account") return account;
  if (typeof account !== "string" || !HEX.test(account)) return "failed" as const;
  return {
    target, account, probeMs: PROBE_MS,
    async probe(deadline: number): Promise<MuseProbe> {
      if (!await verify() || Date.now() >= deadline) return "failed";
      const answer = await run(account, deadline);
      if (answer === "refused" || answer === "failed" || answer === "subscription-inactive") return answer;
      return museReadingSchema.safeParse(answer).data ?? "lost";
    },
  };
}
