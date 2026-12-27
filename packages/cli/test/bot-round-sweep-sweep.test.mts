/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {parseArgs, runSweep} from '../src/bot-round-sweep/sweep.ts';
import {runBotRoundSweepCommand} from '../src/bot-round-sweep/command.ts';
import type {PullRequestEvidence} from '../src/bot-round-sweep/recorder.ts';

const operator = 'sweep-operator';
const pr: PullRequestEvidence = {repo: 'owner/repo', number: 7, headRefOid: 'head', mergedAt: '2026-10-12T12:00:00Z', reviews: [], comments: [], reviewThreads: [], files: [{path: 'src.ts'}], commits: [], checkRuns: [{app: {slug: 'macroscopeapp'}, conclusion: 'success', head_sha: 'head', started_at: '2026-10-12T10:00:00Z', completed_at: '2026-10-12T10:01:00Z'}]};
void test('CLI accepts repeatable repos and rejects missing or malformed dates', () => {
  assert.deepEqual(parseArgs(['--since', '2026-10-12', '--repo', 'owner/repo', '--repo', 'owner/second', '--operator', operator, '--dry-run']), {since: '2026-10-12T00:00:00.000Z', repos: ['owner/repo', 'owner/second'], operator, dryRun: true});
  for (const args of [[], ['--since'], ['--since', 'tomorrow'], ['--since', '2026-02-30'], ['--since', '2026-10-12', '--repo', 'bad'], ['--wat'], ['--since', '2026-10-12'], ['--since', '2026-10-12', '--operator', '-bad']]) assert.throws(() => parseArgs(args));
  assert.equal(parseArgs(['--since', '2026-12-03', '--until', '2026-12-05', '--operator', operator]).until, '2026-12-05T00:00:00.000Z');
  assert.throws(() => parseArgs(['--since', '2026-12-05', '--until', '2026-12-03', '--operator', operator]), /after/);
  assert.equal(parseArgs(['--rolling-days', '7', '--operator', operator], new Date('2026-10-13T10:00:00Z')).since, '2026-10-06T10:00:00.000Z');
});
void test('with no --repo the sweep reads Cairn and agent-config', () => {
  assert.deepEqual(parseArgs(['--since', '2026-10-12', '--operator', operator]).repos, ['trig-point/cairn', 'trig-point/agent-config']);
});
void test('dry run reports a clean pass without writing and recorded seats suppress repeats', async () => {
  let writes = 0;
  const source = {inventory: async () => [{repo: 'owner/repo', number: 7}], detail: async () => pr, comparison: async () => ({files: []})};
  const store = {prior: async () => new Set<string>(), record: async () => {writes++; return {status: 'recorded'};}};
  const result = await runSweep({since: '2026-10-12T00:00:00.000Z', repos: ['owner/repo'], operator, dryRun: true}, source, store);
  assert.equal(result.candidates, 1);
  assert.equal(result.written, 0);
  assert.equal(result.rounds[0]?.findings.length, 0);
  assert.equal(writes, 0);
  const repeat = await runSweep({since: '2026-10-12T00:00:00.000Z', repos: ['owner/repo'], operator, dryRun: false}, source, {...store, prior: async () => new Set(['macroscopeapp[bot]'])});
  assert.equal(repeat.candidates, 0);
  assert.equal(writes, 0);
});

