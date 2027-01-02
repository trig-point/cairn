import assert from "node:assert/strict";
import type { NetworkInterfaceInfo } from "node:os";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, parseSidecarFrame, serializeFrame, type HostIdentity } from "@cairn/contract/fleet";
import { buildHostIdentity, collectLanHints } from "../src/connector-uplink/lan-hints.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { memoryUplink } from "./connector-uplink-memory-transport.mts";

const ip = (...octets: number[]) => octets.join(".");
const iface = (address: string, overrides: Partial<NetworkInterfaceInfo> = {}): NetworkInterfaceInfo =>
  ({ address, netmask: ip(255, 255, 255, 0), family: "IPv4", mac: "aa:bb:cc:dd:ee:01", internal: false, cidr: `${address}/24`, ...overrides }) as NetworkInterfaceInfo;

void test("collectLanHints keeps non-virtual RFC1918 IPv4 interfaces and excludes Docker, WSL, Hyper-V, VPN, link-local, loopback, and public IPs", () => {
  const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = {
    lo0: [iface("127.0.0.1", { internal: true }), iface(ip(10, 0, 0, 99), { internal: true })],
    en0: [iface(ip(192, 168, 1, 42)), iface(ip(169, 254, 12, 34)), iface(["fe80", "", "1"].join(":"), { family: "IPv6" })],
    Ethernet: [iface(ip(10, 20, 30, 40)), iface("0.0.0.0"), iface(ip(8, 8, 8, 8))],
    wlan0: [iface(ip(172, 16, 5, 9))],
    docker0: [iface(ip(172, 17, 0, 1))], "br-9f8e7d6c5b4a": [iface(ip(172, 18, 0, 1))], veth12345: [iface(ip(172, 19, 0, 2))],
    "vEthernet (WSL (Hyper-V firewall))": [iface(ip(172, 24, 160, 1))], "vEthernet (Default Switch)": [iface(ip(172, 28, 144, 1))],
    tailscale0: [iface(ip(100, 64, 0, 10)), iface(ip(10, 100, 0, 1))], utun4: [iface(ip(10, 8, 0, 2))], wg0: [iface(ip(10, 9, 0, 1))],
    CloudflareWARP: [iface(ip(172, 16, 0, 2))], bridge100: [iface(ip(192, 168, 64, 1))], en7: [iface(ip(192, 168, 99, 5), { mac: "00:00:00:00:00:00" })],
  };
  assert.deepEqual(collectLanHints({ enabled: true, port: 8443, interfaces }), [
    { address: ip(10, 20, 30, 40), port: 8443 }, { address: ip(172, 16, 5, 9), port: 8443 }, { address: ip(192, 168, 1, 42), port: 8443 },
  ]);
  assert.deepEqual(collectLanHints({ port: 8443, interfaces }), []);
  assert.deepEqual(collectLanHints({ enabled: false, port: 8443, interfaces }), []);
});

void test("buildHostIdentity omits lanHints when LAN is disabled and includes filtered hints when enabled", () => {
  const interfaces: NodeJS.Dict<NetworkInterfaceInfo[]> = { en0: [iface(ip(192, 168, 1, 15))], docker0: [iface(ip(172, 17, 0, 1))] };
  assert.deepEqual(buildHostIdentity({ hostNodeId: "m5-host", hostNumber: 4, interfaces }), { hostNodeId: "m5-host", hostNumber: 4 });
  assert.deepEqual(buildHostIdentity({ hostNodeId: "m5-host", hostNumber: 4, lanEnabled: true, lanPort: 8443, interfaces }), {
    hostNodeId: "m5-host", hostNumber: 4, lanHints: [{ address: ip(192, 168, 1, 15), port: 8443 }],
  });
});

void test("ConnectorUplinkServer emits hostIdentity on WAN hello.ack and omits LAN hints by default", async () => {
  const memory = memoryUplink((secret) => secret === "m1-secret" ? "m1" : undefined);
  let currentIdentity: HostIdentity | undefined;
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1", port: 0, verifier: { verify: () => ({ ok: true, nodeId: "m1", generation: 1 }) },
    helloTimeoutMs: 1_000, localNodeId: "m5-host", hostNumber: 7,
    hostIdentityFor: () => currentIdentity ?? { hostNodeId: "m5-host", hostNumber: 7 },
    transportFactory: memory.transportFactory,
  });
  try {
    const hello = serializeFrame({ type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20 });
    const ask = () => {
      const received: string[] = [];
      const socket = memory.dialRawLeg("m1-secret");
      assert.ok(socket);
      socket.onMessage((text) => received.push(text));
      socket.send(hello);
      const frame = parseSidecarFrame(received[0] ?? "");
      socket.close(1000, "done");
      return frame;
    };
    const ack1 = ask();
    assert.equal(ack1.type, ["connector", "hello", "ack"].join("."));
    if (ack1.type === "connector.hello.ack") {
      assert.deepEqual(ack1.hostIdentity, { hostNodeId: "m5-host", hostNumber: 7 });
      assert.equal(ack1.hostIdentity?.lanHints, undefined);
    }
    currentIdentity = { hostNodeId: "m5-host", hostNumber: 7, lanHints: [{ address: ip(192, 168, 1, 20), port: 8443 }] };
    const ack2 = ask();
    assert.equal(ack2.type, ack1.type);
    if (ack2.type === ack1.type) assert.deepEqual(ack2.hostIdentity, currentIdentity);
  } finally { await server.close(); }
});
