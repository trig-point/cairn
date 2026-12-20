import assert from "node:assert/strict";
import { readFile, rm, writeFile } from "node:fs/promises";
import { readOptional } from "../../../test-support/gateway-install-fields.mts";
import { poll, replaceInstalled } from "./gateway-services.mts";
import { SETUP_CLOUDFLARE_API, SETUP_CLOUDFLARE_TUNNEL_SUFFIX } from "./install-access.mts";

export type Attempt = { run: string; attempt: string; replica: string };
type DnsRecord = { id: string; name: string; content: string; comment: string; type: string; proxied: boolean };
export type DnsOptions = { zoneId: string; zone: string; tunnelId: string; tokenFile: string;
  ended: (owner: Attempt, signal: AbortSignal) => Promise<boolean> };
const ownerComment = (owner: Attempt) => `cairn-journey-7:${owner.replica}:${owner.run}:${owner.attempt}`;
const recordLabel = (owner: Attempt) => `r-j7-${owner.replica}-${owner.run}-${owner.attempt}`;
const ownerPattern = /^cairn-journey-7:([a-z0-9-]+):([1-9]\d*):([1-9]\d*)$/u;
const dnsId = /^[a-f0-9]{32}$/u;

export function relayHostname(owner: Attempt, zone: string): string {
  const label = recordLabel(owner);
  assert.ok(ownerPattern.test(ownerComment(owner)) && label.length <= 63 &&
    /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/u.test(zone), "Invalid journey DNS hostname");
  return `${label}.${zone}`;
}

export function gatewayDns(options: DnsOptions, owner: Attempt, receipt: string, fetcher: typeof fetch = fetch) {
  const comment = ownerComment(owner);
  const name = relayHostname(owner, options.zone);
  const content = options.tunnelId + SETUP_CLOUDFLARE_TUNNEL_SUFFIX;
  assert.ok(dnsId.test(options.zoneId) && /^[a-f0-9-]{36}$/u.test(options.tunnelId), "Invalid journey DNS identity");
  const endpoint = `${SETUP_CLOUDFLARE_API}/zones/${options.zoneId}/dns_records`;
  const identity = { zoneId: options.zoneId, name, content, comment };
  const saveId = (id: string, signal: AbortSignal) =>
    replaceInstalled(receipt, JSON.stringify({ ...identity, id }), process.platform === "win32" ? "win32" : "darwin", signal);

  async function request(signal: AbortSignal, suffix = "", method = "GET", body?: object) {
    const token = (await readFile(options.tokenFile, "utf8")).trim();
    assert.ok(token.length > 0, "Cloudflare DNS token file is empty");
    const response = await fetcher(endpoint + suffix, { method, redirect: "error", signal,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const answer = await response.json() as { success?: boolean; result?: unknown; result_info?: { page: number; total_pages: number }; errors?: { code: number }[] };
    if (method === "GET" && /^\/[a-f0-9]{32}$/u.test(suffix) && response.status === 404 &&
      answer.success === false && answer.errors?.some((error) => error.code === 81044)) return undefined;
    assert.ok(response.ok && answer.success === true && "result" in answer, `Cloudflare DNS ${method} failed (HTTP ${response.status})`);
    return answer;
  }
  function record(value: unknown): DnsRecord {
    const data = value as Partial<DnsRecord> | null;
    assert.ok(data && typeof data.id === "string" && dnsId.test(data.id) && typeof data.name === "string" &&
      typeof data.content === "string" && typeof data.type === "string" && typeof data.proxied === "boolean" &&
      (data.comment === undefined || data.comment === null || typeof data.comment === "string"), "Cloudflare DNS record unreadable");
    return { id: data.id, name: data.name, content: data.content, type: data.type, proxied: data.proxied, comment: data.comment ?? "" };
  }
  async function list(parameter: string, value: string, signal: AbortSignal): Promise<DnsRecord[]> {
    const records = new Map<string, DnsRecord>();
    for (let page = 1; ; page++) {
      const query = new URLSearchParams({ [parameter]: value, per_page: "100", page: String(page) });
      const result = await request(signal, `?${query}`);
      const count = result?.result_info?.total_pages;
      assert.ok(Array.isArray(result?.result) && result.result_info?.page === page && Number.isSafeInteger(count) &&
        count! >= 0 && count! <= 1_000, "Cloudflare DNS page unreadable");
      for (const item of result.result.map(record)) {
        assert.ok(!records.has(item.id), "Cloudflare DNS listing repeated a record");
        records.set(item.id, item);
      }
      if (page >= count!) return [...records.values()];
    }
  }
  const owns = (item: DnsRecord, expectedName: string, expectedComment: string, expectedTarget = content) =>
    item.type === "CNAME" && item.proxied && item.name === expectedName && item.content === expectedTarget && item.comment === expectedComment;
  async function remove(item: Pick<DnsRecord, "id" | "name" | "comment" | "content">, signal: AbortSignal): Promise<void> {
    const path = `/${item.id}`;
    const found = await request(signal, path);
    if (found === undefined) return;
    const current = record(found.result);
    assert.ok(current.id === item.id && owns(current, item.name, item.comment, item.content), "Cloudflare DNS record changed before cleanup");
    let failure: unknown;
    try { await request(signal, path, "DELETE"); } catch (error) { failure = error; }
    if (await request(signal, path) !== undefined) throw new Error("Journey DNS record still exists", { cause: failure });
  }
  return {
    name,
    async create(signal: AbortSignal) {
      const prefix = `r-j7-${owner.replica}-`;
      for (const item of await list("name.startswith", prefix, signal)) {
        const previous = ownerPattern.exec(item.comment);
        if (previous?.[1] !== owner.replica || item.comment === comment) continue;
        const attempt = { replica: previous[1], run: previous[2]!, attempt: previous[3]! };
        const label = recordLabel(attempt);
        if (label.length > 63 || item.name !== `${label}.${options.zone}`) continue;
        if (item.content.endsWith(SETUP_CLOUDFLARE_TUNNEL_SUFFIX) &&
          /^[a-f0-9-]{36}$/u.test(item.content.slice(0, -SETUP_CLOUDFLARE_TUNNEL_SUFFIX.length)) &&
          owns(item, item.name, item.comment, item.content) && await options.ended(attempt, signal)) await remove(item, signal);
      }
      assert.equal((await list("name.exact", name, signal)).length, 0, "Journey DNS hostname already exists");
      await writeFile(receipt, JSON.stringify(identity), { flag: "wx", mode: 0o600 });
      const answer = record((await request(signal, "", "POST", { name, content, comment, type: "CNAME", proxied: true }))?.result);
      assert.ok(owns(answer, name, comment), "Cloudflare created an unexpected DNS record");
      await saveId(answer.id, signal);
    },
    async restore(signal: AbortSignal) {
      const text = await readOptional(receipt);
      if (text === undefined) return;
      const saved = JSON.parse(text) as typeof identity & { id?: string };
      assert.ok(Object.entries(identity).every(([key, value]) => saved[key as keyof typeof identity] === value), "DNS receipt belongs to a different attempt");
      let id = saved.id;
      if (id === undefined) {
        const found = await poll("the ambiguous DNS create", signal, async () => {
          const matches = (await list("name.exact", name, signal)).filter((item) => owns(item, name, comment));
          assert.ok(matches.length <= 1, "Lost DNS create reply has multiple matching records");
          return matches[0];
        });
        id = found.id;
        await saveId(id, signal);
      }
      assert.ok(typeof id === "string" && dnsId.test(id), "Invalid DNS receipt record ID");
      await remove({ ...identity, id }, signal);
      await rm(receipt);
    },
  };
}