void test('an unreachable repo is named in the result while the other repos still record', async () => {
  const recorded: string[] = [];
  const source = {inventory: async (repo: string) => { if (repo === 'gone/repo') throw new Error('Unexpected GitHub status 404'); return [{repo, number: 7}]; }, detail: async () => pr, comparison: async () => ({files: []})};
  const store = {prior: async () => new Set<string>(), record: async (round: {correlationId: string}) => { recorded.push(round.correlationId); return {status: 'recorded'}; }};
  const result = await runSweep({since: '2026-12-01T00:00:00.000Z', repos: ['gone/repo', 'owner/repo'], operator, dryRun: false}, source, store);
  assert.deepEqual(result.unreachable.map(entry => entry.repo), ['gone/repo']);
  assert.equal(result.written, 1);
  assert.equal(recorded.length, 1);
  await assert.rejects(runSweep({since: '2026-12-01T00:00:00.000Z', repos: ['gone/repo'], operator, dryRun: false}, source, store), /gone\/repo/);
  const warnings: string[] = [];
  const exitCode = await runBotRoundSweepCommand(['--since', '2026-12-01', '--repo', 'gone/repo', '--repo', 'owner/repo', '--operator', operator],
    {environment: {}, print: () => {}, warn: line => {warnings.push(line);}, source, store});
  assert.equal(exitCode, 1);
  assert.deepEqual(warnings, ['Unreachable repos: gone/repo']);
  assert.equal(recorded.length, 2);
});
void test('failed PR reports its step and later PRs still run', async () => {
  const visited: number[] = [];
  const source = {inventory: async () => [{repo: 'owner/repo', number: 1}, {repo: 'owner/repo', number: 2}], detail: async (entry: {number: number}) => {visited.push(entry.number); throw new Error('broken payload');}, comparison: async () => ({files: []})};
  await assert.rejects(runSweep({since: '2026-10-01', repos: ['owner/repo'], operator, dryRun: true}, source, {prior: async () => new Set(), record: async () => ({status: 'recorded'})}), /owner\/repo#1.*detail/);
  assert.deepEqual(visited, [1, 2]);
});

void test('the oldest merge is read first and a refused read is not repeated by detail', async () => {
  const batches: number[][] = [];
  const source = {inventory: async () => [{repo: 'owner/repo', number: 2, mergedAt: '2026-10-12T12:00:00Z'}, {repo: 'owner/repo', number: 1, mergedAt: '2026-10-11T12:00:00Z'}],
    batch: async (entries: {number: number}[]) => { batches.push(entries.map(entry => entry.number)); return [new Error('refused'), pr]; },
    detail: async (): Promise<PullRequestEvidence> => assert.fail('detail was called'), comparison: async () => ({files: []})};
  await assert.rejects(runSweep({since: '2026-10-01', repos: ['owner/repo'], operator, dryRun: true}, source, {prior: async () => new Set(), record: async () => ({status: 'recorded'})}), /^Error: owner\/repo#1 detail: Error: refused$/);
  assert.deepEqual(batches, [[1, 2]]);
});
void test('a stopped run reads no further and counts what it did not reach for each repo', async () => {
  const read: number[] = [];
  const events: unknown[] = [];
  const source = {inventory: async (repo: string) => Array.from({length: repo === 'owner/repo' ? 12 : 1}, (_value, index) => ({repo, number: index + 1, mergedAt: `2026-10-${repo === 'owner/repo' ? 11 : 12}T12:00:00Z`})),
    detail: async (entry: {number: number}) => { read.push(entry.number); if (entry.number === 2) throw new Error('STOP: GitHub remaining 2000'); return pr; }, comparison: async () => ({files: []})};
  await assert.rejects(runSweep({since: '2026-10-01', repos: ['owner/repo', 'owner/second'], operator, dryRun: true}, source, {prior: async () => new Set(), record: async () => ({status: 'recorded'})}, event => { events.push(event); }), /^Error: Error: STOP: GitHub remaining 2000; pull requests not reached/);
  assert.deepEqual(read, [1, 2]);
  assert.deepEqual(events.at(-1), {event: 'unreached', prs: {'owner/repo': 11, 'owner/second': 1}});
});
void test('unread check results are counted and warned about, and a commenting bot still records', async () => {
  const commented: PullRequestEvidence = {...pr, checkRuns: [], checksRefused: true, commits: [{commit: {oid: 'head', committedDate: '2026-10-12T09:00:00Z'}}],
    comments: [{author: {login: 'coderabbitai[bot]'}, createdAt: '2026-10-12T10:00:00Z', body: 'walkthrough'}]};
  const source = {inventory: async () => [{repo: 'owner/repo', number: 7}], detail: async () => commented, comparison: async () => ({files: []})};
  const store = {prior: async () => new Set<string>(), record: async () => ({status: 'recorded'})};
  const warnings: string[] = [];
  const printed: string[] = [];
  const exitCode = await runBotRoundSweepCommand(['--since', '2026-10-01', '--repo', 'owner/repo', '--operator', operator, '--dry-run'],
    {environment: {}, print: line => {printed.push(line);}, warn: line => {warnings.push(line);}, source, store});
  assert.equal(exitCode, 0);
  assert.deepEqual(warnings, ['Check results unread (PRs: 1); some bot rounds may be missing.']);
  const complete = JSON.parse(printed.at(-1) ?? '{}') as {checksUnread: number; candidates: number};
  assert.equal(complete.checksUnread, 1);
  assert.equal(complete.candidates, 1);
});
