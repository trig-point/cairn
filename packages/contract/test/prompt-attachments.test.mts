import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PROMPT_ATTACHMENTS,
  MAX_PROMPT_ATTACHMENT_BYTES,
  MAX_PROMPT_ATTACHMENT_TOTAL_BYTES,
  checkEncodedPromptAttachments,
  parseClientMessage,
  promptImageTypeOf,
} from "../src/index.ts";
import {
  parseConnectorFrame,
  parseSidecarFrame,
  serializeFrame,
} from "../src/fleet.ts";
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff, 0xe0];

function base64Of(bytes: readonly number[]): string {
  return Buffer.from(bytes).toString("base64");
}

const pngData = base64Of([...PNG_SIGNATURE, 1, 2, 3, 4]);
const jpegData = base64Of([...JPEG_SIGNATURE, 9, 9]);
const gifData = base64Of([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0, 0]);

void test("an image is PNG or JPEG by its first bytes, never by what it claims to be", () => {
  assert.equal(promptImageTypeOf(Uint8Array.from([...PNG_SIGNATURE, 0])), "png");
  assert.equal(promptImageTypeOf(Uint8Array.from(JPEG_SIGNATURE)), "jpeg");
  assert.equal(promptImageTypeOf(Uint8Array.from([0x47, 0x49, 0x46, 0x38])), undefined);
  assert.equal(promptImageTypeOf(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50])), undefined);
  assert.equal(promptImageTypeOf(Uint8Array.from(PNG_SIGNATURE.slice(0, 7))), undefined);
  assert.equal(promptImageTypeOf(new Uint8Array()), undefined);
});

void test("a batch within every limit passes", () => {
  assert.equal(checkEncodedPromptAttachments([{ data: pngData }, { data: jpegData }]), undefined);
});

void test("count, type and encoding are each refused by name", () => {
  const tooMany = Array.from({ length: MAX_PROMPT_ATTACHMENTS + 1 }, () => ({ data: pngData }));
  assert.equal(checkEncodedPromptAttachments(tooMany), "count");
  assert.equal(checkEncodedPromptAttachments([]), "count");
  assert.equal(checkEncodedPromptAttachments([{ data: gifData }]), "type");
  assert.equal(checkEncodedPromptAttachments([{ data: "" }]), "encoding");
  assert.equal(checkEncodedPromptAttachments([{ data: `${pngData.slice(0, -4)}!!!!` }]), "encoding");
  assert.equal(checkEncodedPromptAttachments([{ data: pngData.slice(0, -1) }]), "encoding");
  assert.equal(checkEncodedPromptAttachments([{ data: `${pngData}\n` }]), "encoding");
});

void test("an oversize image is refused from its encoded length before any of it is read", () => {
  const encodedLimit = 4 * Math.ceil(MAX_PROMPT_ATTACHMENT_BYTES / 3);
  // Not base64 at all: a length check that ran after a content scan would answer "encoding".
  const oversize = "!".repeat(encodedLimit + 4);
  assert.equal(checkEncodedPromptAttachments([{ data: oversize }]), "image-size");
});

void test("an image one byte over the per-image limit is refused and one at it passes", () => {
  const atLimit = Buffer.alloc(MAX_PROMPT_ATTACHMENT_BYTES);
  Buffer.from(PNG_SIGNATURE).copy(atLimit);
  assert.equal(checkEncodedPromptAttachments([{ data: atLimit.toString("base64") }]), undefined);
  const overLimit = Buffer.alloc(MAX_PROMPT_ATTACHMENT_BYTES + 1);
  Buffer.from(PNG_SIGNATURE).copy(overLimit);
  assert.equal(checkEncodedPromptAttachments([{ data: overLimit.toString("base64") }]), "image-size");
});

