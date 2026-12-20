/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readdirSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installationPlan, installSweepJob, loadAgent} from '../src/bot-round-sweep/install.ts';
void test('installer schedules 6 AM ET and refuses a non-Eastern Mac', () => {
  const plan = installationPlan('/srv/sweep-home', '/opt/homebrew/bin/node', '/opt/cairn/bin.js', '/opt/homebrew/bin/gh', 'America/New_York', 'sweep-operator');
  assert.match(plan.plist, /<key>Hour<\/key>\s*<integer>6<\/integer>/);
  assert.match(plan.plist, /<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/opt\/cairn\/bin\.js<\/string>\s*<string>bot-round-sweep<\/string>\s*<string>--rolling-days<\/string>/);
  assert.match(plan.plist, /<string>2<\/string>\s*<string>--operator<\/string><string>sweep-operator<\/string>/);
  assert.match(plan.plist, /dev.cairn.bot-round-sweep/);
  assert.throws(() => installationPlan('/srv/sweep-home', '/node', '/cairn.js', '/gh', 'America/Los_Angeles', 'sweep-operator'), /Eastern/);
});
const {target} = installationPlan('/srv/sweep-home', '/node', '/cairn.js', '/gh', 'America/New_York', 'sweep-operator');
const succeed = async () => ({stdout: '', stderr: ''});
for (const failure of ['unload', 'bootstrap', 'print']) {
  void test(`installer propagates ${failure} failure`, async () => {
    const denied = () => Object.assign(new Error('denied'), {code: 1, stderr: 'denied'});
    await assert.rejects(loadAgent(target, 501, async (_binary, args) => {
      if (args[0] === failure) throw denied();
      return {stdout: '', stderr: ''};
    }, async () => { if (failure === 'unload') throw denied(); }), /denied/);
  });
}
void test('installer unloads before reinstalling and verifies the actual label', async () => {
  const calls: string[][] = [];
  const executor = async (_binary: string, args: string[]) => {calls.push(args); return succeed();};
  const unload = async (label: string) => {calls.push(['unload', label]);};
  await loadAgent(target, 501, executor, unload);
  await loadAgent(target, 501, executor, unload);
  assert.deepEqual(calls, Array.from({length: 2}, () => [
    ['unload', 'dev.cairn.bot-round-sweep'],
    ['bootstrap', 'gui/501', target],
    ['print', 'gui/501/dev.cairn.bot-round-sweep'],
  ]).flat());
});
void test('a machine that is not the review history data host refuses the install and writes nothing', async () => {
  const home = mkdtempSync(join(tmpdir(), 'sweep-install-'));
  const loads: string[] = [];
  try {
    await assert.rejects(installSweepJob(['--operator', 'sweep-operator'], () => {}, {
      config: async () => ({daemon: {nodeId: 'member-node'}, reviewHistory: {dataHostNodeId: 'data-host-node'}}),
      home, load: async target => {loads.push(target);},
    }), /data host/);
    assert.deepEqual(readdirSync(home), []);
    assert.deepEqual(loads, []);
  } finally { rmSync(home, {recursive: true, force: true}); }
});
