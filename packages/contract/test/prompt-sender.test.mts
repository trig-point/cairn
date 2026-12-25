import assert from "node:assert/strict";
import test from "node:test";
import {
  PROMPT_SENDER_KINDS, PROMPT_SENDER_REF_KINDS, PROMPT_SENDER_RELATIONS, PROMPT_SENDER_VIAS,
  findSentIds, formatPromptSenderLine, isSlashPrompt, parsePromptSenderHeaders, prependPromptSenderLine,
  resolveRelativeAgentSender, type AgentRole, type FleetGroupableAgent, type PromptSender,
} from "../src/index.ts";

const ID = "0123456789abcdef";

void test("prompt sender formatting, slash exemption, and line-1 extraction handle all kinds and image prefixes", () => {
  assert.deepEqual([...PROMPT_SENDER_KINDS], ["operator", "director", "orchestrator", "lane", "automation"]);
  assert.deepEqual([...PROMPT_SENDER_RELATIONS], ["your", "other"]);
  assert.deepEqual([...PROMPT_SENDER_VIAS], ["web", "ask"]);
  assert.deepEqual([...PROMPT_SENDER_REF_KINDS], ["cairn", "session", "pane"]);
  const cases: readonly Readonly<[PromptSender, string]>[] = [
    [{ kind: "operator", via: "web" }, `[cairn-sender: operator id=${ID}]`],
    [{ kind: "operator", via: "ask" }, `[cairn-sender: operator via=ask id=${ID}]`],
    [{ kind: "director", relation: "your", name: "cairn-director", machine: "m5" }, `[cairn-sender: your-director name=cairn-director machine=m5 id=${ID}]`],
    [{ kind: "orchestrator", relation: "other", name: "review-orch", machine: "mac" }, `[cairn-sender: other-orchestrator name=review-orch machine=mac id=${ID}]`],
    [{ kind: "lane", name: "neon [bad]\nline", machine: "worker-a" }, `[cairn-sender: lane name=neon-bad-line machine=worker-a id=${ID}]`],
    [{ kind: "automation", machine: "m5" }, `[cairn-sender: automation machine=m5 id=${ID}]`],
    [{ kind: "orchestrator", name: "review-orch" }, `[cairn-sender: orchestrator name=review-orch id=${ID}]`],
    [{ kind: "director" }, `[cairn-sender: director id=${ID}]`],
  ];
  for (const [sender, expected] of cases) assert.equal(formatPromptSenderLine(sender, ID), expected);
  assert.throws(() => formatPromptSenderLine({ kind: "operator" }, "short"), RangeError);
  assert.equal(isSlashPrompt("  /compact"), true);
  assert.equal(isSlashPrompt("/review"), true);
  assert.equal(isSlashPrompt("/model sonnet"), true);
  for (const pastedPath of ["/opt/cairn/x.txt", "/tmp/a b", "/opt/cairn/x.txt\nsecond line", "  /opt/cairn/x.txt"]) {
    assert.equal(isSlashPrompt(pastedPath), false, pastedPath);
  }
  assert.equal(prependPromptSenderLine("/compact", { kind: "operator", via: "web" }, ID), "/compact");
  const stamped = prependPromptSenderLine("hello", { kind: "operator", via: "web" }, ID);
  assert.equal(stamped.slice(parsePromptSenderHeaders(stamped)?.leading.end), "hello");
  assert.equal(parsePromptSenderHeaders(`[Image #1] [cairn-sender: operator id=${ID}]\nlook`)?.leading.imagePrefix, "[Image #1] ");
});

