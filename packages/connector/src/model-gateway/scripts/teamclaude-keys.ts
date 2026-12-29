/**
 * Runs inside the TeamClaude container as `node --input-type=module -`, after a header line
 * defining INPUT. Add, delete and list reload from container loopback and count that reload
 * only when its reply body says `ok: true`:
 * - `add` writes one entry under its name. A name already holding that key is left as it is; a name
 *   held by any other key is refused with nothing written and no reload.
 * - `delete` removes the named entries whose names certify their own key's SHA-256, and never any
 *   other. When the proxy has no shared `apiKey` and the removal would leave no usable entry, it
 *   first adds a placeholder key that nobody holds, because TeamClaude 1.1.21 lets every request
 *   through when it has no key at all (server.js:289 to 299).
 * - `list` reports the Cairn entries the live proxy loaded, by fingerprint. It reads the config,
 *   reloads, and reads again, and reports only when both reads agree. It also says when the
 *   config file has no pool-quota marker.
 * - `pool-quota` switches `poolQuotaHeaders` on and writes that marker, once in the life of the file.
 * - `retain` transfers only certified client entries to the connector's private pipe before deletion.
 * Writes go through TeamClaude's own `atomicConfigUpdate`, which holds the config lock across the
 * read and the write. The script refuses before writing when the module or its config path is not
 * what it expects. Only the private retain reply contains raw client keys.
 */
export const TEAMCLAUDE_KEYS_SCRIPT = String.raw`
import { createHash, randomBytes } from "node:crypto";

const MANAGED_NAME = /^cairn-[A-Za-z0-9][A-Za-z0-9._-]{0,63}-([0-9a-f]{12})$/u;
const fingerprintOf = (key) => createHash("sha256").update(key).digest("hex");
const certified = (entry) => typeof entry?.key === "string" && typeof entry?.name === "string"
  && MANAGED_NAME.exec(entry.name)?.[1] === fingerprintOf(entry.key).slice(0, 12);
const usable = (entry) => typeof entry?.name === "string" && entry.name.trim() !== "" && Boolean(entry?.key);
const entriesOf = (config) => Array.isArray(config?.proxy?.clientKeys) ? config.proxy.clientKeys : [];
const POOL_QUOTA_MARKER = "cairnSetPoolQuotaHeaders";

async function reloaded() {
  try {
    const reply = await fetch(INPUT.reloadUrl, { method: "POST" });
    const body = await reply.json();
    return reply.ok && body?.ok === true;
  } catch {
    return false;
  }
}

// Only a take-over asks: the names of the entries that are not Cairn's.
function others(entries, keyless) {
  if (!INPUT.others) return {};
  const left = entries.filter((entry) => !certified(entry)
    && !(typeof entry?.name === "string" && entry.name.startsWith(INPUT.placeholderPrefix)));
  const names = left.map((entry) => entry?.name).filter((name) => typeof name === "string" && name !== "");
  return { others: names, unnamed: left.length - names.length, keyless };
}

function listing(entries) {
  return entries.filter(certified).map((entry) => ({ name: entry.name, fingerprint: fingerprintOf(entry.key) }));
}

async function run() {
  let config;
  try {
    config = await import(INPUT.configModule);
  } catch {
    return { refused: "gateway-container-mismatch" };
  }
  if (typeof config.atomicConfigUpdate !== "function" || typeof config.loadConfig !== "function"
    || typeof config.getConfigPath !== "function" || config.getConfigPath() !== INPUT.configPath) {
    return { refused: "gateway-container-mismatch" };
  }
  try {
    if (INPUT.op === "retain") {
      return { entries: entriesOf(await config.loadConfig()).filter(certified).map((entry) => ({ name: entry.name, key: entry.key })) };
    }
    if (INPUT.op === "list") {
      const before = await config.loadConfig();
      if (!await reloaded()) return { unavailable: true };
      const loaded = await config.loadConfig();
      const after = entriesOf(loaded);
      const unmarked = Object.hasOwn(loaded ?? {}, POOL_QUOTA_MARKER) ? {} : { poolQuotaUnmarked: true };
      const keyless = !loaded?.proxy?.apiKey && !after.some(usable);
      const stable = JSON.stringify(after) === JSON.stringify(entriesOf(before))
        && (!INPUT.others || Boolean(before?.proxy?.apiKey) === Boolean(loaded?.proxy?.apiKey));
      return stable ? { entries: listing(after), ...others(after, keyless), ...unmarked } : { unavailable: true, ...unmarked };
    }
    // TeamClaude writes false into every new config, so only the marker tells a person's later false from that default.
    if (INPUT.op === "pool-quota") {
      try {
        await config.atomicConfigUpdate((current) => {
          if (Object.hasOwn(current, POOL_QUOTA_MARKER)) return;
          current.poolQuotaHeaders = true;
          current[POOL_QUOTA_MARKER] = true;
        });
      } catch (error) {
        // A message can quote the config file, so only the code or the class of the error leaves.
        return { failed: String(error?.code ?? error?.name) };
      }
      return await reloaded() ? { done: true } : { failed: "reload refused" };
    }
    let taken = false;
    await config.atomicConfigUpdate((current) => {
      current.proxy ??= {};
      const entries = entriesOf(current);
      if (INPUT.op === "add") {
        const named = entries.filter((entry) => entry?.name === INPUT.name);
        taken = named.some((entry) => entry?.key !== INPUT.key);
        if (named.length === 0) current.proxy.clientKeys = [...entries, { name: INPUT.name, key: INPUT.key }];
        return;
      }
      const doomed = new Set(INPUT.names);
      const kept = entries.filter((entry) => !doomed.has(entry?.name) || !certified(entry));
      if (!current.proxy.apiKey && !kept.some(usable)) {
        const key = "cairn-placeholder-" + randomBytes(24).toString("hex");
        kept.push({ name: INPUT.placeholderPrefix + fingerprintOf(key).slice(0, 12), key });
      }
      current.proxy.clientKeys = kept;
    });
    if (taken) return { refused: "gateway-key-name-taken" };
    return await reloaded() ? { done: true } : { refused: "gateway-container-unreachable" };
  } catch {
    return { refused: "gateway-container-unreachable" };
  }
}

process.stdout.write(JSON.stringify(await run()));
`;
