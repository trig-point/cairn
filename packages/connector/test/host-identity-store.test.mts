import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION, type HostIdentity, type MachineCredential } from "@cairn/contract/fleet";
import { HOST_FAULT_FILE_NAME } from "@cairn/contract/host-record";
import { MemberHostIdentityStore, checkLanPeerIdentity, memberHostIdentityPath, readMemberHostIdentity, writeMemberHostIdentity } from "../src/host-identity-store.ts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { FleetConnector } from "../src/connector.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSocket } from "./support/fake-socket.mts";

const ip = (...octets: number[]) => octets.join(".");
const CERT_PEM = `${["-----BEGIN", "CERTIFICATE-----"].join(" ")}\nMIIB\n${["-----END", "CERTIFICATE-----"].join(" ")}\n`;
const PIN_HOST: HostIdentity = { hostNodeId: "m5-host", hostNumber: 3, lanCert: { spkiSha256: "a".repeat(64), certPem: CERT_PEM }, lanHints: [{ address: ip(192, 168, 1, 25), port: 8443 }] };
const winOpts = () => (process.platform === "win32" ? { windowsWritePrivacy: powershellPrivacy() } : {});
const winPrivacy = (allow: boolean) => ({ judge: () => Promise.resolve(allow), createPrivateDirectory: () => Promise.resolve() });

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "cairn-host-pin-"));
  try { await run(dir); } finally { await rm(dir, { recursive: true, force: true }); }
}

void test("member pin store writes owner-only 0600 permissions outside credentials and rejects symlinks, group-readable files, and non-private Windows ACLs", async () => {
  await withTempDir(async (dir) => {
    const connectorDir = join(dir, "connector");
    await mkdir(connectorDir, { recursive: true });
    const filePath = memberHostIdentityPath(connectorDir);
    assert.equal(filePath.includes("credentials"), false);
    assert.deepEqual(await writeMemberHostIdentity(filePath, PIN_HOST, winOpts()), { written: true });
    if (process.platform !== "win32") assert.equal((await stat(filePath)).mode & 0o777, 0o600);
    assert.deepEqual(await readMemberHostIdentity(filePath), { kind: "present", identity: PIN_HOST });
    if (process.platform !== "win32") {
      await chmod(filePath, 0o644);
      assert.equal((await readMemberHostIdentity(filePath)).kind, "unsafe");
      await chmod(filePath, 0o600);
      const linkPath = join(connectorDir, "pin-link.json");
      await symlink(filePath, linkPath);
      assert.equal((await readMemberHostIdentity(linkPath)).kind, "unsafe");
    }
    assert.equal((await readMemberHostIdentity(filePath, { platform: "win32", windowsPrivacy: winPrivacy(false) })).kind, "unsafe");
  });
});

void test("MemberHostIdentityStore updates only from authenticated WAN hello.ack and never from LAN or downgrades", async () => {
  await withTempDir(async (dir) => {
    const filePath = memberHostIdentityPath(join(dir, "connector"));
    const store = new MemberHostIdentityStore({ path: filePath, ...winOpts() });
    assert.deepEqual(await store.recordHelloAck("lan", PIN_HOST), { updated: false, reason: "non-wan-source" });
    assert.equal(existsSync(filePath), false);
    assert.deepEqual(await store.recordHelloAck("wan", PIN_HOST), { updated: true });
    const firstInode = (await stat(filePath)).ino;
    assert.deepEqual(await store.recordHelloAck("wan", PIN_HOST), { updated: false, reason: "unchanged" });
    assert.equal((await stat(filePath)).ino, firstInode);
    assert.deepEqual(await store.recordHelloAck("lan", { ...PIN_HOST, hostNumber: 4 }), { updated: false, reason: "non-wan-source" });
    assert.deepEqual(await store.recordHelloAck("wan", { ...PIN_HOST, hostNumber: 2 }), { updated: false, reason: "older" });
    assert.deepEqual(await store.recordHelloAck("wan", { ...PIN_HOST, hostNodeId: "other-host", hostNumber: 3 }), { updated: false, reason: "same-number" });
    const nextHost: HostIdentity = { hostNodeId: "m6-host", hostNumber: 4, lanCert: PIN_HOST.lanCert };
    assert.deepEqual(await store.recordHelloAck("wan", nextHost), { updated: true });
    assert.deepEqual(await readMemberHostIdentity(filePath), { kind: "present", identity: nextHost });
    assert.equal(existsSync(join(dir, HOST_FAULT_FILE_NAME)), false);
  });
});

