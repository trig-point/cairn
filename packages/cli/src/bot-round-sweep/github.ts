import {appendFileSync, writeFileSync, existsSync, mkdirSync, readFileSync} from 'node:fs';
import {homedir} from 'node:os';
import {join} from 'node:path';
import {GITHUB_API_ORIGIN} from '@cairn/contract/config';
import type {PullRequestEvidence, Comparison, ReviewComment} from './recorder.ts';

type Json = Record<string, unknown>;
type Request = (endpoint: string, query?: string) => Promise<string>;
export interface Entry {repo: string; number: number; mergedAt?: string}
interface Pull {number: number; merged_at: string | null; updated_at: string; head: {sha: string}}
interface RestComment {
  id: number; user: {login: string} | null; body: string; path: string; line: number | null;
  original_line: number | null; created_at: string; original_commit_id: string; commit_id: string;
  in_reply_to_id?: number; reactions?: {total_count: number}; submitted_at: string;
}
interface RestReaction {content: string; user: {login: string} | null}
interface RestCommit {sha: string; commit: {committer: {date: string}}}
// Ten is measured: a batch of twenty exceeds GitHub's resource limits for one query.
export const BATCH_SIZE = 10;
const WHO = 'author{__typename login}';
// Reaction groups, not reactions: a nested reactions list costs ten times the points of the whole batch.
const EVIDENCE = `fragment Evidence on PullRequest{mergedAt headRefOid
files(first:100){pageInfo{hasNextPage} nodes{path}}
comments(first:50){pageInfo{hasNextPage} nodes{${WHO} createdAt body}}
reviews(first:50){pageInfo{hasNextPage} nodes{${WHO} submittedAt body commit{oid}}}
reviewThreads(first:50){pageInfo{hasNextPage} nodes{comments(first:20){pageInfo{hasNextPage} nodes{fullDatabaseId state ${WHO} body path line originalLine createdAt originalCommit{oid} commit{oid} replyTo{fullDatabaseId} reactionGroups{reactors{totalCount}}}}}}
commits(first:100){pageInfo{hasNextPage} nodes{commit{oid committedDate}}}
head:commits(last:1){nodes{commit{oid checkSuites(first:30){pageInfo{hasNextPage} nodes{app{slug} checkRuns(first:50,filterBy:{checkType:LATEST}){pageInfo{hasNextPage} nodes{conclusion startedAt completedAt}}}}}}}}`;
interface List<Node> {pageInfo: {hasNextPage: boolean}; nodes: Node[]}
type Author = {__typename: string; login: string} | null;
interface Oid {oid: string}
interface ThreadNode {
  fullDatabaseId: string; state: string; author: Author; body: string; path: string; line: number | null; originalLine: number | null; createdAt: string;
  originalCommit: Oid | null; commit: Oid | null; replyTo: {fullDatabaseId: string} | null; reactionGroups: {reactors: {totalCount: number}}[];
}
interface SuiteNode {app: {slug: string} | null; checkRuns: List<{conclusion: string | null; startedAt: string | null; completedAt: string | null}>}
interface PullNode {
  mergedAt: string | null; headRefOid: string; files: List<{path: string}>;
  comments: List<{author: Author; createdAt: string; body: string}>;
  reviews: List<{author: Author; submittedAt: string; body: string; commit: Oid | null}>;
  reviewThreads: List<{comments: List<ThreadNode>}>;
  commits: List<{commit: Oid & {committedDate: string}}>;
  head: {nodes: {commit: Oid & {checkSuites: List<SuiteNode | null> | null}}[]};
}
interface GraphqlError {type?: string; message: string; path?: (string | number)[]}
interface GraphqlAnswer {data?: Record<string, {pullRequest: PullNode | null} | null>; errors?: GraphqlError[]}
interface Lists {
  reviews: RestComment[]; inline: RestComment[]; issues: RestComment[]; files: {filename: string}[];
  commits: RestCommit[]; checks: PullRequestEvidence['checkRuns']; checksRefused?: boolean;
}
// GraphQL drops the suffix REST puts on a bot login, and answers null where REST names the ghost user.
function restUser(author: Author): {login: string} {
  if (!author) return {login: 'ghost'};
  return {login: author.__typename === 'Bot' ? `${author.login}[bot]` : author.login};
}
function restInline(node: ThreadNode): RestComment {
  return {id: Number(node.fullDatabaseId), user: restUser(node.author), body: node.body, path: node.path, line: node.line, original_line: node.originalLine,
    created_at: node.createdAt, original_commit_id: node.originalCommit?.oid as string, commit_id: node.commit?.oid as string, submitted_at: '',
    ...(node.replyTo ? {in_reply_to_id: Number(node.replyTo.fullDatabaseId)} : {})};
}
/** Undefined sends the pull request to detail(): a further page, a last commit that is not the head, or a reaction, whose author only REST reads here. */
function restLists(pr: PullNode, refused: ReadonlySet<number>): Lists | undefined {
  const head = pr.head.nodes[0]?.commit;
  const suites = head?.checkSuites;
  if (head?.oid !== pr.headRefOid || !suites) return undefined;
  const lists: List<unknown>[] = [pr.files, pr.comments, pr.reviews, pr.reviewThreads, pr.commits, suites,
    ...pr.reviewThreads.nodes.map(thread => thread.comments)];
  const readable = suites.nodes.filter((suite, index) => suite !== null || !refused.has(index)) as SuiteNode[];
  // A null suite that GitHub did not refuse fails here, as malformed evidence.
  lists.push(...readable.map(suite => suite.checkRuns));
  if (lists.some(list => list.pageInfo.hasNextPage)) return undefined;
  const reacted = pr.reviewThreads.nodes.some(thread => thread.comments.nodes.some(node => node.reactionGroups.some(group => group.reactors.totalCount > 0)));
  if (reacted) return undefined;
  return {
    reviews: pr.reviews.nodes.map(review => ({user: restUser(review.author), body: review.body, submitted_at: review.submittedAt, commit_id: review.commit?.oid}) as RestComment),
    // REST lists inline comments by id, across threads; the recorded finding order follows it.
    // REST does not list the token owner's unsent drafts.
    inline: pr.reviewThreads.nodes.flatMap(thread => thread.comments.nodes.filter(node => node.state !== 'PENDING').map(restInline)).sort((left, right) => left.id - right.id),
    issues: pr.comments.nodes.map(comment => ({user: restUser(comment.author), body: comment.body, created_at: comment.createdAt}) as RestComment),
    files: pr.files.nodes.map(file => ({filename: file.path})),
    commits: pr.commits.nodes.map(({commit}) => ({sha: commit.oid, commit: {committer: {date: commit.committedDate}}})),
    ...(refused.size ? {checksRefused: true} : {}),
    checks: readable.flatMap(suite => suite.checkRuns.nodes.map(run => ({app: suite.app, conclusion: run.conclusion?.toLowerCase() ?? null, head_sha: head.oid, started_at: run.startedAt, completed_at: run.completedAt}))),
  };
}
// What GitHub answers a token without the checks permission. Nothing else is read as a refusal.
const CHECKS_REFUSAL = 'Resource not accessible by personal access token';
/** The check suite this error refuses, or undefined for any other error. */
function refusedSuite(error: GraphqlError): number | undefined {
  const [, ...place] = error.path ?? [];
  const suite = place.pop();
  const expected = place.join('.') === 'pullRequest.head.nodes.0.commit.checkSuites.nodes';
  return error.type === 'FORBIDDEN' && error.message === CHECKS_REFUSAL && expected && typeof suite === 'number' ? suite : undefined;
}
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
function enforceRateLimit(headers: string, status: number, body: string): void {
  const refused = status === 403 || status === 429;
  if (refused && /^retry-after:/im.test(headers)) throw new Error('STOP: GitHub retry-after rate limit');
  // A secondary limit can come with quota left and no retry-after.
  if (refused && /rate limit/i.test(body)) throw new Error('STOP: GitHub rate limit in a ' + status + ' answer');
  const remaining = headers.match(/^x-ratelimit-remaining:\s*(\d+)/im);
  if (!remaining) throw new Error('Missing GitHub rate-limit remaining header');
  const resource = headers.match(/^x-ratelimit-resource:\s*(\S+)/im)?.[1];
  const reserve = resource === 'search' ? 2 : 2000;
  if (Number(remaining[1]) <= reserve) throw new Error('STOP: GitHub remaining ' + remaining[1]);
}
type GhOptions = {maxBuffer: number; timeout: number; killSignal: 'SIGKILL'};
export type GhRunner = (args: string[], options: GhOptions, repo?: string) => Promise<{stdout: string}>;
class GithubStatusError extends Error {
  readonly status: number;
  readonly body: string;
  constructor(status: number, body: string) {super(`Unexpected GitHub status ${status}`); this.status = status; this.body = body;}
}
export class GithubClient {
  private readonly source: {request: Request} | {runGh: GhRunner};
  private readonly ledger: string;
  private stopped = false;
  private readonly comparisons = new Map<string, Promise<Comparison>>();
  // No default reader: it would be this machine's full login.
  constructor(options: {stateDir?: string} & ({request: Request} | {request?: never; runGh: GhRunner})) {
    this.source = options.request ? {request: options.request} : {runGh: options.runGh};
    const state = options.stateDir ?? join(homedir(), '.local/state/cairn/bot-round-sweep');
    this.ledger = join(state, 'github-requests.jsonl');
  }
  private nextPage: string | undefined;
  parseResponse(stdout: string): unknown {
    const boundary = stdout.search(/\r?\n\r?\n/);
    if (boundary < 0) throw new Error('Missing GitHub response headers');
    const headers = stdout.slice(0, boundary);
    const status = Number(headers.match(/^HTTP\/\S+ (\d+)\b/)?.[1]);
    enforceRateLimit(headers, status, stdout.slice(boundary));
    if (status !== 200) throw new GithubStatusError(status, stdout.slice(boundary).trim());
    const link = headers.match(/^link:\s*(.+)$/im)?.[1];
    const next = link?.split(',').map(part => part.trim()).find(part => /;\s*rel="next"/.test(part))?.match(/^<([^>]+)>/)?.[1];
    this.nextPage = next ? new URL(next).pathname.slice(1) + new URL(next).search : undefined;
    if (next && new URL(next).origin !== GITHUB_API_ORIGIN) throw new Error('Unexpected GitHub pagination host');
    return JSON.parse(stdout.slice(boundary).trim());
  }
  async request(endpoint: string, query?: string, repo?: string): Promise<unknown> {
    if (this.stopped) throw new Error('STOP: GitHub requests stopped after an earlier failure');
    try {
      this.reserveRequest(endpoint);
      const args = ['api', '--include', endpoint, ...(query ? ['-f', `query=${query}`] : [])];
      const stdout = 'request' in this.source ? await this.source.request(endpoint, query) : (await this.source.runGh(args, {maxBuffer: 64 * 1024 * 1024, timeout: 60000, killSignal: 'SIGKILL'}, repo)).stdout;
      return this.parseResponse(stdout);
    } catch (error) {
      const failure = this.responseFailure(error, query !== undefined);
      if (failure && typeof failure === 'object' && 'answer' in failure) return failure.answer;
      if (failure instanceof Error && failure.message.startsWith('STOP:')) this.stopped = true;
      throw failure;
    }
  }
  private responseFailure(error: unknown, graphql: boolean): unknown {
    if (!error || typeof error !== 'object' || !('stdout' in error) || typeof error.stdout !== 'string') return error;
    // gh exits non-zero on a GraphQL answer with errors, which may still hold other pull requests.
    try {
      const answer = this.parseResponse(error.stdout);
      if (graphql && answer && typeof answer === 'object' && 'errors' in answer) return {answer};
    }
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
  async pages<Value>(endpoint: string, field?: string, repo?: string): Promise<Value[]> {
    const rows: Value[] = [];
    let next: string | undefined = endpoint + (endpoint.includes('?') ? '&' : '?') + 'per_page=100&page=1';
    let total: number | undefined;
    const visited = new Set<string>();
    while (next) {
      if (visited.has(next)) throw new Error('Repeated GitHub pagination link');
      visited.add(next);
      const data = await this.request(next, undefined, repo);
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

  async inventory(repo: string, since: string, until?: string): Promise<Entry[]> {
    const query = `repo:${repo} is:pr is:merged merged:${until === undefined ? `>=${since}` : `${since}..${until}`}`;
    const rows: {number: number; pull_request?: {merged_at?: string | null}}[] = [];
    let total: number | undefined;
    for (let page = 1; ; page++) {
      const data = object(await this.request(`search/issues?q=${encodeURIComponent(query)}&sort=updated&order=desc&per_page=100&page=${page}`, undefined, repo));
      if (data.incomplete_results || !Array.isArray(data.items) || typeof data.total_count !== 'number' || !Number.isInteger(data.total_count)) throw new Error('Incomplete GitHub merged PR search');
      total ??= data.total_count;
      if (total > 1000 || total !== data.total_count) throw new Error('GitHub search range is too large or changed while paging; narrow --since');
      rows.push(...data.items as typeof rows);
      if (rows.length >= total) break;
      if (!data.items.length) throw new Error('Empty page in merged PR search');
    }
    if (!rows.length) {await this.verifyEmpty(repo, since, until); return [];}
    if (rows.length !== total || new Set(rows.map(row => row.number)).size !== total) throw new Error('Incomplete or duplicate merged PR search results');
    return rows.map(row => {
      const mergedAt = row.pull_request?.merged_at;
      if (!mergedAt || !Number.isFinite(Date.parse(mergedAt))) throw new Error(`Merged PR search omitted the merge time of ${repo}#${row.number}`);
      return {repo, number: row.number, mergedAt};
    });
  }
  private async verifyEmpty(repo: string, since: string, until?: string): Promise<void> {
      let next: string | undefined = `repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=1`;
      const seen = new Set<string>();
      while (next) {
        if (seen.has(next)) throw new Error('Repeated GitHub closed-PR pagination link');
        seen.add(next);
        const closed = await this.request(next, undefined, repo) as Pull[];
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
    const pr = await this.request(`${root}/pulls/${entry.number}`, undefined, entry.repo) as Pull;
    if (!pr.merged_at || !pr.head?.sha) throw new Error('Search returned an unmerged or malformed PR');
    const reviews = await this.pages<RestComment>(`${root}/pulls/${entry.number}/reviews`, undefined, entry.repo);
    const inline = await this.pages<RestComment>(`${root}/pulls/${entry.number}/comments`, undefined, entry.repo);
    const issues = await this.pages<RestComment>(`${root}/issues/${entry.number}/comments`, undefined, entry.repo);
    const files = await this.pages<{filename: string}>(`${root}/pulls/${entry.number}/files`, undefined, entry.repo);
    const commits = await this.pages<RestCommit>(`${root}/pulls/${entry.number}/commits`, undefined, entry.repo);
    const checks = await this.checkRuns(entry.repo, pr.head.sha);
    return this.evidence(entry, {headRefOid: pr.head.sha, mergedAt: pr.merged_at}, {reviews, inline, issues, files, commits, ...checks});
  }
  private async checkRuns(repo: string, sha: string): Promise<Pick<Lists, 'checks' | 'checksRefused'>> {
    try {return {checks: await this.pages(`repos/${repo}/commits/${sha}/check-runs`, 'check_runs', repo)};}
    catch (error) {
      if (error instanceof GithubStatusError && error.status === 403 && error.body.includes(JSON.stringify(CHECKS_REFUSAL))) return {checks: [], checksRefused: true};
      throw error;
    }
  }
  /** One GraphQL request for up to BATCH_SIZE pull requests. Null means read that one with detail(). */
  async batch(entries: Entry[]): Promise<(PullRequestEvidence | Error | null)[]> {
    // One query per owner: a token reads one owner's repositories.
    const owners = Map.groupBy(entries.keys(), index => String(entries[index]?.repo.split('/')[0]).toLowerCase());
    const results: (PullRequestEvidence | Error | null)[] = [];
    for (const indexes of owners.values()) {
      // One owner's failure is not another's. A STOP ends the run.
      const read = await this.ownerBatch(indexes.map(index => entries[index] as Entry)).catch((error: unknown) => {
        const failure = error instanceof Error ? error : new Error(String(error), {cause: error});
        if (failure.message.startsWith('STOP:')) throw failure;
        return indexes.map(() => failure);
      });
      for (const [position, index] of indexes.entries()) results[index] = read[position] ?? null;
    }
    return results;
  }
  private async ownerBatch(entries: Entry[]): Promise<(PullRequestEvidence | Error | null)[]> {
    const aliases = entries.map((entry, index) => {
      const [owner, name] = entry.repo.split('/');
      return `p${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){pullRequest(number:${entry.number}){...Evidence}}`;
    });
    const {data, errors = []} = object(await this.request('graphql', `${EVIDENCE} query{${aliases.join(' ')}}`, entries[0]?.repo)) as GraphqlAnswer;
    const unplaced = errors.filter(error => !/^p\d+$/.test(String(error.path?.[0])));
    // A secondary limit can arrive without the type.
    const limited = errors.find(error => error.type === 'RATE_LIMITED') ?? unplaced.find(error => /rate limit/i.test(error.message));
    if (limited) {this.stopped = true; throw new Error(`STOP: GitHub rate limit: ${limited.message}`);}
    if (!data || unplaced.length) throw new Error(`GitHub GraphQL failed: ${errors.map(error => error.message).join('; ') || 'no data'}`);
    const results: (PullRequestEvidence | Error | null)[] = [];
    for (const [index, entry] of entries.entries()) {
      const own = errors.filter(error => error.path?.[0] === `p${index}`);
      const pr = data[`p${index}`]?.pullRequest;
      const refused = new Set(own.map(refusedSuite).filter(suite => suite !== undefined));
      const other = own.filter(error => refusedSuite(error) === undefined);
      if (other.length || !pr?.mergedAt || !pr.headRefOid) {
        results.push(new Error(`GitHub GraphQL failed: ${other.map(error => error.message).join('; ') || 'missing, unmerged or malformed PR'}`));
        continue;
      }
      try {
        const lists = restLists(pr, refused);
        results.push(lists ? await this.evidence(entry, {headRefOid: pr.headRefOid, mergedAt: pr.mergedAt}, lists) : null);
      } catch (error) {
        results.push(new Error(`Batch evidence failed: ${String(error)}`, {cause: error}));
      }
    }
    return results;
  }
  private async evidence(entry: Entry, pull: {headRefOid: string; mergedAt: string}, {reviews, inline, issues, files, commits, checks, checksRefused}: Lists): Promise<PullRequestEvidence> {
    const root = `repos/${entry.repo}`;
    const threads = new Map<number, ReviewComment[]>();
    for (const comment of inline) {
      const reactions = comment.reactions && comment.reactions.total_count > 0 ? await this.pages<RestReaction>(`${root}/pulls/comments/${comment.id}/reactions`, undefined, entry.repo) : [];
      const mapped = {databaseId: comment.id, author: comment.user, body: comment.body, path: comment.path, line: comment.line, originalLine: comment.original_line, createdAt: comment.created_at, originalCommit: {oid: comment.original_commit_id}, commit: {oid: comment.commit_id}, replyTo: comment.in_reply_to_id ? {databaseId: comment.in_reply_to_id} : null, reactions: {nodes: reactions.map(reaction => ({content: reaction.content === '+1' ? 'THUMBS_UP' : reaction.content === '-1' ? 'THUMBS_DOWN' : reaction.content, user: reaction.user}))}};
      const threadId = comment.in_reply_to_id ?? comment.id;
      const thread = threads.get(threadId) ?? [];
      thread.push(mapped);
      threads.set(threadId, thread);
    }
    return {repo: entry.repo, number: entry.number, ...pull,
      reviews: reviews.map(review => ({author: review.user, body: review.body, submittedAt: review.submitted_at, commit: {oid: review.commit_id}})),
      comments: issues.map(comment => ({author: comment.user, body: comment.body, createdAt: comment.created_at})),
      reviewThreads: [...threads.values()].map(comments => ({comments})), files: files.map(file => ({path: file.filename})),
      commits: commits.map(commit => ({commit: {oid: commit.sha, committedDate: commit.commit.committer.date}})), checkRuns: checks, ...(checksRefused ? {checksRefused} : {})};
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
      const result = object(await this.request(`repos/${pr.repo}/compare/${base}...${pr.headRefOid}`, undefined, pr.repo));
      if (!result.merge_base_commit || object(result.merge_base_commit).sha !== base) return {files: []};
      return result;
    }
    catch (error) {
      if (error instanceof GithubStatusError && error.status === 404) return {files: []};
      throw error;
    }
  }
}
