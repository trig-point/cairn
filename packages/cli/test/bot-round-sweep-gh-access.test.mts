/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {laneGitHubCli} from '@cairn/connector';
import {sweepGh, type GhAccess} from '../src/bot-round-sweep/gh-access.ts';

const settings = {maxBuffer: 1, timeout: 1, killSignal: 'SIGKILL'} as const;
const connector = {stateRoot: '/state', credentialPath: '/state/key.json'};
function access(changes: Partial<GhAccess>) {
  const runs: [string, string | undefined][] = [];
  const asked: string[] = [];
  const run = sweepGh({}, {connector: async () => connector,
    tokenKind: async (_stateRoot, _credential, owner) => {asked.push(owner); return owner === 'bare' ? 'missing' : 'available';},
    run: async (executable, _args, options) => {runs.push([executable, options.env.CAIRN_GITHUB_REPO]); return {stdout: ''};}, ...changes});
  return {run, runs, asked};
}
void test("an owner with a Cairn token is read by Cairn's gh, asked once for each owner", async () => {
  const {run, runs, asked} = access({});
  for (const repo of ['Owner/one', 'owner/two', 'bare/repo']) await run([], settings, repo);
  assert.deepEqual(asked, ['owner', 'bare']);
  assert.deepEqual(runs, [[laneGitHubCli('/state'), 'Owner/one'], [laneGitHubCli('/state'), 'owner/two'], ['gh', undefined]]);
});
void test("an install without a connector reads with this machine's gh", async () => {
  const {run, runs, asked} = access({connector: async () => undefined});
  await run([], settings, 'owner/one');
  assert.deepEqual(asked, []);
  assert.deepEqual(runs, [['gh', undefined]]);
});
void test("a token that cannot be checked or read never becomes a read with this machine's login", async () => {
  const unavailable = access({tokenKind: async () => 'unavailable'});
  await assert.rejects(unavailable.run([], settings, 'owner/one'), /cannot read its GitHub token for owner/);
  const down = access({tokenKind: async () => {throw new Error('connect ENOENT');}});
  await assert.rejects(down.run([], settings, 'owner/one'), /Cannot ask the Cairn connector.*connect ENOENT/);
  const unnamed = access({});
  await assert.rejects(unnamed.run([], settings), /names no repository/);
  const failing: string[] = [];
  const refused = access({run: async executable => {failing.push(executable); throw new Error('HTTP 401');}});
  await assert.rejects(refused.run([], settings, 'owner/one'), /HTTP 401/);
  assert.deepEqual(failing, [laneGitHubCli('/state')]);
  assert.deepEqual([...unavailable.runs, ...down.runs, ...unnamed.runs], []);
});
