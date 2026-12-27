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

const login = 'macroscopeapp';
const times = {created: '2026-10-12T10:00:00Z', merged: '2026-10-12T12:00:00Z'};
const more = {hasNextPage: false};
function list(...nodes: unknown[]) { return {pageInfo: more, nodes}; }
function graphqlPull(reactors = 0, filesHaveMore = false) {
  const author = {__typename: 'Bot', login};
  const inline = (id: string, replyTo: string | null, state = 'SUBMITTED') => ({fullDatabaseId: id, state, author, body: 'finding', path: 'a.ts', line: 2, originalLine: 2, createdAt: times.created, originalCommit: {oid: 'head'}, commit: {oid: 'head'}, replyTo: replyTo ? {fullDatabaseId: replyTo} : null, reactionGroups: [{reactors: {totalCount: reactors}}]});
  return {mergedAt: times.merged, headRefOid: 'head', files: {pageInfo: {hasNextPage: filesHaveMore}, nodes: [{path: 'a.ts'}]},
    comments: list({author: null, createdAt: times.created, body: 'note'}), reviews: list({author, submittedAt: times.created, body: 'review', commit: {oid: 'head'}}),
    reviewThreads: list({comments: list(inline('7', null))}, {comments: list(inline('5', null), inline('9', '5'), inline('11', '5', 'PENDING'))}), commits: list({commit: {oid: 'head', committedDate: times.created}}),
    head: {nodes: [{commit: {oid: 'head', checkSuites: list({app: {slug: login}, checkRuns: list({conclusion: 'SUCCESS', startedAt: times.created, completedAt: times.merged})})}}]}};
}
function restAnswer(endpoint: string): unknown {
  const user = {login: `${login}[bot]`};
  if (endpoint.includes('/check-runs')) return {total_count: 1, check_runs: [{app: {slug: login}, conclusion: 'success', head_sha: 'head', started_at: times.created, completed_at: times.merged}]};
  if (endpoint.includes('/reviews')) return [{user, body: 'review', submitted_at: times.created, commit_id: 'head'}];
  if (endpoint.includes('/issues/')) return [{user: {login: 'ghost'}, body: 'note', created_at: times.created}];
  if (endpoint.includes('/files')) return [{filename: 'a.ts'}];
  if (endpoint.includes('/commits')) return [{sha: 'head', commit: {committer: {date: times.created}}}];
  if (endpoint.includes('/comments')) return [5, 7, 9].map(id => ({id, user, body: 'finding', path: 'a.ts', line: 2, original_line: 2, created_at: times.created, original_commit_id: 'head', commit_id: 'head', ...(id === 9 ? {in_reply_to_id: 5} : {})}));
  return {number: 7, merged_at: times.merged, head: {sha: 'head'}};
}
const entry = {repo: 'owner/repo', number: 7};
void test('a batch gives the same evidence as the seven calls', async () => {
  const client = fixture({request: async endpoint => endpoint === 'graphql' ? {data: {p0: {pullRequest: graphqlPull()}}} : restAnswer(endpoint)});
  const [batched] = await client.batch([entry]);
  const single = await client.detail(entry);
  assert.deepEqual(batched, single);
});
void test('a further page or a reaction leaves the pull request to detail()', async () => {
  const client = fixture({request: async () => ({data: {p0: {pullRequest: graphqlPull(0, true)}, p1: {pullRequest: graphqlPull(1)}}})});
  assert.deepEqual(await client.batch([entry, {...entry, number: 8}]), [null, null]);
});
void test('a last commit that is not the head leaves the pull request to detail()', async () => {
  const client = fixture({request: async () => ({data: {p0: {pullRequest: {...graphqlPull(), headRefOid: 'moved'}}}})});
  assert.deepEqual(await client.batch([entry]), [null]);
});
void test('a refused pull request fails alone when gh exits non-zero', async () => {
  const answer = {data: {p0: {pullRequest: graphqlPull()}, p1: {pullRequest: graphqlPull()}, p2: {pullRequest: null}}, errors: [{type: 'FORBIDDEN', message: 'Resource not accessible', path: ['p1', 'pullRequest']}]};
  const client = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), runGh: async () => { throw Object.assign(new Error('gh exited 1'), {stdout: response(answer)}); }});
  const [read, refused, missing] = await client.batch([entry, {...entry, number: 8}, {...entry, number: 9}]);
  assert.ok(read && !(read instanceof Error));
  assert.ok(refused instanceof Error && missing instanceof Error);
  assert.match(refused.message, /Resource not accessible/);
  assert.match(missing.message, /missing/);
});
void test('a GraphQL rate limit stops every later request', async () => {
  const client = fixture({request: async () => ({errors: [{type: 'RATE_LIMITED', message: 'Quota used up'}]})});
  await assert.rejects(client.batch([entry]), /^Error: STOP: GitHub rate limit/);
  await assert.rejects(client.request('repos/owner/repo'), /^Error: STOP:.*stopped/);
  const secondary = fixture({request: async () => ({errors: [{message: 'You have exceeded a secondary rate limit'}]})});
  await assert.rejects(secondary.batch([entry]), /^Error: STOP: GitHub rate limit/);
});
void test('a 403 or 429 naming a rate limit stops, an ordinary 403 does not', async () => {
  for (const status of [403, 429]) {
    const limited = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), request: async () => response({message: 'You have exceeded a secondary rate limit'}, '', status)});
    await assert.rejects(limited.request('repos/owner/repo'), /^Error: STOP: GitHub rate limit/);
  }
  const refused = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), request: async () => response({message: 'Resource not accessible'}, '', 403)});
  await assert.rejects(refused.request('repos/owner/repo'), /Unexpected GitHub status 403/);
  await assert.rejects(refused.request('repos/owner/repo'), /Unexpected GitHub status 403/);
});
void test('inventory carries each merge time', async () => {
  const client = fixture({request: async () => ({total_count: 1, items: [{number: 7, pull_request: {merged_at: times.merged}}]})});
  assert.deepEqual(await client.inventory('owner/repo', '2026-10-12T00:00:00Z'), [{...entry, mergedAt: times.merged}]);
});
// The error GitHub sends a token without the checks permission, as captured from a private repository on Dec 27.
function refusal(suite: number, changes: {type?: string; message?: string; path?: (string | number)[]} = {}) {
  return {type: 'FORBIDDEN', path: ['p0', 'pullRequest', 'head', 'nodes', 0, 'commit', 'checkSuites', 'nodes', suite],
    extensions: {saml_failure: false, ip_allow_list_failure: false}, message: 'Resource not accessible by personal access token', ...changes};
}
function withoutSuites() {
  const pull = graphqlPull();
  return {...pull, head: {nodes: [{commit: {oid: 'head', checkSuites: {pageInfo: more, nodes: [null, null]}}}]}};
}
void test('refused check suites leave the reviews and comments, marked as unread', async () => {
  const answer = {data: {p0: {pullRequest: withoutSuites()}}, errors: [refusal(0), refusal(1)]};
  const client = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), runGh: async () => { throw Object.assign(new Error('gh exited 1'), {stdout: response(answer)}); }});
  const [read] = await client.batch([entry]);
  assert.ok(read && !(read instanceof Error));
  assert.equal(read.checksRefused, true);
  assert.deepEqual(read.checkRuns, []);
  assert.equal(read.reviews.length, 1);
});
void test('any other error at or around the check suites stays an error', async () => {
  const others = [[refusal(0, {type: 'NOT_FOUND'}), refusal(1)], [refusal(0, {message: 'Something went wrong'}), refusal(1)],
    [refusal(0, {path: ['p0', 'pullRequest', 'head', 'nodes', 0, 'commit', 'checkSuites']}), refusal(1)], [refusal(0)]];
  for (const errors of others) {
    const client = fixture({request: async () => ({data: {p0: {pullRequest: withoutSuites()}}, errors})});
    const [read] = await client.batch([entry]);
    assert.ok(read instanceof Error, JSON.stringify(errors));
  }
});
void test('detail() reads past refused check runs and no other 403', async () => {
  const detailClient = (message: string) => new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')),
    request: async endpoint => endpoint.includes('/check-runs') ? response({message}, '', 403) : response(restAnswer(endpoint))});
  const read = await detailClient('Resource not accessible by personal access token').detail(entry);
  assert.equal(read.checksRefused, true);
  assert.deepEqual(read.checkRuns, []);
  assert.equal(read.reviews.length, 1);
  await assert.rejects(detailClient('Must have admin rights').detail(entry), /status 403/);
  const page = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')),
    request: async endpoint => endpoint.includes('/check-runs') ? 'HTTP/2.0 403 Forbidden\nx-ratelimit-remaining: 4000\n\n<html>Forbidden</html>' : response(restAnswer(endpoint))});
  await assert.rejects(page.detail(entry), /status 403/);
});
void test('each owner is asked in its own query and every request names its repository', async () => {
  const repos: (string | undefined)[] = [];
  const client = new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), runGh: async (args, _options, repo) => {
    repos.push(repo);
    const query = args.find(arg => arg.startsWith('query='));
    if (!query) return {stdout: response(restAnswer(String(args[2])))};
    const headRefOid = query.includes('owner:"other"') ? 'moved' : 'head';
    return {stdout: response({data: Object.fromEntries([...query.matchAll(/(p\d+):repository/g)].map(match => [String(match[1]), {pullRequest: {...graphqlPull(), headRefOid}}] as const))})};
  }});
  const read = await client.batch([entry, {repo: 'other/repo', number: 7}, {repo: 'Owner/second', number: 7}]);
  assert.deepEqual(read.map(result => result === null ? null : (result as {repo: string}).repo), ['owner/repo', null, 'Owner/second']);
  await client.detail({repo: 'other/repo', number: 7});
  assert.deepEqual(repos, ['owner/repo', 'other/repo', ...Array<string>(7).fill('other/repo')]);
});
void test("one owner's failed query fails its pull requests alone, and a STOP ends the whole read", async () => {
  const client = (failure: string) => new GithubClient({stateDir: mkdtempSync(join(tmpdir(), 'sweep-github-')), runGh: async (_args, _options, repo) => {
    if (repo?.startsWith('other/')) throw new Error(failure);
    return {stdout: response({data: {p0: {pullRequest: graphqlPull()}}})};
  }});
  const entries = [{repo: 'other/repo', number: 7}, entry];
  const [refused, read] = await client('token refused').batch(entries);
  assert.ok(refused instanceof Error && read && !(read instanceof Error));
  assert.equal(refused.message, 'token refused');
  await assert.rejects(client('STOP: GitHub remaining 2000').batch(entries), /^Error: STOP: GitHub remaining/);
});
