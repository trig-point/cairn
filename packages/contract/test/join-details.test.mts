import assert from "node:assert/strict";
import test from "node:test";
import { fetchJoinDestination, fetchJoinDetails, hostJoinDestination, joinDetailsBody, JOIN_DETAILS_PATH, MAX_JOIN_DETAILS_BYTES, type JoinDetailsFetch } from "../src/fleet/join-details.ts";

const HOST = ["uplink", "example", "test"].join(".");
const DESTINATION = { hostNodeId: "host", browserOrigin: `https://${["cairn", "example", "test"].join(".")}`, uplinkUrl: `wss://${HOST}/connector`, reviewResearchHost: "host", modelGatewayMachine: null };

void test("join details keep the existing research backend when review history has its own host", () => {
  const config = {
    daemon: { nodeId: DESTINATION.hostNodeId }, sidecar: { fleet: {} },
    tunnel: { browserHostname: new URL(DESTINATION.browserOrigin).hostname, uplinkHostname: HOST },
    fleet: { reviewResearchHostNodeId: DESTINATION.reviewResearchHost },
    reviewHistory: { dataHostNodeId: "separate-review-host" },
  };
  assert.deepEqual(hostJoinDestination(config), { ...DESTINATION, reviewDataHost: "separate-review-host" });
});

void test("join details from a host without review history hold exactly the five original keys", () => {
  const config = {
    daemon: { nodeId: DESTINATION.hostNodeId }, sidecar: { fleet: {} },
    tunnel: { browserHostname: new URL(DESTINATION.browserOrigin).hostname, uplinkHostname: HOST },
    fleet: { reviewResearchHostNodeId: DESTINATION.reviewResearchHost },
  };
  assert.deepEqual(Object.keys(hostJoinDestination(config)!).toSorted(), ["browserOrigin", "hostNodeId", "modelGatewayMachine", "reviewResearchHost", "uplinkUrl"]);
});

function serving(body: string | Uint8Array<ArrayBuffer>, status = 200): { fetch: JoinDetailsFetch; urls: string[]; inits: RequestInit[] } {
  const urls: string[] = [], inits: RequestInit[] = [];
  return { urls, inits, fetch: (url, init) => { urls.push(url); inits.push(init); return Promise.resolve(new Response(body, { status })); } };
}

void test("a host address fetches the join destination from the fixed path without following redirects", async () => {
  for (const typed of [HOST, `https://${HOST}`, `https://${HOST.toUpperCase()}/`]) {
    const host = serving(JSON.stringify({ version: 1, destination: DESTINATION }));
    assert.deepEqual(await fetchJoinDestination(typed, { fetch: host.fetch }), DESTINATION);
    assert.deepEqual(host.urls, [`https://${HOST}${JOIN_DETAILS_PATH}`]);
    assert.equal(host.inits[0]!.redirect, "manual");
  }
});

void test("a served destination carries the review data host only as a node ID beside the five current keys", async () => {
  const withDataHost = { ...DESTINATION, reviewDataHost: "review-host" };
  assert.deepEqual(await fetchJoinDestination(HOST, { fetch: serving(JSON.stringify({ version: 1, destination: DESTINATION })).fetch }), DESTINATION, "an older host");
  assert.deepEqual(await fetchJoinDestination(HOST, { fetch: serving(JSON.stringify({ version: 1, destination: withDataHost })).fetch }), withDataHost, "a host with a data host");
  for (const destination of [{ ...DESTINATION, reviewDataHost: "not a node" }, { ...DESTINATION, reviewDataHost: null }, { ...DESTINATION, scheduledRepository: "x" }, { ...withDataHost, token: "x" }]) {
    await assert.rejects(fetchJoinDestination(HOST, { fetch: serving(JSON.stringify({ version: 1, destination })).fetch }), { message: `${HOST} sent unreadable join details.` }, JSON.stringify(destination));
  }
});

