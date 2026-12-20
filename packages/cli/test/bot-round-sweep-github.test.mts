/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {GITHUB_API_ORIGIN} from '@cairn/contract/config';
import {GithubClient} from '../src/bot-round-sweep/github.ts';

function response(body: unknown, headers = '', status = 200): string {
  return `HTTP/2.0 ${status} Status\nx-ratelimit-remaining: 4000\n${headers}\n${JSON.stringify(body)}`;
}
function fixture(options: {request: (endpoint: string) => Promise<unknown>}): GithubClient {
  return new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), request: async endpoint => response(await options.request(endpoint))});
}

void test('empty inventory is an error when the repo has merged PRs in the requested window', async () => {
  const client = fixture({request: async endpoint => endpoint.startsWith('search/') ? {items: [], total_count: 0} : [{number: 7, merged_at: '2026-10-12T12:00:00Z'}]});
  await assert.rejects(client.inventory('owner/repo', '2026-10-12T00:00:00Z'), /empty.*merged/i);
});
void test('a bounded inventory searches only its slice and ignores merged PRs after the slice', async () => {
  const endpoints: string[] = [];
  const client = fixture({request: async endpoint => {
    endpoints.push(endpoint);
    return endpoint.startsWith('search/') ? {items: [], total_count: 0} : [{number: 9, merged_at: '2026-10-14T12:00:00Z', updated_at: '2026-10-14T12:00:00Z'}];
  }});
  assert.deepEqual(await client.inventory('owner/repo', '2026-10-12T00:00:00Z', '2026-10-13T00:00:00Z'), []);
  assert.ok(decodeURIComponent(endpoints[0] ?? '').includes('merged:2026-10-12T00:00:00Z..2026-10-13T00:00:00Z'));
});
void test('incomplete search results fail instead of silently dropping merged PRs', async () => {
  const client = fixture({request: async () => ({items: [{number: 7}], total_count: 1, incomplete_results: true})});
  await assert.rejects(client.inventory('owner/repo', '2026-10-12T00:00:00Z'), /incomplete/i);
});
void test('Link follows a short check page and total_count verifies completeness', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sweep-github-'));
  const client = new GithubClient({stateDir, request: async endpoint => response({total_count: 2, check_runs: [endpoint.endsWith('page=2') ? 2 : 1]}, endpoint.endsWith('page=2') ? '' : `Link: <${GITHUB_API_ORIGIN}/repos/owner/repo/commits/head/check-runs?per_page=100&page=2>; rel="next"\n`)});
  assert.deepEqual(await client.pages('repos/owner/repo/commits/head/check-runs', 'check_runs'), [1, 2]);
  const incomplete = fixture({request: async () => ({total_count: 2, check_runs: [1]})});
  await assert.rejects(incomplete.pages('repos/owner/repo/commits/head/check-runs', 'check_runs'), /incomplete/i);
});
void test('REST file and commit caps fail even without a next Link', async () => {
  for (const [resource, limit] of [['files', 3000], ['commits', 250]] as const) {
    const client = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), request: async endpoint => {
      const page = Number(new URL(endpoint, GITHUB_API_ORIGIN).searchParams.get('page'));
      const count = Math.max(0, Math.min(100, limit - (page - 1) * 100));
      const next = page * 100 < limit ? `Link: <${GITHUB_API_ORIGIN}/repos/owner/repo/pulls/7/${resource}?per_page=100&page=${page + 1}>; rel="next"\n` : '';
      return response(Array.from({length: count}, () => ({})), next);
    }});
    await assert.rejects(client.pages(`repos/owner/repo/pulls/7/${resource}`), /cap/i);
  }
});
void test('injected transport cannot bypass hourly cap or remaining reserve', async () => {
  const stateDir = mkdtempSync(join(tmpdir(), 'sweep-github-'));
  writeFileSync(join(stateDir, 'github-requests.jsonl'), Array.from({length: 1500}, () => JSON.stringify({at: Date.now()})).join('\n') + '\n');
  let called = false;
  const capped = new GithubClient({stateDir, request: async () => {called = true; return response({});}});
  await assert.rejects(capped.request('repos/owner/repo'), /1500/);
  assert.equal(called, false);
});
void test('injected transport cannot bypass remaining reserve', async () => {
  const reserved = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), request: async () => 'HTTP/2.0 200 OK\nx-ratelimit-remaining: 2000\n\n{}'});
  await assert.rejects(reserved.request('repos/owner/repo'), /remaining/);
  await assert.rejects(reserved.request('repos/owner/repo'), /stopped/);
});
void test('403 and 429 rate limits latch for exhausted remaining or retry-after', async () => {
  for (const headers of ['HTTP/2.0 403 Forbidden\nx-ratelimit-remaining: 0', 'HTTP/2.0 403 Forbidden\nx-ratelimit-remaining: 4000\nretry-after: 60', 'HTTP/2.0 429 Too Many Requests\nx-ratelimit-remaining: 4000\nretry-after: 60']) {
    const client = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-rate-limit-')), request: async () => headers + '\n\n{}'});
    await assert.rejects(client.request('repos/owner/repo'), /STOP/);
    await assert.rejects(client.request('repos/owner/repo'), /stopped/);
  }
});
