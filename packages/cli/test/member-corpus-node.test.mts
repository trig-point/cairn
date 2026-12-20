import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import test from "node:test";
import type WebSocket from "ws";
import type { CairnConfigInput } from "@cairn/contract/config";
import { CONNECTOR_PROTOCOL_VERSION } from "@cairn/contract/fleet";
import { probeAdmission, type AdmissionSocketFactory } from "../src/admission-probe.ts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { memberFixture, memberRequest, SteppedAdmissionClock } from "./member-install-fixture.mts";

type Member = Awaited<ReturnType<typeof memberFixture>>;
const rerun = { role: "member" as const, overwrite: false };

async function withMember(body: (member: Member) => Promise<void>): Promise<void> {
  const member = await memberFixture();
  try { await body(member); } finally { await member.close(); }
}

/** What the host's sidecar acknowledges; the corpus node is the host config's corpus.canonicalNodeId. */
function admitWith(member: Member, canonicalCorpusNodeId: string | undefined): void {
  member.control.admission = { kind: "admitted", nodeId: "member-node", ...(canonicalCorpusNodeId === undefined ? {} : { canonicalCorpusNodeId }) };
}

const memberCorpusNode = async (member: Member) => (JSON.parse(await readFile(member.paths.configPath, "utf8")) as CairnConfigInput).corpus?.canonicalNodeId;

void test("a member never writes its own node as the corpus node", async () => withMember(async (member) => {
  admitWith(member, "member-node");
  const outcome = await runMemberInstall(memberRequest, member.context);
  assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
  assert.equal(await memberCorpusNode(member), undefined);
  assert.match(member.warnings.join("\n"), /corpus/u);
}));

void test("a member follows the host when the corpus moves to another machine", async () => withMember(async (member) => {
  admitWith(member, "host-node");
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  admitWith(member, "jetliner-node");
  const moved = await runMemberInstall(rerun, member.context);
  assert.equal(moved.status, "written", moved.status === "refused" ? moved.reason : "");
  assert.equal(await memberCorpusNode(member), "jetliner-node");
}));

function ackingSocket(ack: Record<string, unknown>): AdmissionSocketFactory {
  return () => {
    const socket = new EventEmitter() as EventEmitter & { send(text: string): void; terminate(): void };
    socket.terminate = () => undefined;
    socket.send = () => { queueMicrotask(() => socket.emit("message", Buffer.from(JSON.stringify(ack)))); };
    queueMicrotask(() => socket.emit("open"));
    return socket as unknown as WebSocket;
  };
}

const probeWith = (canonicalCorpusNodeId: unknown) => probeAdmission({ url: "ws://127.0.0.1:8422/connector", nodeId: "member-node", secret: "c2VjcmV0",
  forkCommit: "fixture-fork", daemonProtocolVersion: 22, clock: new SteppedAdmissionClock(),
  socket: ackingSocket({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: "member-node", fence: 0, canonicalCorpusNodeId }) });

void test("the corpus node on the host's acknowledgment reaches the member's config", async () => withMember(async (member) => {
  const result = await probeWith("host-node");
  assert.equal(result.kind === "admitted" ? result.canonicalCorpusNodeId : result.kind, "host-node");
  member.control.admission = result;
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  assert.equal(await memberCorpusNode(member), "host-node");
}));

void test("a malformed corpus node on the acknowledgment writes none, with one warning naming it", async () => withMember(async (member) => {
  const result = await probeWith("not a node");
  assert.equal(result.kind, "admitted");
  member.control.admission = result;
  assert.equal((await runMemberInstall(memberRequest, member.context)).status, "written");
  assert.equal(await memberCorpusNode(member), undefined);
  assert.deepEqual(member.warnings.filter((line) => line.startsWith("host corpus machine ignored: ")), ["host corpus machine ignored: canonicalCorpusNodeId: not a node id"]);
}));