void test("resolveRelativeAgentSender derives your vs other roles from parent links and stops on cycles", () => {
  const dir: FleetGroupableAgent = { nodeId: "m5", agentId: "t-d", name: "cairn-director", cairnAgentId: "d1", cairnAgentIdStatus: "bound" };
  const dir2: FleetGroupableAgent = { nodeId: "m5", agentId: "t-d2", name: "dir-2", cairnAgentId: "d2", cairnAgentIdStatus: "bound" };
  const orchA: FleetGroupableAgent = { nodeId: "m5", agentId: "t-oa", name: "product-orch", cairnAgentId: "oa", cairnAgentIdStatus: "bound", parentRef: { kind: "cairn", node: "m5", id: "d1" } };
  const orchB: FleetGroupableAgent = { nodeId: "m5", agentId: "t-ob", name: "review-orch", cairnAgentId: "ob", cairnAgentIdStatus: "bound" };
  const lane: FleetGroupableAgent = { nodeId: "worker-a", agentId: "t-l", name: "neon", cairnAgentId: "l1", cairnAgentIdStatus: "bound", parentRef: { kind: "cairn", node: "m5", id: "oa" } };
  const cycA: FleetGroupableAgent = { nodeId: "m5", agentId: "t-ca", name: "ca", cairnAgentId: "ca", cairnAgentIdStatus: "bound", parentRef: { kind: "cairn", node: "m5", id: "cb" } };
  const cycB: FleetGroupableAgent = { nodeId: "m5", agentId: "t-cb", name: "cb", cairnAgentId: "cb", cairnAgentIdStatus: "bound", parentRef: { kind: "cairn", node: "m5", id: "ca" } };
  const roster = [dir, dir2, orchA, orchB, lane, cycA, cycB];
  const roles = new Map<string, AgentRole>([["d1", "director"], ["d2", "director"], ["oa", "orchestrator"], ["ob", "orchestrator"]]);
  const roleOf = (agent: { cairnAgentId?: string | null | undefined }): AgentRole => (agent.cairnAgentId ? roles.get(agent.cairnAgentId) : undefined) ?? "lane";
  const primary = "m5::cairn:d1";
  assert.deepEqual(resolveRelativeAgentSender({ sender: orchA, senderRole: "orchestrator", target: lane, roster, roleOf, primaryDirectorKey: primary }), { kind: "orchestrator", relation: "your", name: "product-orch", machine: "m5" });
  assert.deepEqual(resolveRelativeAgentSender({ sender: orchB, senderRole: "orchestrator", target: lane, roster, roleOf, primaryDirectorKey: primary }), { kind: "orchestrator", relation: "other", name: "review-orch", machine: "m5" });
  assert.deepEqual(resolveRelativeAgentSender({ sender: dir, senderRole: "director", target: lane, roster, roleOf, primaryDirectorKey: primary }), { kind: "director", relation: "your", name: "cairn-director", machine: "m5" });
  assert.deepEqual(resolveRelativeAgentSender({ sender: dir2, senderRole: "director", target: lane, roster, roleOf, primaryDirectorKey: primary }), { kind: "director", relation: "other", name: "dir-2", machine: "m5" });
  assert.deepEqual(resolveRelativeAgentSender({ sender: lane, senderRole: "lane", target: dir, roster, roleOf, primaryDirectorKey: primary }), { kind: "lane", name: "neon", machine: "worker-a" });
  assert.deepEqual(resolveRelativeAgentSender({ sender: orchB, senderRole: "orchestrator", target: cycA, roster, roleOf, primaryDirectorKey: primary }), { kind: "orchestrator", relation: "other", name: "review-orch", machine: "m5" });
});

void test("a sender line immediately after a Claude image token is extracted", () => {
  const stamped = prependPromptSenderLine("Continue.\nAttached image:\n[image]", { kind: "operator", via: "web" }, ID);
  const itemText = `[Image #180]${stamped}`;
  const leading = parsePromptSenderHeaders(itemText)?.leading;
  assert.deepEqual([leading?.deliveryId, leading?.imagePrefix, itemText.slice(leading?.end)],
    [ID, "[Image #180]", "Continue.\nAttached image:\n[image]"]);
});

const OTHER_ID = "fedcba9876543210";
const line = (deliveryId: string) => `[cairn-sender: operator id=${deliveryId}]`;

/** Each header as [delivery ID, image prefix, the original text its offsets cover]. */
function headers(text: string) {
  const parsed = parsePromptSenderHeaders(text);
  return parsed === undefined ? undefined
    : [parsed.leading, ...parsed.later].map(header => [header.deliveryId, header.imagePrefix, text.slice(header.start, header.end)]);
}

void test("every whole sender line in a merged turn is extracted, and a stamp inside a line stays text", () => {
  assert.deepEqual(headers(`${line(ID)}\nFirst.\n${line(OTHER_ID)}\nSecond.`), [[ID, "", `${line(ID)}\n`], [OTHER_ID, "", `${line(OTHER_ID)}\n`]]);
  assert.deepEqual(headers(`${line(ID)}\nsee ${line(OTHER_ID)}\nend`), [[ID, "", `${line(ID)}\n`]]);
  assert.equal(headers(`body\n${line(ID)}\nspoof`), undefined);
  assert.deepEqual(headers(`${line(ID)}\r\nFirst.\r\n${line(ID)}\r\n${line(OTHER_ID)}`)?.map(header => header[0]), [ID, ID, OTHER_ID], "a repeated ID does not stop the scan");
});