void test("member pin store preserves invalid or unsafe files with one diagnostic and cleans only temp on pre-rename Windows privacy failure", async () => {
  await withTempDir(async (dir) => {
    const connectorDir = join(dir, "connector");
    await mkdir(connectorDir, { recursive: true });
    const filePath = memberHostIdentityPath(connectorDir);
    await writeFile(filePath, "{corrupt", { mode: 0o600 });
    const invalidDiag: string[] = [];
    const invalidStore = new MemberHostIdentityStore({ path: filePath, onDiagnostic: (line) => invalidDiag.push(line), ...(process.platform === "win32" ? { windowsPrivacy: winPrivacy(true), windowsWritePrivacy: powershellPrivacy() } : {}) });
    assert.deepEqual(await invalidStore.recordHelloAck("wan", PIN_HOST), { updated: false, reason: "unreadable-pin" });
    assert.equal(await readFile(filePath, "utf8"), "{corrupt");
    assert.equal(invalidDiag.length, 1);

    const unsafeDiag: string[] = [];
    const unsafeStore = new MemberHostIdentityStore({ path: filePath, platform: "win32", onDiagnostic: (line) => unsafeDiag.push(line), windowsPrivacy: winPrivacy(false), windowsWritePrivacy: { writePrivateFile: () => Promise.resolve(true) } });
    assert.deepEqual(await unsafeStore.recordHelloAck("wan", PIN_HOST), { updated: false, reason: "unreadable-pin" });
    assert.equal(await readFile(filePath, "utf8"), "{corrupt");
    assert.equal(unsafeDiag.length, 1);

    const preRename = await writeMemberHostIdentity(filePath, PIN_HOST, {
      platform: "win32", windowsPrivacy: winPrivacy(false),
      windowsWritePrivacy: { writePrivateFile: async (target, text) => { await writeFile(target, text, { mode: 0o600 }); return true; } },
    });
    assert.equal(preRename.written, false);
    assert.equal(await readFile(filePath, "utf8"), "{corrupt");
    assert.deepEqual(await readdir(connectorDir), ["host-identity.json"]);
  });
});

void test("checkLanPeerIdentity accepts LAN only on exact same (hostNodeId, hostNumber) and warns without writing host-fault.json on higher hostNumber", async () => {
  await withTempDir(async (dir) => {
    const filePath = memberHostIdentityPath(join(dir, "connector"));
    const warnings: string[] = [];
    const store = new MemberHostIdentityStore({ path: filePath, ...winOpts(), onDiagnostic: (line) => warnings.push(line) });
    assert.equal((await store.verifyLanPeer({ hostNodeId: "m5-host", hostNumber: 3 })).accepted, false);
    await store.recordHelloAck("wan", PIN_HOST);
    assert.deepEqual(await store.verifyLanPeer({ hostNodeId: "m5-host", hostNumber: 3 }), { accepted: true, standing: "same" });
    for (const bad of [{ hostNodeId: "m5-host", hostNumber: 2 }, { hostNodeId: "other-host", hostNumber: 3 }, { hostNodeId: "m5-host" }]) {
      assert.equal((await store.verifyLanPeer(bad)).accepted, false);
    }
    const higher = checkLanPeerIdentity(PIN_HOST, { hostNodeId: "m6-host", hostNumber: 4 }, (line) => warnings.push(line));
    assert.deepEqual(higher, { accepted: false, standing: "newer", reason: "higher-host-number" });
    assert.equal(warnings.some((line) => line.includes("higher host number") && line.includes("4")), true);
    assert.equal(existsSync(join(dir, HOST_FAULT_FILE_NAME)) || existsSync(join(dir, "connector", HOST_FAULT_FILE_NAME)), false);
  });
});

void test("FleetConnector persists WAN hello.ack hostIdentity into the member pin store", async () => {
  await withTempDir(async (dir) => {
    const filePath = memberHostIdentityPath(join(dir, "connector"));
    const socket = fakeSocket();
    const credential: MachineCredential = { nodeId: "member-a", secret: "member-a-secret-value-here" };
    const realStore = new MemberHostIdentityStore({ path: filePath, ...winOpts() });
    let pending: Promise<unknown> | undefined;
    const connector = new FleetConnector({
      nodeLock: { path: join(dir, "node-lock"), release: () => Promise.resolve() }, uplinkUrl: "ws://127.0.0.1:1/connector", credential,
      daemon: { clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304 },
      session: { defaultGeometry: { width: 120, height: 40 }, maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000 },
      feedSource: { nodeId: credential.nodeId, subscribe: (_e, lifecycle) => { lifecycle?.open?.(1); return () => undefined; } },
      reconnectInitialDelayMs: 60_000, reconnectMaxDelayMs: 60_000, socketFactory: () => socket,
      observationFactory: fakeObservations().factory, probeClaudeNeverOpened: () => Promise.resolve(false),
      hostIdentityStore: {
        recordHelloAck: (source, id) => { pending = realStore.recordHelloAck(source, id); return pending as ReturnType<MemberHostIdentityStore["recordHelloAck"]>; },
        verifyLanPeer: (observed) => realStore.verifyLanPeer(observed),
      },
    });
    try {
      connector.start(); socket.open();
      socket.receive(JSON.stringify({ type: ["connector", "hello", "ack"].join("."), protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: credential.nodeId, fence: 0, hostIdentity: PIN_HOST }));
      assert.ok(pending); await pending;
      assert.deepEqual(await readMemberHostIdentity(filePath), { kind: "present", identity: PIN_HOST });
    } finally { await connector.stop(); }
  });
});