void test("the page carries the host's number beside the destination, and a host without one reads as no number", async () => {
  assert.deepEqual(JSON.parse(joinDetailsBody(DESTINATION, 4)), { version: 1, number: 4, destination: DESTINATION });
  assert.deepEqual(await fetchJoinDetails(HOST, { fetch: serving(joinDetailsBody(DESTINATION, 4)).fetch }), { destination: DESTINATION, number: 4 });
  assert.deepEqual(await fetchJoinDetails(HOST, { fetch: serving(joinDetailsBody(DESTINATION)).fetch }), { destination: DESTINATION, number: undefined });
});

void test("a join line is not an address and is never fetched", async () => {
  const line = `${Buffer.from(JSON.stringify({ version: 1, destination: DESTINATION })).toString("base64url")}.${"a".repeat(64)}`;
  for (const value of [line, [192, 0, 2, 5].join(".")]) assert.equal(await fetchJoinDestination(value, { fetch: () => assert.fail(`${value} must not be fetched`) }), undefined);
});

void test("a wrong, unreachable, malformed or oversized reply is refused with a plain message", async () => {
  const unreadable = `${HOST} sent unreadable join details.`;
  const rows: ReadonlyArray<Readonly<{ name: string; fetch: JoinDetailsFetch; message: string }>> = [
    { name: "unreachable", fetch: () => Promise.reject(new TypeError("fetch failed")), message: `Cannot reach ${HOST}.` },
    { name: "no join details", fetch: serving("", 404).fetch, message: `No join details at ${HOST}; use the uplink hostname.` },
    { name: "sign-in redirect", fetch: serving("", 302).fetch, message: `No join details at ${HOST}; use the uplink hostname.` },
    { name: "missing field", fetch: serving(JSON.stringify({ version: 1, destination: { uplinkUrl: DESTINATION.uplinkUrl, modelGatewayMachine: null } })).fetch, message: unreadable },
    { name: "uplink with userinfo", fetch: serving(JSON.stringify({ version: 1, destination: { ...DESTINATION, uplinkUrl: `wss://user@${HOST}/connector` } })).fetch,
      message: `Join details from ${HOST} name another uplink address.` },
    { name: "uplink with a port", fetch: serving(JSON.stringify({ version: 1, destination: { ...DESTINATION, uplinkUrl: `wss://${HOST}:8443/connector` } })).fetch,
      message: `Join details from ${HOST} name another uplink address.` },
    { name: "oversized", fetch: serving(" ".repeat(MAX_JOIN_DETAILS_BYTES + 1)).fetch, message: `Join details from ${HOST} are too large.` },
    { name: "not JSON", fetch: serving("<html>").fetch, message: unreadable },
    { name: "not UTF-8", fetch: serving(new Uint8Array([0xff, 0xfe])).fetch, message: unreadable },
    { name: "unknown field", fetch: serving(JSON.stringify({ version: 1, destination: DESTINATION, token: "x" })).fetch, message: unreadable },
    { name: "number zero", fetch: serving(JSON.stringify({ version: 1, number: 0, destination: DESTINATION })).fetch, message: unreadable },
    { name: "other version", fetch: serving(JSON.stringify({ version: 2, destination: DESTINATION })).fetch, message: unreadable },
    { name: "another uplink host", fetch: serving(JSON.stringify({ version: 1, destination: { ...DESTINATION, uplinkUrl: `wss://${["elsewhere", "example", "test"].join(".")}/connector` } })).fetch,
      message: `Join details from ${HOST} name another uplink address.` },
  ];
  for (const row of rows) await assert.rejects(fetchJoinDestination(HOST, { fetch: row.fetch }), { message: row.message }, row.name);
  const cancelled = new Error("cancelled");
  await assert.rejects(fetchJoinDestination(HOST, { signal: AbortSignal.abort(), fetch: () => Promise.reject(cancelled) }), cancelled, "a cancelled run keeps its own error");
});
