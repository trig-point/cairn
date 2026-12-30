import { planDeletion, type DeletionInputs, keyMaterial } from "./uninstall-legacy-corpus.ts";
import { join } from "node:path";
import { expectedHostCompletion, hostInstallMode, MEMBER_TUNNEL_NAME_PLACEHOLDER } from "@cairn/contract/install-config";
import { BACKUP_GITHUB_SSH_HOST, type CairnConfig } from "@cairn/contract/config";
import { parseGithubRepository } from "./backup/git.ts";
import { readOptionalText } from "./optional-text.ts";
import { validIntent } from "./setup/cloudflare-tunnel-files.ts";
import { appNames } from "./setup/cloudflare-resources.ts";
import { contains, directoryNames, entryAt } from "./uninstall-files.ts";

/** A kept snapshot key is named for either role, without scheduling its deletion. */
type OffMachineInputs = Readonly<{
  cairnState: string; configDirectory: string; platform: NodeJS.Platform; config: CairnConfig | undefined; includeSnapshotKey: boolean;
  snapshotPublicKey: string; nodeId: string | undefined; keptSnapshotKey: boolean;
  /** Receives the snapshot key's deletion beside its printed line. */
  deletion: DeletionInputs;
}>;

const PUBLIC_KEY = /^ssh-ed25519 [A-Za-z0-9+/]+={0,2}(?: [^\r\n]+)?$/u;

