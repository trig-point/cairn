import assert from "node:assert/strict";
import test from "node:test";
import { parseClientMessage, parseServerMessage } from "../src/index.ts";

const id = "a0000000-0000-4000-8000-000000000000";
const postedAt = "2026-12-17T13:00:00.000Z";
const sender = { kind: "cairn", node: "member", value: "orchestrator" };
const director = { kind: "cairn", node: "host", value: "director" };
const body = { kind: "decision", ticket: "CAI-6095", need: "Choose a route", evidence: "#2942" };
const request = { type: "director.inbox.request", requestId: "request", paneId: "pane-1" };
const post = { ...request, operation: { action: "post", id, body } };
const reply = { type: "director.inbox.result", requestId: request.requestId };
const entry = { id, sender, director, postedAt, body, acknowledgedAt: null, askId: null };
const status = { ticket: "CAI-6095", whatChanged: "Defined the contract", timestamp: postedAt };

void test("director inbox messages round trip posts, unread reads, acks, escalations and status", () => {
  assert.deepEqual(parseClientMessage(post), post);
  for (const operation of [
    { action: "read" }, { action: "ack", id }, { action: "escalate", id },
    { action: "status-put", body: status }, { action: "status-read" },
  ]) assert.deepEqual(parseClientMessage({ ...request, operation }), { ...request, operation });
  for (const result of [
    { kind: "entry", entry }, { kind: "entry", entry: { ...entry, askId: id, acknowledgedAt: postedAt } },
    { kind: "unread", entries: [entry], hasMore: false }, { kind: "unread", entries: [], hasMore: false },
    { kind: "status", snapshots: [{ sender, body: status }] },
    { kind: "status-saved" }, { kind: "error", code: "inbox-full" },
  ]) assert.deepEqual(parseServerMessage({ ...reply, result }), { ...reply, result });
});

void test("director inbox refuses malformed reports and status bodies", () => {
  assert.throws(() => parseClientMessage({ ...post, operation: { ...post.operation, body: { ...body, evidence: "/private" } } }), /Use an HTTPS URL/);
  assert.throws(() => parseClientMessage({ ...request, operation: { action: "status-put", body: { ...status, timestamp: "" } } }), /operation[\s\S]*body/);
  assert.throws(() => parseClientMessage({ ...post, operation: { ...post.operation, id: "" } }), /operation[\s\S]*id/);
  assert.throws(() => parseClientMessage({ ...post, operation: { ...post.operation, wake: true } }), /wake/);
});

void test("director inbox refuses an oversized report body", () => {
  const oversized = { ...body, options: Array.from({ length: 12 }, () => "界".repeat(100)) };
  assert.throws(() => parseClientMessage({ ...post, operation: { ...post.operation, body: oversized } }), /2048 UTF-8 bytes/);
});

void test("director inbox caps unread batches by entry count and UTF-8 bytes", () => {
  const parse = (entries: unknown[]) => parseServerMessage({ ...reply, result: { kind: "unread", entries, hasMore: true } });
  assert.equal(parse(Array.from({ length: 20 }, () => entry)).type, reply.type);
  assert.throws(() => parse(Array.from({ length: 21 }, () => entry)), /20/);
  const largeEntry = { ...entry, body: { ...body, options: Array.from({ length: 5 }, () => "界".repeat(100)) } };
  assert.equal(parse(Array.from({ length: 4 }, () => largeEntry)).type, reply.type);
  assert.throws(() => parse(Array.from({ length: 5 }, () => largeEntry)), /8192 UTF-8 bytes/);
  assert.throws(() => parse([{ sender, body: status }]), /postedAt/);
});
