import test from 'node:test';
import assert from 'node:assert/strict';
import fc from 'fast-check';
import {prepare, type PullRequestEvidence} from '../src/bot-round-sweep/recorder.ts';

void test('any stored subset leaves exactly the missing engaged bot seats', async () => {
  const bots: [string, string][] = [['macroscopeapp', 'macroscopeapp[bot]'], ['cubic-dev-ai', 'cubic:bot'], ['coderabbitai', 'CodeRabbit (bot)'], ['greptile-apps', 'Greptile (bot)'], ['devin-ai-integration', 'Devin (bot, iterative)'], ['aikido-pr-checks', 'Aikido (bot)'], ['cursor', 'cursor-bot']];
  await fc.assert(fc.asyncProperty(fc.subarray(bots), fc.subarray(bots), async (engaged, stored) => {
    const prior = new Set(stored.map(([, seat]) => seat));
    const pr: PullRequestEvidence = {repo: 'owner/repo', number: 42, headRefOid: 'head', mergedAt: '2026-10-12T12:00:00Z', reviews: [], comments: [], reviewThreads: [], commits: [], files: [], checkRuns: engaged.map(([slug]) => ({app: {slug}, head_sha: 'head', conclusion: 'success', started_at: '2026-10-12T12:00:00Z', completed_at: '2026-10-12T12:01:00Z'}))};
    const rounds = await prepare(pr, 'sweep-operator', prior);
    const expected = engaged.map(([, seat]) => seat).filter(seat => !prior.has(seat)).sort();
    assert.deepEqual(rounds.map(round => round.census[0]?.seatId).sort(), expected);
    assert.deepEqual(await prepare(pr, 'sweep-operator', new Set([...prior, ...expected])), []);
  }), {numRuns: 100});
});
