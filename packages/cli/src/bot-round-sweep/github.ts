import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {appendFileSync, writeFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {GITHUB_API_ORIGIN} from '@cairn/contract/config';
import type {PullRequestEvidence, Comparison, ReviewComment} from './recorder.ts';

const execute = promisify(execFile);
type Json = Record<string, unknown>;
type Request = (endpoint: string) => Promise<string>;
interface Pull {number: number; merged_at: string | null; updated_at: string; head: {sha: string}}
interface RestComment {
  id: number; user: {login: string} | null; body: string; path: string; line: number | null;
  original_line: number | null; created_at: string; original_commit_id: string; commit_id: string;
  in_reply_to_id?: number; reactions?: {total_count: number}; submitted_at: string;
}
interface RestReaction {content: string; user: {login: string} | null}
interface RestCommit {sha: string; commit: {committer: {date: string}}}
function object(value: unknown): Json {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Malformed GitHub object');
  return value as Json;
}
function validateCount(count: unknown, total: number | undefined): number | undefined {
  if (count === undefined) return total;
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || (total !== undefined && total !== count)) throw new Error('Invalid or changed GitHub total_count');
  return count;
}
function checkRestCap(endpoint: string, length: number): void {
  if (/\/pulls\/\d+\/files(?:\?|$)/.test(endpoint) && length >= 3000) throw new Error('Incomplete GitHub files at REST cap 3000');
  if (/\/pulls\/\d+\/commits(?:\?|$)/.test(endpoint) && length >= 250) throw new Error('Incomplete GitHub commits at REST cap 250');
}
function enforceRateLimit(headers: string, status: number): void {
  if ((status === 403 || status === 429) && /^retry-after:/im.test(headers)) throw new Error('STOP: GitHub retry-after rate limit');
  const remaining = headers.match(/^x-ratelimit-remaining:\s*(\d+)/im);
  if (!remaining) throw new Error('Missing GitHub rate-limit remaining header');
  const resource = headers.match(/^x-ratelimit-resource:\s*(\S+)/im)?.[1];
  const reserve = resource === 'search' ? 2 : 2000;
  if (Number(remaining[1]) <= reserve) throw new Error('STOP: GitHub remaining ' + remaining[1]);
}
type GhOptions = {maxBuffer: number; timeout: number; killSignal: 'SIGKILL'};
type GhRunner = (args: string[], options: GhOptions) => Promise<{stdout: string}>;
class GithubStatusError extends Error {
  readonly status: number;
  constructor(status: number) {super(`Unexpected GitHub status ${status}`); this.status = status;}
}
export class GithubClient {
  private readonly transport: Request | undefined;
  private readonly ledger: string;
  private readonly runGh: GhRunner;
  private stopped = false;
  private readonly comparisons = new Map<string, Promise<Comparison>>();
  constructor(options: {request?: Request; stateDir?: string; runGh?: GhRunner} = {}) {
    this.transport = options.request;
    this.runGh = options.runGh ?? ((args, settings) => execute('gh', args, {...settings, windowsHide: true}));
    const state = options.stateDir ?? join(homedir(), '.local/state/cairn/bot-round-sweep');
    this.ledger = join(state, 'github-requests.jsonl');
  }
  private nextPage: string | undefined;
  parseResponse(stdout: string): unknown {
    const boundary = stdout.search(/\r?\n\r?\n/);
    if (boundary < 0) throw new Error('Missing GitHub response headers');
    const headers = stdout.slice(0, boundary);
    const status = Number(headers.match(/^HTTP\/\S+ (\d+)\b/)?.[1]);
    enforceRateLimit(headers, status);
    if (status !== 200) throw new GithubStatusError(status);
    const link = headers.match(/^link:\s*(.+)$/im)?.[1];
    const next = link?.split(',').map(part => part.trim()).find(part => /;\s*rel="next"/.test(part))?.match(/^<([^>]+)>/)?.[1];
    this.nextPage = next ? new URL(next).pathname.slice(1) + new URL(next).search : undefined;
    if (next && new URL(next).origin !== GITHUB_API_ORIGIN) throw new Error('Unexpected GitHub pagination host');
    return JSON.parse(stdout.slice(boundary).trim());
  }
  async request(endpoint: string): Promise<unknown> {
    if (this.stopped) throw new Error('GitHub requests stopped after an earlier failure');
    try {
      this.reserveRequest(endpoint);
      const stdout = this.transport ? await this.transport(endpoint) : (await this.runGh(['api', '--include', endpoint], {maxBuffer: 64 * 1024 * 1024, timeout: 60000, killSignal: 'SIGKILL'})).stdout;
      return this.parseResponse(stdout);
    } catch (error) {
      const failure = this.responseFailure(error);
      if (failure instanceof Error && failure.message.startsWith('STOP:')) this.stopped = true;
      throw failure;
    }
  }
  private responseFailure(error: unknown): unknown {
    if (!error || typeof error !== 'object' || !('stdout' in error) || typeof error.stdout !== 'string') return error;
    try {this.parseResponse(error.stdout);}
    catch (parsed) {
      if (parsed instanceof GithubStatusError) return parsed;
      if (parsed instanceof Error && parsed.message.startsWith('STOP:')) return parsed;
    }
    return error;
  }

