import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, HOST_LAN_STATE_DIRECTORY, LANE_PROXY_SOCKET_NAME, MEMBER_HOST_IDENTITY_FILE_NAME, isRfc1918Ipv4, parseHostIdentity, parseSidecarFrame, serializeFrame, type HostIdentity } from "../src/fleet.ts";
import { HOST_STATE, HOST_STATE_LEFT_ALONE } from "../src/host-state-list.ts";

const ip = (...octets: (number | string)[]) => octets.join(".");
const SAMPLE_CERT = `${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\nMIIB\n${["-----END", "CERTIFICATE-----"].join(" ")}\n`;
const ACK_BASE = { type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "member-node", fence: 1 } as const;

void test("connector.hello.ack preserves valid hostIdentity with cert pins, next cert, and RFC1918 LAN hints", () => {
  const hostIdentity: HostIdentity = {
    hostNodeId: "m5-host",
    hostNumber: 3,
    lanCert: { spkiSha256: "a".repeat(64), certPem: SAMPLE_CERT, notAfter: "2027-06-01T00:00:00.000Z" },
    nextLanCert: { spkiSha256: "b".repeat(64), certPem: SAMPLE_CERT, notAfter: "2027-12-01T00:00:00.000Z" },
    lanHints: [{ address: ip(192, 168, 1, 25), port: 8443 }, { address: ip(10, 10, 0, 5), port: 8443 }],
  };
  assert.deepEqual(parseSidecarFrame(serializeFrame({ ...ACK_BASE, hostIdentity })), { ...ACK_BASE, hostIdentity });
});

void test("isRfc1918Ipv4 accepts private IPv4 ranges and rejects loopback, link-local, CGNAT, zero, public, and malformed addresses", () => {
  for (const ok of [ip(10, 0, 0, 1), ip(10, 255, 255, 254), ip(172, 16, 0, 1), ip(172, 31, 255, 254), ip(192, 168, 0, 1), ip(192, 168, 255, 254)]) {
    assert.equal(isRfc1918Ipv4(ok), true, ok);
  }
  for (const bad of ["0.0.0.0", "127.0.0.1", ip(169, 254, 1, 2), ip(100, 64, 0, 1), ip(172, 15, 0, 1), ip(172, 32, 0, 1), ip(8, 8, 8, 8), ip("010", 0, 0, 1), ip(256, 0, 0, 1), "::1", "not-an-ip"]) {
    assert.equal(isRfc1918Ipv4(bad), false, bad);
  }
});

void test("malformed hostIdentity is rejected by parseHostIdentity and dropped from connector.hello.ack without refusing admission", () => {
  const invalid: readonly unknown[] = [
    { hostNodeId: "m5-host", hostNumber: 0 },
    { hostNodeId: "", hostNumber: 1 },
    { hostNodeId: "m5-host", hostNumber: 1, lanCert: { spkiSha256: "short", certPem: SAMPLE_CERT } },
    { hostNodeId: "m5-host", hostNumber: 1, lanCert: { spkiSha256: "a".repeat(64), certPem: "not-a-pem" } },
    { hostNodeId: "m5-host", hostNumber: 1, lanHints: [{ address: ip(169, 254, 1, 1), port: 8443 }] },
    { hostNodeId: "m5-host", hostNumber: 1, lanHints: [{ address: ip(192, 168, 1, 2), port: 0 }] },
  ];
  for (const candidate of invalid) {
    assert.equal(parseHostIdentity(candidate), undefined);
    const dropped: string[] = [];
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...ACK_BASE, hostIdentity: candidate }), { onFieldDropped: (f) => dropped.push(...f) }), ACK_BASE);
    assert.equal(dropped.length, 1);
  }
});

void test("LAN host cert/key directory, member pin file, and lane proxy socket are registered in HOST_STATE_LEFT_ALONE outside credentials", () => {
  assert.equal(HOST_LAN_STATE_DIRECTORY, "lan");
  assert.equal(HOST_LAN_STATE_DIRECTORY.includes("credentials"), false);
  const leftAlone = HOST_STATE_LEFT_ALONE.map(({ root, path }) => `${root}:${path}`);
  for (const expected of [`state:${HOST_LAN_STATE_DIRECTORY}`, `connector:${MEMBER_HOST_IDENTITY_FILE_NAME}`, `connector:${LANE_PROXY_SOCKET_NAME}`]) {
    assert.equal(leftAlone.includes(expected), true, expected);
  }
  const tracked = HOST_STATE.map(({ root, path }) => `${root}:${path}`);
  assert.equal(tracked.includes(`state:${HOST_LAN_STATE_DIRECTORY}`) || tracked.includes(`connector:${MEMBER_HOST_IDENTITY_FILE_NAME}`), false);
});
