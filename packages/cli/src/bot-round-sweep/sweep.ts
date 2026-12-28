import {AGENT_CONFIG_REPOSITORY, CAIRN_SOURCE_REPOSITORY} from '@cairn/contract/config-values';
import {BATCH_SIZE, type Entry} from './github.ts';
import {prepare, type PullRequestEvidence, type Comparison, type Round} from './recorder.ts';
export interface Options {since: string; until?: string; repos: string[]; operator: string; dryRun: boolean}
const DEFAULT_REPOS: readonly string[] = [CAIRN_SOURCE_REPOSITORY, AGENT_CONFIG_REPOSITORY];
function parseSince(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)?$/.test(value)) throw new Error('Invalid --since: use YYYY-MM-DD or a UTC ISO timestamp');
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value.slice(0, 10)) throw new Error('Invalid --since date');
  return parsed.toISOString();
}
function rollingSince(value: string, now: Date): string {
  if (!/^[1-9]\d*$/.test(value) || Number(value) > 365) throw new Error('Invalid --rolling-days');
  return new Date(now.getTime() - Number(value) * 86400000).toISOString();
}
/** A GitHub login: letters, digits and single hyphens, at most 39 characters. */
export function parseLogin(value: string): string {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(value)) throw new Error('Invalid --operator: use a GitHub login');
  return value;
}
function parseRepo(value: string): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(value)) throw new Error('Invalid --repo: use owner/name');
  return value;
}
function requireBounds(since: string | undefined, until: string | undefined, now: Date): string {
  if (!since) throw new Error('Usage: cairn bot-round-sweep (--since <date> | --rolling-days <n>) --operator <login> [--until <date>] [--repo owner/name] [--dry-run]');
  if (since > now.toISOString()) throw new Error('--since is in the future');
  if (until !== undefined && until <= since) throw new Error('--until must be after --since');
  return since;
}
function setBound(bounds: {since?: string; until?: string}, arg: string, value: string, now: Date): boolean {
  if (arg === '--since' || arg === '--rolling-days') {
    if (bounds.since) throw new Error('Specify --since or --rolling-days once');
    bounds.since = arg === '--since' ? parseSince(value) : rollingSince(value, now);
    return true;
  }
  if (arg !== '--until') return false;
  if (bounds.until) throw new Error('Specify --until once');
  bounds.until = parseSince(value);
  return true;
}
export function parseArgs(args: string[], now = new Date()): Options {
  const bounds: {since?: string; until?: string} = {};
  const repos: string[] = [];
  let operator: string | undefined;
  let dryRun = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--dry-run') {dryRun = true; continue;}
    const value = args[++index];
    if (!value || value.startsWith('--')) throw new Error('Missing value for ' + arg);
    if (setBound(bounds, String(arg), value, now)) continue;
    if (arg === '--operator') {
      if (operator) throw new Error('Specify --operator once');
      operator = parseLogin(value);
      continue;
    }
    if (arg !== '--repo') throw new Error('Unknown argument ' + arg);
    repos.push(parseRepo(value));
  }
  const since = requireBounds(bounds.since, bounds.until, now);
  if (!operator) throw new Error('Missing --operator <login>: the GitHub login whose reactions decide assessments');
  return {since, ...(bounds.until === undefined ? {} : {until: bounds.until}), repos: repos.length ? [...new Set(repos)] : [...DEFAULT_REPOS], operator, dryRun};
}

