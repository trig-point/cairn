import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {laneGitHubCli, readGitHubTokenKind} from '@cairn/connector';
import {loadConfig} from '@cairn/contract/config';
import type {GhRunner} from './github.ts';

const execute = promisify(execFile);
type Connector = Readonly<{stateRoot: string; credentialPath: string}>;
export interface GhAccess {
  connector: () => Promise<Connector | undefined>;
  tokenKind: typeof readGitHubTokenKind;
  run: (executable: string, args: string[], options: Parameters<GhRunner>[1] & {env: NodeJS.ProcessEnv}) => Promise<{stdout: string}>;
}
async function installedConnector(environment: NodeJS.ProcessEnv): Promise<Connector | undefined> {
  const {connector} = await loadConfig({environment});
  return connector && {stateRoot: connector.paths.stateRoot, credentialPath: connector.uplink.credentialPath};
}
/**
 * Cairn's gh where Cairn holds a token for the owner, this machine's own gh where it holds none.
 * A read that cannot tell throws: it must never become a read with the machine's login.
 */
export function sweepGh(environment: NodeJS.ProcessEnv, access: GhAccess = {
  connector: () => installedConnector(environment), tokenKind: readGitHubTokenKind,
  run: (executable, args, options) => execute(executable, args, {...options, windowsHide: true}),
}): GhRunner {
  const choices = new Map<string, Promise<Connector | undefined>>();
  async function holder(owner: string): Promise<Connector | undefined> {
    const connector = await access.connector();
    if (!connector) return undefined;
    let kind: Awaited<ReturnType<typeof readGitHubTokenKind>>;
    try {kind = await access.tokenKind(connector.stateRoot, connector.credentialPath, owner);}
    catch (error) {throw new Error(`Cannot ask the Cairn connector for the GitHub token of ${owner}: ${String(error)}`, {cause: error});}
    if (kind === 'unavailable') throw new Error(`Cairn cannot read its GitHub token for ${owner} now`);
    return kind === 'available' ? connector : undefined;
  }
  return async (args, options, repo) => {
    if (!repo) throw new Error('GitHub request names no repository');
    const owner = String(repo.split('/')[0]).toLowerCase();
    const choice = choices.get(owner) ?? holder(owner);
    choices.set(owner, choice);
    const cairn = await choice;
    if (!cairn) return access.run('gh', args, {...options, env: environment});
    return access.run(laneGitHubCli(cairn.stateRoot), args, {...options, env: {...environment, CAIRN_GITHUB_REPO: repo}});
  };
}