void test("images that each pass but together exceed the per-prompt limit are refused", () => {
  const eachBytes = Math.floor(MAX_PROMPT_ATTACHMENT_TOTAL_BYTES / 3) + 3;
  const image = Buffer.alloc(eachBytes);
  Buffer.from(PNG_SIGNATURE).copy(image);
  const data = image.toString("base64");
  assert.equal(checkEncodedPromptAttachments([{ data }, { data }]), undefined);
  assert.equal(checkEncodedPromptAttachments([{ data }, { data }, { data }]), "total-size");
});

void test("a prompt may carry images, and an image-only prompt parses with empty text", () => {
  const withImages = parseClientMessage({
    type: "session.prompt",
    requestId: "request-1",
    nodeId: "node-1",
    sessionId: "session-1",
    epoch: 2,
    prompt: "what is this",
    attachments: [{ data: pngData }],
  });
  assert.equal(withImages.type, "session.prompt");
  assert.deepEqual("attachments" in withImages ? withImages.attachments : undefined, [{ data: pngData }]);
  const imageOnly = parseClientMessage({
    type: "session.prompt",
    requestId: "request-2",
    nodeId: "node-1",
    sessionId: "session-1",
    epoch: 2,
    prompt: "",
    attachments: [{ data: pngData }],
  });
  assert.equal(imageOnly.type === "session.prompt" ? imageOnly.prompt : undefined, "");
  assert.throws(() => parseClientMessage({
    type: "session.prompt",
    requestId: "request-3",
    nodeId: "node-1",
    sessionId: "session-1",
    epoch: 2,
    prompt: "x",
    attachments: [],
  }));
});

void test("an agent.prompt request carries the batch through the uplink unchanged", () => {
  const request = {
    type: "connector.action.request",
    requestId: "uplink-1",
    nodeId: "node-1",
    budgetMs: 30_000,
    lateReplyGraceMs: 1_000,
    fence: 1,
    daemonGeneration: 1,
    action: "agent.prompt",
    payload: { paneId: "pane-1", text: "", attachments: [{ data: pngData }, { data: jpegData }] },
  } as const;
  const parsed = parseSidecarFrame(serializeFrame(request));
  assert.deepEqual(parsed, request);
  const textOnly = parseSidecarFrame(serializeFrame({ ...request, payload: { paneId: "pane-1", text: "hi" } }));
  assert.deepEqual(textOnly.type === "connector.action.request" ? textOnly.payload : undefined, { paneId: "pane-1", text: "hi" });
});

void test("an agent.prompt reply keeps the path list, and a reply without one still parses", () => {
  const reply = {
    type: "connector.action.reply",
    requestId: "uplink-1",
    action: "agent.prompt",
    outcome: "ok",
    result: { accepted: true, attachmentPaths: ["/state/attachments/a.png"] },
  } as const;
  assert.deepEqual(parseConnectorFrame(JSON.stringify(reply)), reply);
  const legacy = parseConnectorFrame(JSON.stringify({ ...reply, result: { accepted: true } }));
  assert.deepEqual(legacy.type === "connector.action.reply" && legacy.outcome === "ok" ? legacy.result : undefined, { accepted: true });
});

void test("an agent.prompt reply carries Claude Code's submission outcome, and an unknown one reads unconfirmed", () => {
  const reply = {
    type: "connector.action.reply",
    requestId: "uplink-1",
    action: "agent.prompt",
    outcome: "ok",
    result: { accepted: true, attachmentPaths: ["/state/attachments/a.png"], submission: "held" },
  } as const;
  for (const submission of ["confirmed", "held", "not-sent", "unconfirmed"] as const) {
    assert.deepEqual(parseConnectorFrame(JSON.stringify({ ...reply, result: { ...reply.result, submission } })), {
      ...reply,
      result: { ...reply.result, submission },
    });
  }
  const unknown = parseConnectorFrame(JSON.stringify({ ...reply, result: { ...reply.result, submission: "sent-twice" } }));
  assert.equal(unknown.type === "connector.action.reply" && unknown.outcome === "ok" ? (unknown.result as { submission?: string }).submission : undefined, "unconfirmed");
});