interface Source {
  inventory(repo: string, since: string, until?: string): Promise<Entry[]>;
  batch?(entries: Entry[]): Promise<(PullRequestEvidence | Error | null)[]>;
  detail(entry: Entry): Promise<PullRequestEvidence>;
  comparison(pr: PullRequestEvidence, base: string): Promise<Comparison>;
}
interface Store {
  prior(pr: PullRequestEvidence): Promise<Set<string>>;
  record(round: Round): Promise<{status: string}>;
}
export interface SweepResult {prs: number; candidates: number; written: number; rounds: Round[]; unreachable: {repo: string; error: string}[]; checksUnread: number}
async function readInventory(repo: string, options: Options, source: Source, result: SweepResult, log: (value: unknown) => void): Promise<Entry[] | undefined> {
  try {return await source.inventory(repo, options.since, options.until);}
  catch (error) {
    result.unreachable.push({repo, error: String(error)});
    log({event: 'unreachable', repo, step: 'inventory', error: String(error)});
    return undefined;
  }
}
// The GitHub client refuses every request after a STOP, so the run ends at the first one.
function stopsRun(error: unknown): boolean { return error instanceof Error && error.message.startsWith('STOP:'); }
async function readBatch(entries: Entry[], source: Source): Promise<(PullRequestEvidence | Error | null)[]> {
  try {return await source.batch?.(entries) ?? entries.map(() => null);}
  catch (error) {
    const failure = error instanceof Error ? error : new Error(String(error), {cause: error});
    return entries.map(() => failure);
  }
}
async function sweepPull(entry: Entry, read: PullRequestEvidence | Error | null, options: Options, source: Source, store: Store, result: SweepResult, log: (value: unknown) => void): Promise<string | undefined> {
  const repo = entry.repo;
  let step = 'detail';
  try {
    if (read instanceof Error) throw read;
    const pr = read ?? await source.detail(entry);
    if (pr.checksRefused) result.checksUnread++;
    step = 'prior';
    const existing = await store.prior(pr);
    step = 'assessment';
    const rounds = await prepare(pr, options.operator, existing, (_repo, base) => source.comparison(pr, base));
    result.prs++;
    result.candidates += rounds.length;
    result.rounds.push(...rounds);
    log({event: 'prepared', repo, pr: entry.number, ...(pr.checksRefused ? {checkResults: 'unread'} : {}), existingSeats: [...existing].sort(), rounds});
    if (options.dryRun) return undefined;
    for (const round of rounds) {
      step = 'record/readback';
      const receipt = await store.record(round);
      if (receipt.status === 'recorded') result.written++;
      else if (receipt.status !== 'already_recorded') throw new Error('Unknown recording status');
      log({event: 'recorded', correlationId: round.correlationId, receipt});
    }
    return undefined;
  } catch (error) {
    if (stopsRun(error)) throw error;
    log({event: 'failed', repo, pr: entry.number, step, error: String(error)});
    return `${repo}#${entry.number} ${step}: ${String(error)}`;
  }
}
/** Oldest merge first: those leave the window soonest. */
async function sweepQueue(queue: Entry[], options: Options, source: Source, store: Store, result: SweepResult, log: (value: unknown) => void, unreached: Record<string, number>): Promise<string[]> {
  queue.sort((left, right) => Date.parse(left.mergedAt ?? '') - Date.parse(right.mergedAt ?? '') || 0);
  const failures: string[] = [];
  try {
    for (let start = 0; start < queue.length; start += BATCH_SIZE) {
      const entries = queue.slice(start, start + BATCH_SIZE);
      const reads = await readBatch(entries, source);
      for (const [index, entry] of entries.entries()) {
        const failure = await sweepPull(entry, reads[index] ?? null, options, source, store, result, log);
        if (failure) failures.push(failure);
        unreached[entry.repo] = (unreached[entry.repo] ?? 0) - 1;
      }
    }
  } catch (error) {
    if (!stopsRun(error)) throw error;
    failures.push(`${String(error)}; pull requests not reached: ${JSON.stringify(unreached)}`);
  }
  log({event: 'unreached', prs: unreached});
  return failures;
}
/** A repo whose inventory cannot be read is named in `unreachable` and the other repos still record; a PR failure still fails the run. */
export async function runSweep(options: Options, source: Source, store: Store, log: (value: unknown) => void = () => {}, unreached: Record<string, number> = {}): Promise<SweepResult> {
  const result: SweepResult = {prs: 0, candidates: 0, written: 0, rounds: [], unreachable: [], checksUnread: 0};
  const queue: Entry[] = [];
  for (const repo of options.repos) {
    const inventory = await readInventory(repo, options, source, result, log);
    if (!inventory) continue;
    log({event: 'inventory', repo, prs: inventory.length});
    unreached[repo] = inventory.length;
    queue.push(...inventory);
  }
  if (result.unreachable.length === options.repos.length) throw new Error(`No repo could be read: ${result.unreachable.map(entry => `${entry.repo} (${entry.error})`).join('; ')}`);
  const failures = await sweepQueue(queue, options, source, store, result, log, unreached);
  // Said before a failure throws, so a red run reports it too.
  if (result.checksUnread) log({event: 'checks-unread', prs: result.checksUnread});
  if (failures.length) throw new Error(failures.join('\n'));
  log({event: 'complete', prs: result.prs, candidates: result.candidates, written: result.written, checksUnread: result.checksUnread, unreachable: result.unreachable.map(entry => entry.repo), dryRun: options.dryRun});
  return result;
}
export const RUN_LIMIT_MINUTES = 60;
export function runDeadline(expire: () => void): () => void {
  const timer = setTimeout(expire, RUN_LIMIT_MINUTES * 60 * 1000);
  return () => clearTimeout(timer);
}
