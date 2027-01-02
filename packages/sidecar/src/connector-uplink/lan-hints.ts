import { networkInterfaces, type NetworkInterfaceInfo } from "node:os";
import { MAX_LAN_HINTS, isRfc1918Ipv4, type HostIdentity, type HostLanCertPin, type LanHint } from "@cairn/contract/fleet";

const ZERO_MAC = "00:00:00:00:00:00";
const EXCLUDED_INTERFACE_NAME = new RegExp(
  [
    "^(?:lo\\d*|loopback)$",
    "^(?:docker|br-|veth|cni|flannel|calico|podman|nerdctl|lxc|lxd|virbr|vmnet|vboxnet|bridge)",
    "^(?:utun|tun|tap|wg|tailscale|ppp|ipsec|gif|stf|awdl|llw|anpi|dummy|cscotun)\\d*",
    "^ap\\d+$",
    "(?:vethernet|wsl|hyper-v|docker|vmware|virtualbox|virtual|parallels|qemu|tailscale|wireguard|openvpn|wintun|cloudflare|warp|nordlynx|mullvad|proton|zerotier|anyconnect|vpn)",
  ].join("|"),
  "iu",
);

export type LanHintInterface = Pick<NetworkInterfaceInfo, "address" | "family" | "internal" | "mac">;
export type CollectLanHintsOptions = Readonly<{ enabled?: boolean; port?: number; interfaces?: NodeJS.Dict<readonly LanHintInterface[]> }>;
export type BuildHostIdentityOptions = Readonly<{
  hostNodeId: string; hostNumber: number; lanEnabled?: boolean; lanPort?: number;
  lanCert?: HostLanCertPin; nextLanCert?: HostLanCertPin; interfaces?: NodeJS.Dict<readonly LanHintInterface[]>;
}>;

/** True when an interface must never be advertised as a direct LAN hint. */
export function isExcludedLanInterface(name: string, info: LanHintInterface): boolean {
  const family = String(info.family);
  if (family !== "IPv4" && family !== "4") return true;
  return info.internal || !isRfc1918Ipv4(info.address) || info.mac === ZERO_MAC || EXCLUDED_INTERFACE_NAME.test(name.trim());
}

/** Collects deduplicated, deterministic RFC1918 IPv4 LAN hints from non-virtual interfaces. Off by default. */
export function collectLanHints(options: CollectLanHintsOptions = {}): readonly LanHint[] {
  const { enabled = false, port } = options;
  if (!enabled || port === undefined || !Number.isInteger(port) || port < 1 || port > 65_535) return [];
  const addresses = new Set<string>();
  for (const [name, entries] of Object.entries(options.interfaces ?? networkInterfaces())) {
    for (const info of entries ?? []) if (!isExcludedLanInterface(name, info)) addresses.add(info.address);
  }
  return [...addresses].sort().slice(0, MAX_LAN_HINTS).map((address) => ({ address, port }));
}

/** Builds the WAN `connector.hello.ack` `hostIdentity` payload, omitting LAN hints while LAN is off. */
export function buildHostIdentity(options: BuildHostIdentityOptions): HostIdentity {
  const lanHints = options.lanEnabled === true
    ? collectLanHints({ enabled: true, ...(options.lanPort === undefined ? {} : { port: options.lanPort }), ...(options.interfaces === undefined ? {} : { interfaces: options.interfaces }) })
    : [];
  return {
    hostNodeId: options.hostNodeId,
    hostNumber: options.hostNumber,
    ...(options.lanCert === undefined ? {} : { lanCert: options.lanCert }),
    ...(options.nextLanCert === undefined ? {} : { nextLanCert: options.nextLanCert }),
    ...(lanHints.length === 0 ? {} : { lanHints }),
  };
}
