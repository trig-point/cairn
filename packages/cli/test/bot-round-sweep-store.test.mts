/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {ReviewStore, routeCall} from '../src/bot-round-sweep/store.ts';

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
