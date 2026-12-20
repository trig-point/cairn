/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { prepare, type PullRequestEvidence, type ReviewComment } from '../src/bot-round-sweep/recorder.ts';
const timestamp = '2026-10-12T12:00:00.000Z';
const operator = 'sweep-operator';
const comment = (overrides: Partial<ReviewComment> = {}): ReviewComment => ({ databaseId: 11, author: { login: 'macroscopeapp[bot]' }, body: 'P1: Handle the missing file.', path: 'src/app.ts', line: 10, originalLine: 10, createdAt: timestamp, originalCommit: { oid: 'head' }, commit: { oid: 'head' }, replyTo: null, reactions: { nodes: [] }, ...overrides });
const evidence = (overrides: Partial<PullRequestEvidence> = {}): PullRequestEvidence => ({ repo: 'owner/repo', number: 42, headRefOid: 'head', mergedAt: timestamp, reviews: [], comments: [], reviewThreads: [], files: [{ path: 'src/app.ts' }], commits: [], checkRuns: [], ...overrides });
const check = (slug: string, conclusion: string, head = 'head') => ({ app: { slug }, conclusion, head_sha: head, started_at: timestamp, completed_at: '2026-10-12T12:01:00.000Z' });
void test('Macroscope clean pass produces reviewed round with zero findings and v10 timing', async () => {
  const rounds = await prepare(evidence({ checkRuns: [check('macroscopeapp', 'success')] }), operator);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0]?.correlationId, 'backfill:owner/repo#42:macroscopeapp[bot]');
  assert.deepEqual(rounds[0]?.findings, []);
  assert.deepEqual(rounds[0]?.census[0], { seatId: 'macroscopeapp[bot]', startedAt: timestamp, durationMs: 60000, durationSource: 'reported', timedOut: false, outcome: { status: 'reviewed', text: 'GitHub: 0 inline findings on PR #42.', usage: null }, inspected: ['src/app.ts'] });
});
void test('captured GitHub clean pass preserves the final head and reported check duration', async () => {
  const pr = JSON.parse(readFileSync(new URL('./fixtures/bot-round-sweep/macroscope-clean-838.json', import.meta.url), 'utf8')) as PullRequestEvidence;
  const rounds = await prepare(pr, operator);
  assert.equal(rounds.length, 1);
  assert.equal(rounds[0]?.targetRef, 'cb5a91074396dfcab967911649c12a8be367c0c1');
  assert.equal(rounds[0]?.census[0]?.durationMs, 32000);
  assert.deepEqual(rounds[0]?.findings, []);
});
void test('checks on prior head and unsuccessful checks do not engage', async () => {
  assert.deepEqual(await prepare(evidence({ checkRuns: [check('macroscopeapp', 'success', 'old'), check('cubic-dev-ai', 'neutral'), check('macroscopeapp', 'skipped'), check('cursor', 'cancelled')] }), operator), []);
  assert.equal((await prepare(evidence({ checkRuns: [check('macroscopeapp', 'neutral')] }), operator)).length, 1);
});
void test('thumbs-down takes precedence over accepted evidence', async () => {
  const finding = comment({ reactions: { nodes: [{ user: { login: operator }, content: 'THUMBS_DOWN' }, { user: { login: operator }, content: 'THUMBS_UP' }] } });
  const rounds = await prepare(evidence({ reviewThreads: [{ comments: [finding] }] }), operator);
  assert.equal(rounds[0]?.findings[0]?.assessment, 'false_positive');
});
void test('a declined or missing-code reply with negation words decides the finding without a thumbs-down', async () => {
  for (const [body, assessment] of [['Declined, not a bug.', 'false_positive'], ["Won't fix, no fix needed here.", 'false_positive'], ["That function doesn't exist in this file.", 'hallucination']] as const) {
    const finding = comment({ reactions: { nodes: [{ user: { login: operator }, content: 'THUMBS_UP' }] } });
    const reply = comment({ databaseId: 12, author: { login: operator }, body, replyTo: { databaseId: 11 } });
    const rounds = await prepare(evidence({ reviewThreads: [{ comments: [finding, reply] }] }), operator);
    assert.equal(rounds[0]?.findings[0]?.assessment, assessment, body);
  }
});
void test('later changed commented line is accepted but unrelated line is not', async () => {
  const pr = evidence({ reviewThreads: [{ comments: [comment({ originalCommit: { oid: 'old' } })] }], checkRuns: [check('macroscopeapp', 'success')], commits: [{commit: {oid: 'old', committedDate: '2026-10-12T11:00:00.000Z'}}, { commit: { oid: 'head', committedDate: '2026-10-12T12:02:00.000Z' } }] });
  const touched = async () => ({ files: [{ filename: 'src/app.ts', patch: '@@ -9,3 +9,3 @@\n unchanged\n-broken\n+fixed\n unchanged' }] });
  assert.equal((await prepare(pr, operator, new Set(), touched))[0]?.findings[0]?.assessment, 'accepted');
  const unrelated = async () => ({ files: [{ filename: 'src/app.ts', patch: '@@ -99,1 +99,1 @@\n-old\n+new' }] });
  assert.equal((await prepare(pr, operator, new Set(), unrelated))[0]?.findings[0]?.assessment, 'unadjudicated');
});
void test('malformed timing, empty finding and missing compare files fail explicitly', async () => {
  await assert.rejects(prepare(evidence({ checkRuns: [{ ...check('macroscopeapp', 'success'), started_at: null }] }), operator), /omitted timing/);
  await assert.rejects(prepare(evidence({ commits: [{ commit: { oid: 'head', committedDate: timestamp } }], comments: [{ author: { login: 'cursor' }, createdAt: 'invalid', body: 'Reviewed' }] }), operator), /Invalid GitHub timestamp/);
  await assert.rejects(prepare(evidence({ reviewThreads: [{ comments: [comment({ body: '' })] }] }), operator), /Empty finding body/);
  await assert.rejects(prepare(evidence({ reviewThreads: [{ comments: [comment({ originalCommit: { oid: 'old' } })] }], checkRuns: [check('macroscopeapp', 'success')], commits: [{commit: {oid: 'old', committedDate: '2026-10-12T11:00:00.000Z'}}, { commit: { oid: 'head', committedDate: '2026-10-12T12:02:00.000Z' } }] }), operator, new Set(), async () => ({})), /omitted files/);
});
