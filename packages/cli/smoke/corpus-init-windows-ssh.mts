#!/usr/bin/env node
import {spawn} from 'node:child_process';
import {existsSync, createWriteStream, openSync} from 'node:fs';
import {finished} from 'node:stream/promises';
import {resolve, win32} from 'node:path';
const usage = 'Usage: corpus-init-windows-ssh.mts --head SHA --bundle ABS --route SSH_ALIAS --remote-node ABS --remote-scratch ABS --output ABS [--cross-device-parent ABS]';
const options = ['--head', '--bundle', '--route', '--remote-node', '--remote-scratch', '--output'];

function requireAbsolutePaths(get: (name: string) => string): void {
  for (const name of ['--bundle', '--output']) if (!get(name).startsWith('/')) throw new Error(`${name} must be absolute`);
  for (const name of ['--remote-node', '--remote-scratch']) if (!win32.isAbsolute(get(name))) throw new Error(`${name} must be an absolute Windows path`);
  const parent = get('--cross-device-parent');
  if (parent !== undefined && !win32.isAbsolute(parent)) throw new Error('--cross-device-parent must be an absolute Windows path');
}

async function main(): Promise<number> {
  const supplied = process.argv.slice(2);
  if (supplied.length === 1 && supplied[0] === '--help') { console.log(usage); return 0; }
  if (supplied.length % 2 !== 0) throw new Error(usage);
  const values = new Map<string, string>();
  for (let index = 0; index < supplied.length; index += 2) {
    if ((!options.includes(supplied[index]!) && supplied[index] !== '--cross-device-parent') || values.has(supplied[index]!) || !supplied[index + 1]) throw new Error(usage);
    values.set(supplied[index]!, supplied[index + 1]!);
  }
  if (options.some(option => !values.get(option))) throw new Error(usage);
  const get = (name: string): string => values.get(name)!;
  const head = get('--head'), route = get('--route');
  if (!/^[0-9a-f]{40}$/i.test(head)) throw new Error('--head must be a full commit SHA');
  if (!['win-host-mdns', 'win-host-cf'].includes(route)) throw new Error('--route is not supported');
  requireAbsolutePaths(get);
  const bundle = resolve(get('--bundle')), output = resolve(get('--output'));
  if (!existsSync(bundle)) throw new Error('bundle must exist');
  if (existsSync(output)) throw new Error('output already exists');
  const scratch = get('--remote-scratch').replace(/[\\/]+$/, '');
  const remoteBundle = win32.join(scratch, `corpus-init-${head}.bundle`);
  const bootstrap = `import {execFileSync} from 'node:child_process';\nimport {mkdtempSync} from 'node:fs';\nimport {join,win32} from 'node:path';\nconst root=mkdtempSync(win32.join(${JSON.stringify(scratch)},'cairn-corpus-init-'));\nconst worktree=win32.join(root,'worktree');\nfunction run(program,args){execFileSync(program,args,{stdio:'inherit',windowsHide:true});}\nconsole.log('REMOTE INPUT head=${head} root='+root);\nrun('git',['clone',${JSON.stringify(remoteBundle)},worktree]);\nrun('git',['-C',worktree,'checkout','--detach',${JSON.stringify(head)}]);\nconst actual=execFileSync('git',['-C',worktree,'rev-parse','HEAD'],{encoding:'utf8',windowsHide:true}).trim();\nif(actual!==${JSON.stringify(head)})throw new Error('detached checkout identity mismatch');\nconsole.log('REMOTE CHECKOUT head='+actual+' path='+worktree);\nconst driver=win32.join(worktree,'packages','cli','smoke','corpus-init-windows-native.mts');\nrun(${JSON.stringify(get('--remote-node'))},[driver,...${JSON.stringify(values.has('--cross-device-parent') ? ['--cross-device-parent', get('--cross-device-parent')] : [])}]);\nconsole.log('REMOTE TREE retained='+root);\n`;
  const log = createWriteStream(output, {fd: openSync(output, 'wx', 0o600)});
  let combined = '';
  const record = (chunk: Buffer): void => { const value = chunk.toString(); combined += value; log.write(value); process.stdout.write(value); };
  const scpArgs = ['-q', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', bundle, `${route}:${remoteBundle}`];
  let exitCode = 1;
  try {
    const upload = spawn('/usr/bin/scp', scpArgs, {stdio: ['ignore', 'pipe', 'pipe']});
    upload.stdout.on('data', record); upload.stderr.on('data', record);
    exitCode = await new Promise<number>(resolveExit => { upload.once('error', error => { record(Buffer.from(`SCP ERROR ${error.message}\n`)); resolveExit(1); }); upload.once('close', code => resolveExit(code ?? 1)); });
    if (exitCode === 0) {
      const ssh = spawn('/usr/bin/ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=20', route, `"${get('--remote-node')}" --input-type=module`], {stdio: ['pipe', 'pipe', 'pipe']});
      ssh.stdout.on('data', record); ssh.stderr.on('data', record); ssh.stdin.end(bootstrap);
      exitCode = await new Promise<number>(resolveExit => { ssh.once('error', error => { record(Buffer.from(`SSH ERROR ${error.message}\n`)); resolveExit(1); }); ssh.once('close', code => resolveExit(code ?? 1)); });
    }
  } finally {
    record(Buffer.from(`SSH EXIT ${exitCode}\n`));
    if (!combined.includes('VERDICT:')) record(Buffer.from(`VERDICT: transport failed before remote verdict (exit ${exitCode})\n`));
    log.end(); await finished(log);
  }
  if (!/^VERDICT: PASS(?: |$)/m.test(combined)) return 1;
  return exitCode;
}

let exitCode = 0;
try { exitCode = await main(); } catch (error) { exitCode = 1; console.error(`SSH HELPER ERROR ${error instanceof Error ? error.message : String(error)}`); }
process.exitCode = exitCode;
