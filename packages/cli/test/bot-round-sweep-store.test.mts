/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {openReviewHistory, openReviewRoundWriter} from '@cairn/review-store';
import {ReviewStore, routeCall} from '../src/bot-round-sweep/store.ts';
import {loadSql} from '../../review-store/test/support.mts';

void test('prior queries only the qualified repository and includes resolved historical records', async () => {
  const store = new ReviewStore(async (_name, args) => {
    assert.equal(args.repo, 'owner/repo');
    if ('pr' in args) return args.repo === 'owner/repo' ? {status: 'matched', rounds: [{seat: 'macroscopeapp[bot]'}, {seat: 'cubic:bot'}]} : {status: 'matched', rounds: [{seat: 'cubic:bot'}]};
    return [{seat: 'coderabbitai[bot]', targetRef: 'head'}];
  });
  const seats = await store.prior({repo: 'owner/repo', number: 7, headRefOid: 'head', commits: []});
  assert.deepEqual([...seats].sort(), ['coderabbit', 'cubic', 'macroscopeapp[bot]']);
});
void test('unknown store query results fail instead of becoming an empty prior set', async () => {
  const store = new ReviewStore(async (_name, args) => 'pr' in args ? {status: 'unexpected'} : []);
  await assert.rejects(store.prior({repo: 'owner/repo', number: 7, headRefOid: 'head', commits: []}), /Unknown PR review query result/);
});
const round = {correlationId: 'backfill:owner/repo#7:macroscopeapp[bot]', repo: 'owner/repo', targetRef: 'head', changedFiles: ['src.ts'], census: [{seatId: 'macroscopeapp[bot]', startedAt: '2026-10-12T12:00:00.000Z', durationMs: 60000, durationSource: 'reported' as const, timedOut: false as const, outcome: {status: 'reviewed' as const, text: 'Reviewed', usage: null}, inspected: ['src.ts']}], findings: []};
void test('recording requires a durable receipt and matching readback', async () => {
  const expected = {...round.census[0], seat: 'macroscopeapp[bot]', outcomeStatus: 'reviewed', targetRef: 'head', findings: []};
  const store = new ReviewStore(async name => name === 'review_record' ? {status: 'recorded', roundKey: 'key'} : [expected]);
  assert.equal((await store.record(round)).roundKey, 'key');
  const missing = new ReviewStore(async () => ({status: 'recorded'}));
  await assert.rejects(missing.record(round), /receipt/);
  const incorrect = new ReviewStore(async name => name === 'review_record' ? {status: 'recorded', roundKey: 'key'} : [{...expected, durationMs: 0}]);
  await assert.rejects(incorrect.record(round), /timing mismatch/);
});

void test('the sweep records and reads back through the review history route and starts no aidb server', async () => {
  const operations: {name: string; arguments: Record<string, unknown>; operationId?: string}[] = [];
  const stored = {...round.census[0], seat: 'macroscopeapp[bot]', outcomeStatus: 'reviewed', targetRef: 'head', findings: []};
  const reply = (value: unknown) => ({kind: 'fleet', result: {outcome: 'tool-result', result: {isError: false, content: [{type: 'text', text: JSON.stringify(value)}]}}});
  const paths = {stateRoot: '/state', credentialPath: '/credential'};
  const call = routeCall(paths, (async (receivedPaths: unknown, operation: (typeof operations)[number]) => {
    assert.deepEqual(receivedPaths, paths);
    operations.push(operation);
    return reply(operation.name === 'review_record' ? {status: 'recorded', roundKey: 'key'} : [stored]);
  }) as never);
  assert.equal((await new ReviewStore(call).record(round)).status, 'recorded');
  assert.deepEqual(operations.map(operation => operation.name), ['review_record', 'review_query']);
  assert.match(operations[0]?.operationId ?? '', /^bot-round-sweep:[0-9a-f]{32}$/);
  assert.equal(operations[1]?.operationId, undefined);
  await new ReviewStore(call).record(round);
  assert.equal(operations[2]?.operationId, operations[0]?.operationId);
});
void test('a review route refusal fails the call instead of reading as an empty result', async () => {
  const call = routeCall({stateRoot: '/state', credentialPath: '/credential'}, (async () => ({kind: 'local-unavailable', reason: 'stopped'})) as never);
  await assert.rejects(call('review_query', {repo: 'owner/repo'}), /local-unavailable/);
});

interface Asked {limit: number; from?: string; to?: string; pr?: number}
const paths = {stateRoot: '/state', credentialPath: '/credential'};
const fleet = (result: unknown) => ({kind: 'fleet', result});
const answer = (value: unknown, isError = false) => fleet({outcome: 'tool-result', result: {isError, content: [{type: 'text', text: JSON.stringify(value)}]}});
const tooLarge = fleet({outcome: 'unavailable', reason: 'reply-too-large'});
const target = {repo: 'owner/repo', number: 7, headRefOid: 'head', commits: []};
/** A history newest first, whose replies hold at most `capacity` rounds. */
function history(stamps: number[], capacity: number) {
  const stored = stamps.map((stamp, index) => ({seat: `seat-${index}`, targetRef: 'head', roundKey: `key-${index}`, recordedAt: new Date(stamp * 1000).toISOString()}));
  const asked: Asked[] = [];
  const call = routeCall(paths, (async (_paths: unknown, operation: {arguments: Asked}) => {
    const args = operation.arguments;
    if (args.pr !== undefined) return answer({status: 'no-form-matched', rounds: []});
    asked.push(args);
    const page = stored.filter(row => (!args.from || row.recordedAt >= args.from) && (!args.to || row.recordedAt <= args.to)).slice(0, args.limit);
    return page.length > capacity ? tooLarge : answer(page);
  }) as never);
  return {stored, asked, store: new ReviewStore(call)};
}