export function keptDeployKeyLines(deletion: DeletionInputs, nodeId: string | undefined, publicKey: string, title: string): string[] {
  const repository = deletion.remoteUrl === undefined ? undefined : parseGithubRepository(deletion.remoteUrl);
  const recorded = deletion.created.filter((key) => key.nodeId === nodeId && keyMaterial(key.key) === keyMaterial(publicKey));
  const keys = recorded.length > 0 ? recorded.map((key) => ({ title: `${key.title} (id ${String(key.id)})`, repository: key.repository }))
    : [{ title, repository: repository === undefined ? undefined : `${repository.owner}/${repository.name}` }];
  return keys.map((key) => `Kept GitHub deploy key ${key.title} (${publicKey}) for a kept checkout. After removing that checkout, delete it at ${key.repository === undefined
    ? "the corpus repository's Settings > Deploy keys" : `https://${BACKUP_GITHUB_SSH_HOST}/${key.repository}/settings/keys`}.`);
}

async function snapshotKeyLine(inputs: OffMachineInputs): Promise<string[]> {
  if (!inputs.includeSnapshotKey) return [];
  const text = await readOptionalText(inputs.snapshotPublicKey).catch(() => "");
  if (text === undefined) return [];
  const publicKey = text.trim();
  if (!PUBLIC_KEY.test(publicKey)) return [`GitHub snapshot deploy key could not be determined from ${inputs.snapshotPublicKey}; ${inputs.keptSnapshotKey ? "after removing the kept checkout, " : ""}delete the cairn-<node>-snapshot key in the corpus repository's Settings > Deploy keys.`];
  const title = inputs.nodeId === undefined ? "cairn-<node>-snapshot (node name not recorded)" : `cairn-${inputs.nodeId}-snapshot`;
  const repository = inputs.deletion.remoteUrl === undefined ? undefined : parseGithubRepository(inputs.deletion.remoteUrl);
  if (inputs.keptSnapshotKey) {
    return keptDeployKeyLines(inputs.deletion, inputs.nodeId, publicKey, title);
  }
  const line = repository === undefined
    ? `GitHub deploy key to delete manually: ${title} (${publicKey}), in the corpus repository's Settings > Deploy keys.`
    : `GitHub deploy key to delete manually: ${title} (${publicKey}), repository ${repository.owner}/${repository.name}, https://${BACKUP_GITHUB_SSH_HOST}/${repository.owner}/${repository.name}/settings/keys.`;
  planDeletion(inputs.deletion, publicKey, line);
  return [line];
}

type TunnelDetails = { id?: string | undefined; unavailableFrom?: string };

/** The tunnel setup recorded, by name; `fromSetup` is true once any intent file is found, readable or not. */
async function recordedTunnels(cairnState: string): Promise<{ tunnels: Map<string, TunnelDetails>; fromSetup: boolean }> {
  const tunnels = new Map<string, TunnelDetails>();
  const directory = join(cairnState, "setup-cloudflare");
  let fromSetup = false;
  for (const node of await directoryNames(directory)) {
    const path = join(directory, node, "intent.json");
    const text = await readOptionalText(path).catch(() => "");
    if (text === undefined) continue;
    fromSetup = true;
    let intent: unknown;
    try { intent = JSON.parse(text); } catch { intent = undefined; }
    if (validIntent(intent)) {
      if (intent.tunnelId !== undefined || tunnels.get(intent.name)?.id === undefined) tunnels.set(intent.name, { id: intent.tunnelId });
    } else {
      const name = `cairn-${node}`;
      if (!tunnels.has(name)) tunnels.set(name, { unavailableFrom: path });
    }
  }
  return { tunnels, fromSetup };
}

/** A credentials file the host was installed with is the tester's own; named because it holds the tunnel secret, never removed. */
async function credentialsLine(inputs: OffMachineInputs): Promise<string[]> {
  const path = inputs.config?.tunnel?.credentialsFile;
  if (path === undefined || [inputs.cairnState, inputs.configDirectory].some((folder) => contains(folder, path))) return [];
  if ((await entryAt(path).catch(() => undefined))?.isFile() !== true) return [];
  const quoted = `'${inputs.platform === "win32" ? path.replaceAll("'", "''") : path.replaceAll("'", "'\\''")}'`;
  return [`Left ${path}: it holds the Cloudflare tunnel secret. Remove it with: ${inputs.platform === "win32" ? `Remove-Item -LiteralPath ${quoted} -Force` : `rm ${quoted}`}`];
}

/** What setup created on GitHub and Cloudflare, read before the local files that name those resources are removed. */
export async function offMachineNotices(inputs: OffMachineInputs): Promise<{ lines: string[]; cloudflare: string[] }> {
  const lines = await snapshotKeyLine(inputs);
  const cloudflare: string[] = [];
  const { tunnels, fromSetup } = await recordedTunnels(inputs.cairnState);
  const needsCloudflareCleanup = inputs.config === undefined || expectedHostCompletion(hostInstallMode(inputs.config)).requiresCloudflareCleanup;
  const tunnel = needsCloudflareCleanup ? inputs.config?.tunnel : undefined;
  if (tunnel !== undefined && tunnel.name !== MEMBER_TUNNEL_NAME_PLACEHOLDER && (tunnel.id !== undefined || !tunnels.has(tunnel.name))) tunnels.set(tunnel.name, { id: tunnel.id });
  for (const [name, { id, unavailableFrom }] of tunnels) {
    const detail = id ?? (unavailableFrom === undefined ? undefined : `ID unavailable from ${unavailableFrom}`);
    cloudflare.push(`Delete this yourself: Cloudflare tunnel ${name}${detail === undefined ? "" : ` (${detail})`}, in Zero Trust > Networks > Tunnels.`);
  }
  for (const hostname of [tunnel?.browserHostname, tunnel?.uplinkHostname, tunnel?.relayHostname, tunnel?.webhookHostname]) {
    if (hostname !== undefined) cloudflare.push(`Delete this yourself: Cloudflare DNS record ${hostname}, in the zone's DNS > Records.`);
  }
  if (tunnel?.browserHostname !== undefined) cloudflare.push(`Delete this yourself: Cloudflare Access application ${appNames({ browserHostname: tunnel.browserHostname }).join(" or ")}, in Zero Trust > Access > Applications.`);
  else if ([...tunnels.values()].some(({ unavailableFrom }) => unavailableFrom === undefined)) {
    cloudflare.push("Delete this yourself: Cloudflare DNS records pointing to the tunnel, in the zone's DNS > Records.",
      `Delete this yourself: Cloudflare Access application named ${appNames({ browserHostname: "<browser hostname>" }).join(" or ")}, in Zero Trust > Access > Applications.`);
  }
  lines.push(...await credentialsLine(inputs));
  if (fromSetup) lines.push("Left the Cloudflare Zero Trust organization and its One-time PIN login: setup adds them only to an account that has none, and uninstall keeps them.");
  return { lines, cloudflare: [...new Set(cloudflare)] };
}