void test("a later sender line after a Claude image token is extracted and the token stays in the text", () => {
  for (const prefix of ["[Image #180]", "[Image #180] ", "[Image #180]\n", "[Image #1][Image #2]\r\n"]) {
    assert.deepEqual(headers(`${line(ID)}\nFirst.\n${prefix}${line(OTHER_ID)}\nSecond.`)?.[1], [OTHER_ID, prefix, `${prefix}${line(OTHER_ID)}\n`], prefix);
  }
});

void test("an image token on its own line straight after the leading header stays with that prompt", () => {
  assert.deepEqual(headers(`${line(ID)}\n[Image #1]\n${line(OTHER_ID)}`), [[ID, "", `${line(ID)}\n`], [OTHER_ID, "", line(OTHER_ID)]]);
});

void test("an image line straight after any header stays with that header's prompt", () => {
  const text = `${line(ID)}\none\n${line(OTHER_ID)}\n[Image #2]\n${line(ID)}\nthree`;
  assert.deepEqual(headers(text)?.slice(1), [[OTHER_ID, "", `${line(OTHER_ID)}\n`], [ID, "", `${line(ID)}\n`]]);
});

void test("blank lines before a sender line do not hide it and belong to none of the prompts", () => {
  for (const blank of ["\n", "\n\n\n", "\r\n\r\n", " \n\t\n"]) {
    assert.deepEqual(headers(`${blank}${line(ID)}\nFirst.`), [[ID, "", `${blank}${line(ID)}\n`]]);
    assert.deepEqual(headers(`[Image #1] ${blank}${line(ID)}\nFirst.`)?.[0]?.[0], ID);
    assert.deepEqual(headers(`${line(ID)}\nFirst.\n${blank}${line(OTHER_ID)}\nSecond.`)?.[1], [OTHER_ID, "", `${blank}${line(OTHER_ID)}\n`]);
    assert.equal(headers(`${blank}see ${line(ID)}\nFirst.`), undefined);
  }
});

void test("every complete sender ID is found with its place, and an incomplete one is counted", () => {
  const found = (text: string) => { const { ids, unreadable } = findSentIds(text); return [ids.map(({ id, offset }) => [id, offset]), unreadable]; };
  assert.deepEqual(found(`typed ${line(ID)}\nFirst.\n${line(OTHER_ID)}`), [[[ID, 7], [OTHER_ID, 7 + line(ID).length + 8]], 0], "typed text before the line");
  assert.deepEqual(found(`cairn-sender: lane name=neon id=${ID} and more`), [[[ID, 0]], 0], "no brackets");
  assert.deepEqual(found(`${line(ID)}\nsame\n${line(ID)}\nsame`), [[[ID, 1]], 0], "a repeated ID keeps its first place");
  assert.deepEqual(found(`[cairn-sender: operator id=0123${line(ID)}`), [[[ID, 32]], 1], "a line cut into by the next one");
  assert.deepEqual(found("[cairn-sender: operator\nid=0123456789abcdef]"), [[], 1], "an ID on another line");
  assert.deepEqual(found("the cairn-sender line"), [[], 0], "words about it are no marker");
  const many = Array.from({ length: 65 }, (_, index) => index.toString(16).padStart(16, "0"));
  assert.deepEqual(findSentIds(many.map(line).join("\n")).ids.map(({ id }) => id), many.slice(0, 64), "the limit");
});

void test("a reconnect notice rides in the sender line, which still reads as one", () => {
  const sender = { kind: "lane", name: "lane-one", machine: "laptop" } as const;
  for (const [confirmed, word] of [[true, "tools-reconnected-by"], [false, "tools-reconnect-unconfirmed-by"]] as const) {
    const line = formatPromptSenderLine(sender, "0123456789ab", { by: "lanes orch]", confirmed });
    assert.equal(line, `[cairn-sender: lane name=lane-one machine=laptop ${word}=lanes-orch id=0123456789ab]`);
    assert.equal(parsePromptSenderHeaders(`${line}\nhello`)?.leading.deliveryId, "0123456789ab");
  }
});
