#!/usr/bin/env node
import {spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {copyFileSync, constants, existsSync, mkdtempSync, readFileSync, statSync} from 'node:fs';
import { tmpdir } from 'node:os';
import {isAbsolute, join, resolve} from 'node:path';
const help = 'Usage: corpus-init-windows-bundle.mts --head SHA --worktree ABS --output ABS';

function run(program: string, args: string[]): string {
  const result = spawnSync(program, args, {encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, windowsHide: true});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${program} failed (${result.status}): ${result.stderr.trim()}`);
  return result.stdout.trim();
}

function main(): void {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') { console.log(help); return; }
  if (args.length !== 6 || args[0] !== '--head' || args[2] !== '--worktree' || args[4] !== '--output') throw new Error(help);
  const [head, worktree, output] = [args[1]!.toLowerCase(), resolve(args[3]!), resolve(args[5]!)];
  if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error('head must be a full commit SHA');
  if (!isAbsolute(args[3]!) || !isAbsolute(args[5]!)) throw new Error('--worktree and --output must be absolute');
  if (!existsSync(worktree)) throw new Error('worktree does not exist');
  if (existsSync(output)) throw new Error('output already exists');
  if (run('git', ['-C', worktree, 'rev-parse', 'HEAD']) !== head) throw new Error('worktree HEAD does not match --head');
  const remoteHead = run('gh', ['api', 'repos/trig-point/cairn/git/ref/heads/agent/CAI-2338-corpus-init-win32', '--jq', '.object.sha']);
  if (remoteHead !== head) throw new Error(`GitHub ref does not match --head (${remoteHead})`);
  const ownedRoot = mkdtempSync(join(tmpdir(), 'cairn-corpus-init-bundle-'));
  const bare = join(ownedRoot, 'source.git');
  run('git', ['clone', '--bare', worktree, bare]);
  run('git', ['--git-dir', bare, 'update-ref', 'refs/heads/corpus-init-source', head]);
  const stagedBundle = join(ownedRoot, 'source.bundle');
  run('git', ['--git-dir', bare, 'bundle', 'create', stagedBundle, 'refs/heads/corpus-init-source']);
  run('git', ['--git-dir', bare, 'bundle', 'verify', stagedBundle]);
  copyFileSync(stagedBundle, output, constants.COPYFILE_EXCL);
  const bytes = readFileSync(output);
  console.log(`BUNDLE READY head=${head} bytes=${statSync(output).size} sha256=${createHash('sha256').update(bytes).digest('hex')}`);
  console.log(`BUNDLE SOURCE retained=${ownedRoot}`);
}

let exitCode = 0;
try { main(); } catch (error) { exitCode = 1; console.error(`BUNDLE ERROR ${error instanceof Error ? error.message : String(error)}`); }
process.exitCode = exitCode;