void test('a repository history too large for one reply is read whole through smaller pages', async () => {
  const {stored, asked, store} = history([6, 5, 4, 4, 2, 1], 3);
  assert.deepEqual([...await store.prior(target)].sort(), stored.map(row => row.seat));
  assert.deepEqual(asked.slice(0, 6).map(args => args.limit), [100, 50, 25, 12, 6, 3]);
  assert.deepEqual((await store['snapshot']('owner/repo')).map(row => row.roundKey), stored.map(row => row.roundKey));
});
void test('a page of one round that is still too large fails with the reason', async () => {
  const {asked, store} = history([1], 0);
  await assert.rejects(store.prior(target), /review_query: review history unavailable \(reply-too-large\)/);
  assert.deepEqual(asked.map(args => args.limit), [100, 50, 25, 12, 6, 3, 1]);
});
void test('a timestamp with more rounds than its reply may hold is refused as incomplete', async () => {
  const {store} = history([1, 1, 1], 2);
  await assert.rejects(store.prior(target), /timestamp saturated/);
});
void test('a failed repository read is asked once and fails every pull request of that repository', async () => {
  let requests = 0;
  const store = new ReviewStore(routeCall(paths, (async () => { requests++; return fleet({outcome: 'unavailable', reason: 'data-host-unavailable'}); }) as never));
  for (const number of [7, 8]) await assert.rejects(store.prior({...target, number}), /review_query: review history unavailable \(data-host-unavailable\)/);
  assert.equal(requests, 1);
});
void test('a busy refusal is retried for twenty seconds and then fails with its reason', async () => {
  const busy = [{kind: 'local-unavailable', reason: 'busy'}, answer({code: 'STORE_ERROR', message: 'Review history lock is busy'}, true)];
  let now = 0;
  const waits: number[] = [];
  const clock = {now: () => now, wait: async (milliseconds: number) => { waits.push(milliseconds); now += milliseconds; }};
  const pauses = [500, 1000, ...Array<number>(9).fill(2000), 500];
  for (const refusal of busy) {
    const replies = [refusal, answer([])];
    assert.deepEqual(await routeCall(paths, (async () => replies.shift()) as never, clock)('review_query', {}), []);
    assert.deepEqual(waits.splice(0), [500]);
    let requests = 0;
    await assert.rejects(routeCall(paths, (async () => { requests++; return refusal; }) as never, clock)('review_query', {}), /review_query: .*busy/);
    assert.equal(requests, 13);
    assert.deepEqual(waits.splice(0), pauses);
  }
  const attempts: (string | undefined)[] = [];
  const record = routeCall(paths, (async (_paths: unknown, operation: {operationId?: string}) => { attempts.push(operation.operationId); return busy[1]; }) as never, clock);
  await assert.rejects(record('review_record', {...round}), /review_record: .*busy/);
  assert.match(attempts[0] ?? '', /^bot-round-sweep:/);
  assert.deepEqual(attempts, Array(13).fill(attempts[0]));
});
void test('a refusal that only mentions the word busy is not retried', async () => {
  let requests = 0;
  const call = routeCall(paths, (async () => { requests++; return answer({code: 'AMBIGUOUS_REPO', message: 'owner/busy is ambiguous'}, true); }) as never);
  await assert.rejects(call('review_query', {}), /owner\/busy is ambiguous/);
  assert.equal(requests, 1);
});
void test('a local refusal names what the connector knows', async () => {
  const call = routeCall(paths, (async () => ({kind: 'local-unavailable', reason: 'stopped'})) as never);
  await assert.rejects(call('review_query', {}), /review_query: review history local-unavailable \(stopped\)/);
});
void test('pages keep the shrunken size while each timestamp read starts at the full size', async () => {
  const {stored, asked, store} = history([3, 2, 1], 1);
  assert.deepEqual([...await store.prior(target)].sort(), stored.map(row => row.seat));
  assert.deepEqual(asked.map(args => args.limit), [100, 50, 25, 12, 6, 3, 1, 100, 1, 100, 1, 100, 1]);
});

void test('after a rename the sweep sees what it filed under the old name, so it files nothing twice', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'sweep-rename-'));
  const databasePath = join(directory, 'history.db');
  const sql = new DatabaseSync(databasePath);
  loadSql(sql, readFileSync(new URL('../../review-store/test/revision-2.sql', import.meta.url), 'utf8'), "INSERT INTO store_meta VALUES ('schema_revision', '2')");
  sql.exec('PRAGMA journal_mode = WAL');
  sql.prepare('SELECT COUNT(*) FROM store_meta').get();
  const options = {databasePath, environment: {}};
  const writer = openReviewRoundWriter(options);
  const reader = openReviewHistory(options);
  context.after(() => { reader.close(); writer.close(); sql.close(); rmSync(directory, {recursive: true, force: true}); });
  const filed = {...round, changedFiles: ['src.ts'], findings: []};
  assert.equal(writer.recordRound(filed, '2026-10-12T12:00:00.000Z').ok, true);
  writer.changeRepositoryLink({action: 'link', githubId: 7, from: 'owner/repo', to: 'owner/renamed'});

  const store = new ReviewStore(async (_name, args) => reader.queryRounds(args, '2026-10-12T13:00:00.000Z'));
  assert.deepEqual([...await store.prior({repo: 'owner/renamed', number: 7, headRefOid: 'head', commits: []})], ['macroscopeapp[bot]']);
});
