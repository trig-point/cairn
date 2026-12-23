import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {existsSync, mkdirSync, writeFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {basename, dirname, join} from 'node:path';
import {loadConfig} from '@cairn/contract/config';
import {createLaunchdServiceManager, serviceLogCommand} from '@cairn/host-service';
import {bindInstallProgress, installProgressClock, installWait} from '../install-progress.ts';
import {toolPaths} from '../setup-tool-platform.ts';
import {parseLogin} from './sweep.ts';
const execute = promisify(execFile);
const plistTemplate = String.raw`<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Label</key><string>dev.cairn.bot-round-sweep</string>
  <key>ProgramArguments</key>
  <array>@ARGUMENTS@</array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>@PATH@</string>
    <key>HOME</key><string>@HOME@</string>
    <key>TZ</key><string>America/New_York</string>
  </dict>
  <key>StartCalendarInterval</key>
  <dict><key>Hour</key><integer>6</integer><key>Minute</key><integer>0</integer></dict>
</dict>
</plist>
`;
function xml(value: string): string {return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');}
export interface InstallationPlan {logs: string; target: string; plist: string}
/** The job runs the installed launcher daily at 6 AM ET; every Cairn install rewrites it, so upgrades carry over. */
export function installationPlan(home: string, node: string, launcher: string, gh: string, timezone: string, operator: string): InstallationPlan {
  if (timezone !== 'America/New_York') throw new Error('Set this Mac to Eastern time before installing the 6 AM ET job');
  const logs = join(home, '.local/state/cairn/bot-round-sweep');
  const target = join(home, 'Library/LaunchAgents/dev.cairn.bot-round-sweep.plist');
  const args = serviceLogCommand(node, join(logs, 'stdout.log'), [launcher, 'bot-round-sweep', '--rolling-days', '2', '--operator', parseLogin(operator)], join(logs, 'stderr.log'));
  const path = [...new Set([dirname(node), dirname(gh), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'])].join(':');
  const plist = plistTemplate.replace(/@(ARGUMENTS|HOME|PATH)@/g, (_match, key: string) =>
    key === 'ARGUMENTS' ? args.map(value => `<string>${xml(value)}</string>`).join('') : xml(key === 'HOME' ? home : path));
  return {logs, target, plist};
}
type Executor = (binary: string, args: string[]) => Promise<{stdout: string; stderr: string}>;
type Unload = (label: string) => Promise<void>;
const launch: Executor = (binary, args) => execute(binary, args, {windowsHide: true});
/** Unloads any running job through the host service, which waits until launchd reports it gone, then loads the new plist. */
export async function loadAgent(target: string, uid: number, executor: Executor = launch,
    unload: Unload = label => createLaunchdServiceManager({userId: uid}).unload(label)): Promise<void> {
  const domain = `gui/${uid}`;
  const label = basename(target, '.plist');
  await unload(label);
  await executor('/bin/launchctl', ['bootstrap', domain, target]);
  await executor('/bin/launchctl', ['print', `${domain}/${label}`]);
}
interface InstallDependencies {
  config: () => Promise<{reviewHistory?: {dataHostNodeId?: string | undefined} | undefined}>;
  home: string;
  load: (target: string, uid: number) => Promise<void>;
  platform: NodeJS.Platform;
  timezone: string;
  uid: number | undefined;
  run: Executor;
}
const installDependencies: InstallDependencies = {config: () => loadConfig(), home: homedir(), load: (target, uid) => loadAgent(target, uid),
  platform: process.platform, timezone: Intl.DateTimeFormat().resolvedOptions().timeZone, uid: process.getuid?.(), run: launch};
/** Installs the launchd job, or prints it with `--preview`, on any Mac that names a review history data host. */
export async function installSweepJob(args: string[], print: (line: string) => void, dependencies: InstallDependencies = installDependencies): Promise<void> {
  const usage = 'Usage: cairn bot-round-sweep install --operator <login> [--preview]';
  const operatorAt = args.indexOf('--operator');
  const operator = operatorAt >= 0 ? args[operatorAt + 1] : undefined;
  if (!operator || args.some((arg, index) => arg !== '--preview' && index !== operatorAt && index !== operatorAt + 1)) throw new Error(usage);
  const config = await dependencies.config();
  if (!config.reviewHistory?.dataHostNodeId) throw new Error('Set reviewHistory.dataHostNodeId in the Cairn config first');
  if (dependencies.platform !== 'darwin') throw new Error('LaunchAgent installation requires macOS');
  const {bin, join: joinPath} = toolPaths({platform: dependencies.platform, environment: {HOME: dependencies.home}});
  const launcher = joinPath(bin, 'cairn');
  if (!existsSync(launcher)) throw new Error(`Install Cairn first: ${launcher} is missing`);
  const {stdout} = await dependencies.run('/usr/bin/which', ['gh']);
  const plan = installationPlan(dependencies.home, process.execPath, launcher, stdout.trim(), dependencies.timezone, operator);
  if (args.includes('--preview')) {print(JSON.stringify(plan, null, 2)); return;}
  mkdirSync(plan.logs, {recursive: true});
  mkdirSync(dirname(plan.target), {recursive: true});
  writeFileSync(plan.target, plan.plist);
  await dependencies.run('/usr/bin/plutil', ['-lint', plan.target]);
  const {uid} = dependencies;
  if (uid === undefined) throw new Error('Cannot resolve launch agent user');
  await installWait({progress: bindInstallProgress(), elapsed: true}, 'Loading the sweep job into launchd', installProgressClock, () => dependencies.load(plan.target, uid));
  print('Installed daily sweep at 6 AM ET');
}