  private reserveRequest(endpoint: string): void {
    const state = join(this.ledger, '..');
    mkdirSync(state, {recursive: true});
    const now = Date.now();
    const history: {at: number}[] = existsSync(this.ledger) ? readFileSync(this.ledger, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line) as {at: number}) : [];
    if (history.some(row => !Number.isFinite(row.at))) throw new Error('Malformed GitHub request ledger');
    const recent = history.filter(row => now - row.at < 3600000);
    if (recent.length >= 1500) throw new Error('STOP: 1500 GitHub requests in the rolling hour');
    writeFileSync(this.ledger, recent.map(row => JSON.stringify(row)).join('\n') + (recent.length ? '\n' : ''));
    appendFileSync(this.ledger, JSON.stringify({at: now, endpoint}) + '\n');
  }
  async pages<Value>(endpoint: string, field?: string): Promise<Value[]> {
    const rows: Value[] = [];
    let next: string | undefined = endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100&page=1';
    let total: number | undefined;
    const visited = new Set<string>();
    while (next) {
      if (visited.has(next)) throw new Error('Repeated GitHub pagination link');
      visited.add(next);
      const data = await this.request(next);
      const entries = field ? object(data)[field] : data;
      if (!Array.isArray(entries)) throw new Error('Unexpected GitHub paginated response ' + endpoint);
      const count = field ? object(data).total_count : undefined;
      total = validateCount(count, total);
      rows.push(...entries as Value[]);
      checkRestCap(endpoint, rows.length);
      next = this.nextPage;
      if (next && !entries.length) throw new Error('Empty GitHub page with a next link');
    }
    if (total !== undefined && rows.length !== total) throw new Error('Incomplete GitHub paginated total_count');
    return rows;
  }

  async inventory(repo: string, since: string, until?: string): Promise<{repo: string; number: number}[]> {
    const query = `repo:${repo} is:pr is:merged merged:${until === undefined ? `>=${since}` : `${since}..${until}`}`;
    const rows: {number: number}[] = [];
    let total: number | undefined;
    for (let page = 1; ; page++) {
      const data = object(await this.request(`search/issues?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=100&page=${page}`));
      if (data.incomplete_results || !Array.isArray(data.items) || typeof data.total_count !== 'number' || !Number.isInteger(data.total_count)) throw new Error('Incomplete GitHub merged PR search');
      total ??= data.total_count;
      if (total > 1000 || total !== data.total_count) throw new Error('GitHub search range is too large or changed while paging; narrow --since');
      rows.push(...data.items as {number: number}[]);
      if (rows.length >= total) break;
      if (!data.items.length) throw new Error('Empty page in merged PR search');
    }
    if (!rows.length) {await this.verifyEmpty(repo, since, until); return [];}
    if (rows.length !== total || new Set(rows.map(row => row.number)).size !== total) throw new Error('Incomplete or duplicate merged PR search results');
    return rows.map(row => ({repo, number: row.number}));
  }
  private async verifyEmpty(repo: string, since: string, until?: string): Promise<void> {
      let next: string | undefined = `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`;
      const seen = new Set<string>();
      while (next) {
        if (seen.has(next)) throw new Error('Repeated GitHub closed-PR pagination link');
        seen.add(next);
        const closed = await this.request(next) as Pull[];
        if (!Array.isArray(closed)) throw new Error('Malformed GitHub closed-PR inventory');
        if (closed.some(pr => pr.merged_at && Date.parse(pr.merged_at) >= Date.parse(since) && (until === undefined || Date.parse(pr.merged_at) <= Date.parse(until)))) throw new Error(`Empty GitHub result despite merged PRs for ${repo}`);
        if (closed.some(pr => typeof pr.updated_at !== 'string' || !Number.isFinite(Date.parse(pr.updated_at)))) throw new Error('Missing GitHub closed-PR updated_at');
        if (closed.some(pr => Date.parse(pr.updated_at) < Date.parse(since))) break;
        next = this.nextPage;
        if (next && !closed.length) throw new Error('Empty GitHub closed-PR page with next link');
      }
  }
  async detail(entry: {repo: string; number: number}): Promise<PullRequestEvidence> {
    const root = `repos/${entry.repo}`;
    const pr = await this.request(`${root}/pulls/${entry.number}`) as Pull;
    if (!pr.merged_at || !pr.head?.sha) throw new Error('Search returned an unmerged or malformed PR');
    const reviews = await this.pages<RestComment>(`${root}/pulls/${entry.number}/reviews`);
    const inline = await this.pages<RestComment>(`${root}/pulls/${entry.number}/comments`);
    const issues = await this.pages<RestComment>(`${root}/issues/${entry.number}/comments`);
    const files = await this.pages<{filename: string}>(`${root}/pulls/${entry.number}/files`);
    const commits = await this.pages<RestCommit>(`${root}/pulls/${entry.number}/commits`);
    const checks = await this.pages<PullRequestEvidence['checkRuns'][number]>(`${root}/commits/${pr.head.sha}/check-runs`, 'check_runs');
    const threads = new Map<number, ReviewComment[]>();
    for (const comment of inline) {
      const reactions = comment.reactions && comment.reactions.total_count > 0 ? await this.pages<RestReaction>(`${root}/pulls/comments/${comment.id}/reactions`) : [];
      const mapped = {databaseId: comment.id, author: comment.user, body: comment.body, path: comment.path, line: comment.line, originalLine: comment.original_line, createdAt: comment.created_at, originalCommit: {oid: comment.original_commit_id}, commit: {oid: comment.commit_id}, replyTo: comment.in_reply_to_id ? {databaseId: comment.in_reply_to_id} : null, reactions: {nodes: reactions.map(reaction => ({content: reaction.content === '+1' ? 'THUMBS_UP' : reaction.content === '-1' ? 'THUMBS_DOWN' : reaction.content, user: reaction.user}))}};
      const threadId = comment.in_reply_to_id ?? comment.id;
      const thread = threads.get(threadId) ?? [];
      thread.push(mapped);
      threads.set(threadId, thread);
    }
    return {repo: entry.repo, number: entry.number, headRefOid: pr.head.sha, mergedAt: pr.merged_at,
      reviews: reviews.map(review => ({author: review.user, body: review.body, submittedAt: review.submitted_at, commit: {oid: review.commit_id}})),
      comments: issues.map(comment => ({author: comment.user, body: comment.body, createdAt: comment.created_at})),
      reviewThreads: [...threads.values()].map(comments => ({comments})), files: files.map(file => ({path: file.filename})),
      commits: commits.map(commit => ({commit: {oid: commit.sha, committedDate: commit.commit.committer.date}})), checkRuns: checks};
  }
  comparison(pr: PullRequestEvidence, base: string): Promise<Comparison> {
    const key = JSON.stringify([pr.repo, base, pr.headRefOid]);
    const cached = this.comparisons.get(key);
    if (cached) return cached;
    const pending = this.fetchComparison(pr, base);
    this.comparisons.set(key, pending);
    return pending;
  }
  private async fetchComparison(pr: PullRequestEvidence, base: string): Promise<Comparison> {
    try {
      const result = object(await this.request(`repos/${pr.repo}/compare/${base}...${pr.headRefOid}`));
      if (!result.merge_base_commit || object(result.merge_base_commit).sha !== base) return {files: []};
      return result;
    }
    catch (error) {
      if (error instanceof GithubStatusError && error.status === 404) return {files: []};
      throw error;
    }
  }
}
