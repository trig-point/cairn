/* eslint-disable @typescript-eslint/require-await -- stubs return promises to match the async dependencies they replace */
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {installationPlan, installSweepJob, loadAgent} from '../src/bot-round-sweep/install.ts';
void test('installer schedules 6 AM ET and refuses a non-Eastern Mac', () => {
  const plan = installationPlan('/srv/sweep-home', '/opt/homebrew/bin/node', '/srv/sweep-home/.local/bin/cairn', '/opt/homebrew/bin/gh', 'America/New_York', 'sweep-operator');
  assert.match(plan.plist, /<key>Hour<\/key>\s*<integer>6<\/integer>/);
  assert.match(plan.plist, /<array><string>\/opt\/homebrew\/bin\/node<\/string>/);
  assert.match(plan.plist, /<string>\/srv\/sweep-home\/\.local\/bin\/cairn<\/string><string>bot-round-sweep<\/string><string>--rolling-days<\/string>/);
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
// The installer reads home as a macOS path, which a Windows temp folder is not.
const posixHome = {skip: process.platform === 'win32'};
const installOn = async (platform: NodeJS.Platform, reviewHistory: {dataHostNodeId?: string} | undefined, launcher = true) => {
  const home = mkdtempSync(join(tmpdir(), 'sweep-install-'));
  if (launcher) {
    mkdirSync(join(home, '.local/bin'), {recursive: true});
    writeFileSync(join(home, '.local/bin/cairn'), '#!/bin/sh\n');
  }
  const loads: string[] = [];
  const run = async () => installSweepJob(['--operator', 'sweep-operator'], () => {}, {
    config: async () => ({daemon: {nodeId: 'member-node'}, reviewHistory}),
    home, load: async target => {loads.push(target);},
    platform, timezone: 'America/New_York', uid: 501,
    run: async () => ({stdout: '/opt/homebrew/bin/gh\n', stderr: ''}),
  });
  return {home, loads, run, remove: () => rmSync(home, {recursive: true, force: true})};
};
void test('a Mac that is not the review history data host installs the sweep', posixHome, async () => {
  const {home, loads, run, remove} = await installOn('darwin', {dataHostNodeId: 'data-host-node'});
  try {
    await run();
    const installed = join(home, 'Library/LaunchAgents/dev.cairn.bot-round-sweep.plist');
    assert.match(readFileSync(installed, 'utf8'), /dev.cairn.bot-round-sweep/);
    assert.deepEqual(loads, [installed]);
  } finally { remove(); }
});
const refuses = async (platform: NodeJS.Platform, reviewHistory: {dataHostNodeId?: string} | undefined, refusal: RegExp, launcher = true) => {
  const {home, loads, run, remove} = await installOn(platform, reviewHistory, launcher);
  const before = readdirSync(home, {recursive: true});
  try {
    await assert.rejects(run(), refusal);
    assert.deepEqual(readdirSync(home, {recursive: true}), before);
    assert.deepEqual(loads, []);
  } finally { remove(); }
};
void test('a machine with no reviewHistory setting is refused and writes nothing', async () => {
  await refuses('darwin', undefined, /reviewHistory\.dataHostNodeId/);
});
void test('a machine that is not a Mac is refused and writes nothing', async () => {
  await refuses('win32', {dataHostNodeId: 'data-host-node'}, /requires macOS/);
});
void test('a Mac without the Cairn launcher is refused and writes nothing', posixHome, async () => {
  await refuses('darwin', {dataHostNodeId: 'data-host-node'}, /Install Cairn first/, false);
});
void test('the installed job runs the Cairn launcher and names no release folder', posixHome, async () => {
  const {home, run, remove} = await installOn('darwin', {dataHostNodeId: 'data-host-node'});
  const entry = process.argv[1]!;
  // The installed launcher points argv[1] into the current release before the CLI starts.
  process.argv[1] = '/srv/tools/releases/cairn-old/packages/cli/dist/bin.js';
  try {
    await run();
    const plist = readFileSync(join(home, 'Library/LaunchAgents/dev.cairn.bot-round-sweep.plist'), 'utf8');
    assert.ok(plist.includes(`<string>${join(home, '.local/bin/cairn')}</string><string>bot-round-sweep</string>`));
    assert.doesNotMatch(plist, /releases/);
  } finally { process.argv[1] = entry; remove(); }
});
