import {canonicalReviewSeatId} from './seat-id.ts';
interface Actor { login: string }
export interface ReviewComment {
  databaseId: number;
  author: Actor | null;
  body: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  createdAt: string;
  originalCommit: { oid: string } | null;
  commit: { oid: string } | null;
  replyTo: { databaseId: number } | null;
  reactions: { nodes: Array<{ content: string; user: Actor | null }> };
}
export interface PullRequestEvidence {
  repo: string;
  number: number;
  headRefOid: string;
  mergedAt: string;
  reviews: Array<{ author: Actor | null; submittedAt: string; commit: { oid: string } | null; body: string }>;
  comments: Array<{ author: Actor | null; createdAt: string; body: string }>;
  reviewThreads: Array<{ comments: ReviewComment[] }>;
  files: Array<{ path: string }>;
  commits: Array<{ commit: { oid: string; committedDate: string } }>;
  checkRuns: Array<{ app: { slug: string } | null; conclusion: string | null; head_sha?: string; started_at: string | null; completed_at: string | null }>;
  /** GitHub refused the check results, so a bot that left only a check result is not seen. */
  checksRefused?: boolean;
}
type Assessment = 'false_positive' | 'hallucination' | 'accepted' | 'unadjudicated';
interface Finding {
  id: string;
  foundBy: string;
  corroboratedBy: string[];
  severity: 'high' | 'medium' | 'low';
  locations: string[];
  assessment: Assessment;
  summary: string;
}
export interface Round {
  correlationId: string;
  repo: string;
  targetRef: string;
  changedFiles: string[];
  census: Array<{ seatId: string; startedAt: string; durationMs: number; durationSource: 'reported'; timedOut: false; outcome: { status: 'reviewed'; text: string; usage: null }; inspected: string[] }>;
  findings: Finding[];
}
export interface Comparison { files?: Array<{ filename: string; previous_filename?: string; patch?: string }> }
export type Compare = (repo: string, base: string, head: string) => Promise<Comparison>;
const seats = new Map<string, string>(Object.entries({
  macroscopeapp: 'macroscopeapp[bot]', 'cubic-dev-ai': 'cubic:bot', coderabbitai: 'CodeRabbit (bot)',
  'greptile-apps': 'Greptile (bot)', 'devin-ai-integration': 'Devin (bot, iterative)',
  'aikido-pr-checks': 'Aikido (bot)', cursor: 'cursor-bot', 'cursor-bot': 'cursor-bot',
}));
function bot(login: string | undefined): string | undefined { return login ? seats.get(login.replace(/\[bot\]$/, '')) : undefined; }
export function family(seat: string): string { return canonicalReviewSeatId(seat); }
function checkEngages(seat: string, conclusion: string | null): boolean {
  return conclusion === 'success' || seat === 'macroscopeapp[bot]' && conclusion === 'neutral';
}
function severity(body: string): Finding['severity'] {
  const opening = body.slice(0, 1800);
  if (/\bP[01]\b|\bcritical\b|severity[^\n]{0,20}\bhigh\b|🔴/i.test(opening)) return 'high';
  if (/\bP3\b|severity[^\n]{0,20}\blow\b|\bminor\b|\btrivial\b|🟡/i.test(opening)) return 'low';
  return 'medium';
}
function initialAssessment(comment: ReviewComment, replies: ReviewComment[], operator: string, commits: ReadonlySet<string> = new Set()): { assessment: Assessment; evidence: string | null } {
  const humans = replies.filter(reply => reply.author && !reply.author.login.endsWith('[bot]') && !bot(reply.author.login)).map(reply => reply.body);
  if (comment.reactions.nodes.some(reaction => reaction.user?.login === operator && reaction.content === 'THUMBS_DOWN')) return { assessment: 'false_positive', evidence: 'operator thumbs-down' };
  const explicitDecline = humans.find(body => /^\s*(?:not a bug|won['’]?t fix|not a real issue|not applicable)[.!?]*\s*$/i.test(body));
  if (explicitDecline) return { assessment: 'false_positive', evidence: explicitDecline };
  const endorsements = humans.filter(body => !/\b(?:not|no|none|neither|never|[a-z]+n['’]t)\b/i.test(body));
  const declined = humans.find(body => /\b(declin(?:ed|ing)|not a bug|false[ -]positive|won.t fix|won.t be fix|no fix needed)\b/i.test(body));
  if (declined) return { assessment: 'false_positive', evidence: declined };
  const missingCode = humans.find(body => /\bhallucinat|\b(?:function|method|class|code|file|symbol)[^\n]{0,120}(?:does not exist|doesn.t exist|nonexistent)|\bfabricated\b/i.test(body));
  if (missingCode) return { assessment: 'hallucination', evidence: missingCode };
  if (comment.reactions.nodes.some(reaction => reaction.user?.login === operator && reaction.content === 'THUMBS_UP')) return { assessment: 'accepted', evidence: 'operator thumbs-up' };
  const fixed = endorsements.find(body => {
    if (body.includes('?') || /\b(?:not|hasn.t|isn.t|won.t|will be|to be) fixed\b/i.test(body)) return false;
    if (!/^\s*(?:@\S+\s+)?(?:fixed|addressed|resolved|updated and resolved)(?:[.!]?$|\s)/i.test(body)) return false;
    const referencesCommit = /\b(?:commit|[a-f0-9]{7,40})\b/i.test(body);
    if (!referencesCommit) return !/\b(?:will|should|would|could|need|must)\b/i.test(body);
    const reference = /\b(?:fixed|addressed|resolved) in (?:commit\s+)?([a-f0-9]{7,40})\b/i.exec(body)?.[1]?.toLowerCase();
    return reference !== undefined && [...commits].filter(commit => commit.toLowerCase().startsWith(reference)).length === 1;
  });
  return fixed ? { assessment: 'accepted', evidence: fixed } : { assessment: 'unadjudicated', evidence: null };
}
function changedLine(patch: string, line: number): boolean {
  const rows = patch.split('\n');
  let oldLine: number | undefined;
  for (const row of rows) {
    const header = /^@@ -(\d+)(?:,(\d+))? \+\d+(?:,\d+)? @@/.exec(row);
    if (header) { oldLine = Number(header[1]); continue; }
    if (oldLine === undefined) continue;
    if (row.startsWith('-')) { if (oldLine === line) return true; oldLine++; }
    else if (row.startsWith(' ')) oldLine++;
  }
  return false;
}
function validDate(value: string): number {
  const timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp)) throw new Error(`Invalid GitHub timestamp: ${value}`);
  return timestamp;
}
async function laterChange(pr: PullRequestEvidence, comment: ReviewComment, compare: Compare): Promise<boolean> {
  const postedAt = validDate(comment.createdAt);
  const preceding = pr.commits.filter(entry => validDate(entry.commit.committedDate) <= postedAt)
    .sort((left, right) => validDate(left.commit.committedDate) - validDate(right.commit.committedDate)).at(-1);
  const base = preceding?.commit.oid;
  if (!base || base !== comment.originalCommit?.oid || base === pr.headRefOid || comment.originalLine === null) return false;
  const comparison = await compare(pr.repo, base, pr.headRefOid);
  if (!Array.isArray(comparison.files)) throw new Error('GitHub comparison omitted files');
  const file = comparison.files.find(entry => entry.filename === comment.path || entry.previous_filename === comment.path);
  return file?.patch !== undefined && changedLine(file.patch, comment.originalLine);
}
function isReviewNotice(body: string, login?: string): boolean {
  const text = body.trimStart();
  if (login === 'linear-code[bot]') return text.startsWith('<!-- linear-linkback -->');
  if (login && family(bot(login) ?? login) === 'coderabbit') return /^(?:<!-- This is an auto-generated comment: summarize by coderabbit\.ai -->\s*)?<!-- This is an auto-generated comment: skip review by coderabbit\.ai -->/.test(text) || text.startsWith('Rate limit exceeded. Please wait before requesting another review.') || /^<!-- This is an auto-generated reply by CodeRabbit -->\s*<!-- CodeRabbit review command invocation: v2:[a-f0-9]+ -->\s*<details>\s*<summary>⚠️ Action not completed<\/summary>\s*Review skipped\./.test(text);
  if (login && family(bot(login) ?? login) === 'cubic') return /^Review skipped(?:\s|[.:]|$)/.test(text);
  return false;
}

type Timing = {start: string; end: string};
function engagementFor(pr: PullRequestEvidence): Map<string, Timing[]> {
  const engagement = new Map<string, Array<{ start: string; end: string }>>();
  const add = (seat: string | undefined, start: string, end = start): void => {
    if (!seat) return;
    if (validDate(end) < validDate(start)) throw new Error('Invalid GitHub timing order');
    const timestamps = engagement.get(seat) ?? [];
    timestamps.push({ start, end }); engagement.set(seat, timestamps);
  };
  for (const review of pr.reviews) {
    if (review.commit?.oid === pr.headRefOid && !isReviewNotice(review.body, review.author?.login)) add(bot(review.author?.login), review.submittedAt);
  }
  for (const comment of pr.reviewThreads.flatMap(thread => thread.comments)) {
    if (comment.commit?.oid === pr.headRefOid && !isReviewNotice(comment.body, comment.author?.login)) add(bot(comment.author?.login), comment.createdAt);
  }
  const headCommit = pr.commits.find(entry => entry.commit.oid === pr.headRefOid);
  for (const comment of pr.comments) {
    if (!isReviewNotice(comment.body, comment.author?.login) && headCommit && validDate(comment.createdAt) >= validDate(headCommit.commit.committedDate)) add(bot(comment.author?.login), comment.createdAt);
  }
  for (const check of pr.checkRuns) {
    const seat = bot(check.app?.slug);
    if (seat && checkEngages(seat, check.conclusion) && check.head_sha === pr.headRefOid) {
      if (!check.started_at || !check.completed_at) throw new Error('Engaged check omitted timing');
      add(seat, check.started_at, check.completed_at);
    }
  }
  return engagement;
}
async function findingsFor(pr: PullRequestEvidence, seat: string, compare: Compare, operator: string): Promise<Finding[]> {
    const findings: Finding[] = [];
    for (const thread of pr.reviewThreads) {
      for (const comment of thread.comments.filter(entry => bot(entry.author?.login) === seat && !entry.replyTo)) {
        if (/^\s*(?:no (?:issues|findings|bugs)|review summary|walkthrough)\b/i.test(comment.body)) continue;
        const replies = thread.comments.filter(reply => reply.replyTo?.databaseId === comment.databaseId);
        let assessment = initialAssessment(comment, replies, operator, new Set(pr.commits.map(entry => entry.commit.oid))).assessment;
        if (assessment === 'unadjudicated' && await laterChange(pr, comment, compare)) assessment = 'accepted';
        const summary = comment.body.replace(/<details>[\s\S]*?<\/details>/g, '').replace(/<!--[\s\S]*?-->/g, '').replace(/\u2014/g, ',').replace(/\s+/g, ' ').trim().slice(0, 2000);
        if (!summary) throw new Error(`Empty finding body: ${pr.repo}#${pr.number}:${comment.databaseId}`);
        const line = comment.line ?? comment.originalLine;
        findings.push({ id: `${seat}:${comment.databaseId}`, foundBy: seat, corroboratedBy: [], severity: severity(comment.body), locations: [line === null ? comment.path : `${comment.path}:${line}`], assessment, summary });
      }
    }
    return findings;
}
/** `operator` is the GitHub login whose thumbs-up or thumbs-down on a finding decides its assessment. */
export async function prepare(pr: PullRequestEvidence, operator: string, existingSeats: ReadonlySet<string> = new Set(), compare: Compare = () => Promise.reject(new Error('Comparison client required'))): Promise<Round[]> {
  if (!operator) throw new Error('Operator GitHub login required');
  const engagement = engagementFor(pr);
  const rounds: Round[] = [];
  const existing = new Set([...existingSeats].map(family));
  for (const [seat, timestamps] of [...engagement.entries()].sort(([left], [right]) => left.localeCompare(right))) {
    if (existing.has(family(seat))) continue;
    const findings = await findingsFor(pr, seat, compare, operator);
    const targetRef = pr.headRefOid;
    const changedFiles = [...new Set(pr.files.map(file => file.path))].sort();
    const started = Math.min(...timestamps.map(entry => validDate(entry.start)));
    const ended = Math.max(...timestamps.map(entry => validDate(entry.end)));
    rounds.push({ correlationId: `backfill:${pr.repo}#${pr.number}:${seat}`, repo: pr.repo, targetRef, changedFiles, census: [{ seatId: seat, startedAt: new Date(started).toISOString(), durationMs: Math.max(0, ended - started), durationSource: 'reported', timedOut: false, outcome: { status: 'reviewed', text: `GitHub: ${findings.length} inline findings on PR #${pr.number}.`, usage: null }, inspected: changedFiles }], findings });
  }
  return rounds;
}
