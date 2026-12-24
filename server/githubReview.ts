/*
 * GitHub plugin: a pull request's conversation — its review threads, its
 * conversation comments and its top-level review bodies — plus the few writes
 * the drawer offers on them (reply, resolve, unresolve, comment).
 *
 * Everything goes through the `gh` CLI via github.ts's `gh()` (execFile with an
 * argv array, never a shell), on the user's own `gh auth login`. No token is
 * stored. GraphQL queries are constant strings: every value travels as a
 * variable — an argv field (`-f`/`-F`) for ids and numbers, or the JSON body on
 * stdin (`--input -`) for anything carrying user text, which also keeps a long
 * reply clear of the OS argv limit. Nothing is ever interpolated into a query.
 *
 * Every function takes a checkout (the `gh` cwd) and, for one PR, its number,
 * never a task, so the drawer and the workspace's PR list share them. The only
 * task-shaped input is linkPrTasks, which matches listed PRs to cards by
 * branch. The routes in index.ts check that a thread belongs to the PR before
 * writing.
 *
 * Agents never call any of this. Every write is the user's click.
 *
 * I/O and parsing are kept apart: the parse* functions are pure and tested.
 */
import * as github from './github';

// ---------- shapes ----------

export interface PrLabel {
  name: string;
  color: string;          // six hex digits, no '#'; '' when GitHub sent anything else
}

// One reviewer's latest say on the PR.
export interface PrVerdict {
  author: string;
  state: string;          // APPROVED | CHANGES_REQUESTED | DISMISSED
}

// One CI check, reduced to what the panel shows.
export interface PrCheckRun {
  name: string;
  status: ChecksState;
  url: string;
}
export type ChecksState = 'passing' | 'pending' | 'failing';

export interface PrHeader {
  number: number;
  url: string;
  title: string;
  body: string;
  labels: PrLabel[];
  assignees: string[];
  verdicts: PrVerdict[];
  createdAt: string;
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  state: string;          // open | closed | merged
  isDraft: boolean;
  author: string;
  baseRefName: string;
  headRefName: string;
  reviewDecision: string; // APPROVED | CHANGES_REQUESTED | REVIEW_REQUIRED | ''
  isCrossRepository: boolean; // the head branch lives in a fork
}

// One row of the workspace's "Pull requests" list.
export interface OpenPr {
  number: number;
  url: string;
  title: string;
  author: string;
  headRefName: string;
  baseRefName: string;
  state: string;          // open | closed | merged
  isDraft: boolean;
  labels: PrLabel[];
  assignees: string[];
  reviewDecision: string;
  updatedAt: string;
  isCrossRepository: boolean;
  taskId?: string;
  unresolved?: number;
  checks?: ChecksState;   // absent: no CI, or unknown
  reviewers?: string[];   // users whose review is requested; absent: unknown
}

// What the list's second query adds to a row. Any part of it may be unknown.
export type PrExtras = Pick<OpenPr, 'unresolved' | 'checks' | 'reviewers'>;

// The list's two halves, as on GitHub: "closed" includes the merged ones.
export type PrListState = 'open' | 'closed';

export interface ReviewComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
  diffHunk: string;
}

export interface ReviewThread {
  id: string;
  isResolved: boolean;
  isOutdated: boolean;
  path: string;
  line: number | null;
  originalLine: number | null;
  diffSide: string;
  comments: ReviewComment[];
}

export interface IssueComment {
  id: string;
  author: string;
  body: string;
  createdAt: string;
  url: string;
}

export interface ReviewSummary {
  id: string;
  author: string;
  state: string;
  body: string;
  submittedAt: string;
  url: string;
}

export interface Conversation {
  pr: PrHeader;
  threads: ReviewThread[];
  comments: IssueComment[];
  reviews: ReviewSummary[];
}

export type Failure = { reason: string; message?: string };
export type WriteResult = { ok: true } | ({ ok: false } & Failure);

// ---------- queries (constant strings; values are variables) ----------

// Threads come 100 per page; fetchThreadPages follows `pageInfo` (up to
// MAX_PAGES), so a large PR is neither undercounted nor has threads the
// membership check can't see. Comments are 100 per thread: past that, only
// the first 100 of one thread show (GitHub's UI folds long threads too).
const THREADS_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id isResolved isOutdated path line originalLine diffSide
          comments(first: 100) { nodes { id author { login } body createdAt url diffHunk } }
        }
      }
    }
  }
}`;

const COUNT_QUERY = `query($owner: String!, $name: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        pageInfo { hasNextPage endCursor }
        nodes { isResolved isOutdated }
      }
    }
  }
}`;

const REPLY_MUTATION = `mutation($threadId: ID!, $body: String!) {
  addPullRequestReviewThreadReply(input: { pullRequestReviewThreadId: $threadId, body: $body }) {
    comment { id url }
  }
}`;

const RESOLVE_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const UNRESOLVE_MUTATION = `mutation($threadId: ID!) {
  unresolveReviewThread(input: { threadId: $threadId }) { thread { id isResolved } }
}`;

const PR_VIEW_FIELDS = 'number,url,title,state,isDraft,author,baseRefName,headRefName,reviewDecision,isCrossRepository,body,labels,assignees,createdAt,additions,deletions,changedFiles,comments,reviews';

const PR_LIST_FIELDS = 'number,title,state,author,labels,assignees,headRefName,baseRefName,isDraft,reviewDecision,updatedAt,url,isCrossRepository';
const PR_LIST_LIMIT = 100;

// What `gh pr list` can't say cheaply about the same open PRs (newest first), in
// one call: unresolved threads (only each PR's first 100: past that the count is
// unknown), the CI verdict of the head commit, and whose review is requested.
// Kept apart from the list so a token that can't read one of these still lists.
const OPEN_EXTRAS_QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 100, orderBy: { field: CREATED_AT, direction: DESC }) {
      nodes {
        number
        reviewThreads(first: 100) {
          pageInfo { hasNextPage }
          nodes { isResolved isOutdated }
        }
        commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
        reviewRequests(first: 20) { nodes { requestedReviewer { ... on User { login } } } }
      }
    }
  }
}`;

const VIEWER_QUERY = 'query { viewer { login } }';

// ---------- validators ----------

const THREAD_ID_RE = /^[A-Za-z0-9_=-]+$/;
const MAX_BODY = 65536;

function validThreadId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id.length <= 200 && THREAD_ID_RE.test(id);
}

// Returns an error message, or null when the body is acceptable. Control
// characters other than \n, \r and \t are refused (escape sequences have no
// business in a review reply).
function bodyError(body: unknown): string | null {
  if (typeof body !== 'string' || !body.trim()) return 'The comment is empty';
  if (body.length > MAX_BODY) return `The comment is longer than ${MAX_BODY} characters`;
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(body)) return 'The comment contains control characters';
  return null;
}

// A `:number` route parameter → the PR number, or null unless it is a plain
// positive integer.
function parsePrNumber(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^[1-9]\d{0,9}$/.test(raw)) return null;
  const n = Number(raw);
  return n <= 2147483647 ? n : null;
}

// `?state=` of the PR list → the list to read, or null for anything else.
function parseListState(raw: unknown): PrListState | null {
  if (raw === undefined || raw === 'open') return 'open';
  return raw === 'closed' ? 'closed' : null;
}

// A branch name that is safe to hand to git and to quote inside a command an
// agent is told to run. Git itself allows `;`, `$` and backquotes in a ref,
// and a PR's head branch is someone else's text.
const SAFE_BRANCH_RE = /^(?![-/])[\p{L}\p{N}._/+#@-]{1,200}$/u;
const safeBranch = (name: string): boolean => SAFE_BRANCH_RE.test(name) && !name.includes('..');

// ---------- pure parsers ----------

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const login = (a: unknown): string => {
  const l = a && typeof a === 'object' ? (a as Record<string, unknown>).login : '';
  return typeof l === 'string' && l ? l : 'ghost';
};

function parseJson(stdout: string): unknown {
  try { return JSON.parse(stdout); } catch { return null; }
}

const objects = (v: unknown): Record<string, unknown>[] =>
  (Array.isArray(v) ? v : []).filter((x) => x && typeof x === 'object');

// The color ends up in a style attribute, so anything but six hex digits is dropped.
function toLabels(v: unknown): PrLabel[] {
  return objects(v)
    .map((l) => ({ name: str(l.name), color: /^[0-9a-f]{6}$/i.test(str(l.color)) ? str(l.color).toLowerCase() : '' }))
    .filter((l) => l.name);
}

const logins = (v: unknown): string[] => objects(v).map((u) => str(u.login)).filter(Boolean);

// Each reviewer's latest verdict. A plain comment doesn't change one, and a
// review without a body still counts here (parsePrView drops it from the
// conversation, where there is nothing to read).
function toVerdicts(reviews: unknown): PrVerdict[] {
  const latest = new Map<string, string>();
  const said = objects(reviews)
    .filter((r) => ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(str(r.state)))
    .sort((a, b) => str(a.submittedAt).localeCompare(str(b.submittedAt)));
  for (const r of said) latest.set(login(r.author), str(r.state));
  return [...latest].map(([author, state]) => ({ author, state }));
}

// `gh repo view --json owner,name` → { owner, name }, or null.
function parseRepoSlug(stdout: string): { owner: string; name: string } | null {
  const j = parseJson(stdout) as Record<string, unknown> | null;
  if (!j || typeof j !== 'object') return null;
  const owner = login(j.owner);
  const name = str(j.name);
  if (!name || owner === 'ghost') return null;
  return { owner, name };
}

function threadNodes(stdout: string): Record<string, unknown>[] | null {
  const j = parseJson(stdout) as { data?: { repository?: { pullRequest?: { reviewThreads?: { nodes?: unknown } } } } } | null;
  const nodes = j?.data?.repository?.pullRequest?.reviewThreads?.nodes;
  if (!Array.isArray(nodes)) return null;
  return nodes.filter((n) => n && typeof n === 'object') as Record<string, unknown>[];
}

// The reviewThreads page cursor: the next page's cursor, or null on the last.
function parsePageInfo(stdout: string): string | null {
  const j = parseJson(stdout) as { data?: { repository?: { pullRequest?: { reviewThreads?: { pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } } } } } } | null;
  const info = j?.data?.repository?.pullRequest?.reviewThreads?.pageInfo;
  return info && info.hasNextPage === true && typeof info.endCursor === 'string' && info.endCursor ? info.endCursor : null;
}

// The GraphQL reviewThreads payload → ReviewThread[], or null when unparsable.
function parseThreads(stdout: string): ReviewThread[] | null {
  const nodes = threadNodes(stdout);
  if (!nodes) return null;
  const out: ReviewThread[] = [];
  for (const n of nodes) {
    if (!validThreadId(n.id)) continue;
    const cs = (n.comments as { nodes?: unknown } | undefined)?.nodes;
    const comments: ReviewComment[] = (Array.isArray(cs) ? cs : [])
      .filter((c) => c && typeof c === 'object')
      .map((c: Record<string, unknown>) => ({
        id: str(c.id),
        author: login(c.author),
        body: str(c.body),
        createdAt: str(c.createdAt),
        url: str(c.url),
        diffHunk: str(c.diffHunk),
      }));
    out.push({
      id: n.id as string,
      isResolved: !!n.isResolved,
      isOutdated: !!n.isOutdated,
      path: str(n.path),
      line: num(n.line),
      originalLine: num(n.originalLine),
      diffSide: str(n.diffSide),
      comments,
    });
  }
  return out;
}

// The count query's payload → unresolved, non-outdated threads; null = unknown.
function parseUnresolvedCount(stdout: string): number | null {
  const nodes = threadNodes(stdout);
  if (!nodes) return null;
  return nodes.filter((n) => !n.isResolved && !n.isOutdated).length;
}

// `gh pr view --json PR_VIEW_FIELDS` → header, conversation comments and the
// reviews that carry a body (an empty "approved" review says nothing to read).
function parsePrView(stdout: string): { pr: PrHeader; comments: IssueComment[]; reviews: ReviewSummary[] } | null {
  const j = parseJson(stdout) as Record<string, unknown> | null;
  if (!j || typeof j !== 'object' || typeof j.number !== 'number') return null;
  const pr: PrHeader = {
    number: j.number,
    url: str(j.url),
    title: str(j.title),
    body: str(j.body),
    labels: toLabels(j.labels),
    assignees: logins(j.assignees),
    verdicts: toVerdicts(j.reviews),
    createdAt: str(j.createdAt),
    additions: num(j.additions),
    deletions: num(j.deletions),
    changedFiles: num(j.changedFiles),
    state: str(j.state).toLowerCase(),
    isDraft: !!j.isDraft,
    author: login(j.author),
    baseRefName: str(j.baseRefName),
    headRefName: str(j.headRefName),
    reviewDecision: str(j.reviewDecision),
    isCrossRepository: !!j.isCrossRepository,
  };
  const comments: IssueComment[] = (Array.isArray(j.comments) ? j.comments : [])
    .filter((c) => c && typeof c === 'object')
    .map((c: Record<string, unknown>) => ({
      id: str(c.id), author: login(c.author), body: str(c.body), createdAt: str(c.createdAt), url: str(c.url),
    }));
  const reviews: ReviewSummary[] = (Array.isArray(j.reviews) ? j.reviews : [])
    .filter((r) => r && typeof r === 'object' && str((r as Record<string, unknown>).body).trim())
    .map((r: Record<string, unknown>) => ({
      id: str(r.id), author: login(r.author), state: str(r.state), body: str(r.body),
      submittedAt: str(r.submittedAt), url: str(r.url),
    }));
  return { pr, comments, reviews };
}

// `gh pr list --json PR_LIST_FIELDS` → rows, or null when unparsable.
function parseOpenPrs(stdout: string): OpenPr[] | null {
  const j = parseJson(stdout);
  if (!Array.isArray(j)) return null;
  return j
    .filter((p) => p && typeof p === 'object' && Number.isInteger((p as Record<string, unknown>).number))
    .map((p: Record<string, unknown>) => ({
      number: p.number as number,
      url: str(p.url),
      title: str(p.title),
      author: login(p.author),
      headRefName: str(p.headRefName),
      baseRefName: str(p.baseRefName),
      state: str(p.state).toLowerCase() || 'open',
      isDraft: !!p.isDraft,
      labels: toLabels(p.labels),
      assignees: logins(p.assignees),
      reviewDecision: str(p.reviewDecision),
      updatedAt: str(p.updatedAt),
      isCrossRepository: !!p.isCrossRepository,
    }));
}

// StatusState (GraphQL) → our word for it; undefined when there is no CI.
function rollupState(state: unknown): ChecksState | undefined {
  if (state === 'SUCCESS') return 'passing';
  if (state === 'FAILURE' || state === 'ERROR') return 'failing';
  return state === 'PENDING' || state === 'EXPECTED' ? 'pending' : undefined;
}

// OPEN_EXTRAS_QUERY's payload → PR number → what it adds to the row. The thread
// count of a PR with more than one page of them is left out (unknown, never a
// guess), and so is anything else the answer doesn't carry.
function parseOpenExtras(stdout: string): Map<number, PrExtras> {
  const out = new Map<number, PrExtras>();
  type Node = {
    number?: unknown;
    reviewThreads?: { pageInfo?: { hasNextPage?: unknown }; nodes?: unknown };
    commits?: { nodes?: unknown };
    reviewRequests?: { nodes?: unknown };
  };
  const j = parseJson(stdout) as { data?: { repository?: { pullRequests?: { nodes?: unknown } } } } | null;
  for (const p of objects(j?.data?.repository?.pullRequests?.nodes) as Node[]) {
    if (typeof p.number !== 'number') continue;
    const extras: PrExtras = {};
    const threads = p.reviewThreads?.nodes;
    if (Array.isArray(threads) && p.reviewThreads?.pageInfo?.hasNextPage !== true) {
      extras.unresolved = threads.filter((t) => t && !t.isResolved && !t.isOutdated).length;
    }
    const [head] = objects(p.commits?.nodes) as { commit?: { statusCheckRollup?: { state?: unknown } | null } | null }[];
    const checks = rollupState(head?.commit?.statusCheckRollup?.state);
    if (checks) extras.checks = checks;
    // A requested team has no login here, so it is skipped.
    if (Array.isArray(p.reviewRequests?.nodes)) {
      extras.reviewers = logins(objects(p.reviewRequests?.nodes).map((r) => r.requestedReviewer));
    }
    out.set(p.number, extras);
  }
  return out;
}

// `gh pr view --json statusCheckRollup` → the checks, failing ones first; null
// when unparsable. Check runs and older commit statuses name their fields
// differently.
function parseChecks(stdout: string): PrCheckRun[] | null {
  const j = parseJson(stdout) as { statusCheckRollup?: unknown } | null;
  if (!j || !Array.isArray(j.statusCheckRollup)) return null;
  const order: ChecksState[] = ['failing', 'pending', 'passing'];
  return objects(j.statusCheckRollup)
    .map((c) => ({
      name: str(c.name) || str(c.context) || 'check',
      status: github.summarizeChecks([c]),
      url: str(c.detailsUrl) || str(c.targetUrl),
    }))
    .sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
}

// `gh label list --json name,color` → labels, or null when unparsable.
function parseLabels(stdout: string): PrLabel[] | null {
  const j = parseJson(stdout);
  return Array.isArray(j) ? toLabels(j) : null;
}

export interface LinkableTask {
  id: string;
  branch?: string | null;
  sessionId?: string | null;
  updatedAt?: string;
  shared?: boolean; // runs inside a workspace checkout; never offers Fix
}

// Gives each PR the card that owns its head branch. When several cards share
// the branch, the one that can be resumed wins (its own checkout, a session),
// then the latest. A fork's branch is never matched: its name only happens to
// be the same, and linking it would let a stranger's comment reach that card.
function linkPrTasks(prs: OpenPr[], tasks: LinkableTask[]): OpenPr[] {
  const rank = (t: LinkableTask) => `${t.shared ? 0 : 1}${t.sessionId ? 1 : 0}${t.updatedAt || ''}`;
  const byBranch = new Map<string, LinkableTask>();
  for (const t of tasks) {
    if (!t.branch) continue;
    const held = byBranch.get(t.branch);
    if (!held || rank(t) > rank(held)) byBranch.set(t.branch, t);
  }
  return prs.map((pr) => {
    const t = pr.isCrossRepository ? undefined : byBranch.get(pr.headRefName);
    return t ? { ...pr, taskId: t.id } : pr;
  });
}

// ---------- agent prompts ----------

const DO_NOT_POST = 'Do not reply to or resolve the thread on GitHub; the user does that from Ployd.';
const HUNK_LINES = 40;

function hunkExcerpt(hunk: string): string {
  const lines = hunk.split('\n');
  return lines.length > HUNK_LINES ? ['…', ...lines.slice(-HUNK_LINES)].join('\n') : hunk;
}

type PromptPr = Pick<PrHeader, 'number' | 'url' | 'headRefName'> & { isCrossRepository?: boolean };

// The closing instruction of a prompt. A new card is told where to push, except
// when there is no such branch on origin (a fork) or its name is not safe to
// put in a command: pushing that name to origin could hit an unrelated branch.
function instruction(pr: PromptPr, mode: 'followup' | 'task'): string {
  if (mode === 'followup') return `Address this review comment, commit and push to the PR branch. ${DO_NOT_POST}`;
  if (pr.isCrossRepository || !safeBranch(pr.headRefName)) {
    return `The PR branch is not one you can push to on origin. Get its code with \`git fetch origin pull/${Math.trunc(pr.number)}/head\`, address this review comment on top of FETCH_HEAD and commit locally. Do not push. ${DO_NOT_POST}`;
  }
  return `Work on top of the PR branch \`${pr.headRefName}\`. Address this review comment, commit and push to the PR branch (\`git push origin HEAD:${pr.headRefName}\`). ${DO_NOT_POST}`;
}

// The prompt for an agent asked to act on one review thread. `mode` 'followup'
// resumes the card's own session (already on the PR branch); 'task' is a new
// card cut from the PR's head branch, so it is told where to push. Both end
// with the rule that the agent never posts to or resolves anything on GitHub.
function threadPrompt(thread: ReviewThread, pr: PromptPr, mode: 'followup' | 'task'): string {
  const line = thread.line ?? thread.originalLine;
  const where = thread.path ? `${thread.path}${line ? `:${line}` : ''}` : '(the whole pull request)';
  const first = thread.comments[0];
  const parts: string[] = [
    `A reviewer left a comment on pull request #${pr.number} (${pr.url}).`,
    '',
    `File: ${where}${thread.isOutdated ? ' (the comment is on an outdated diff; the code may have moved)' : ''}`,
  ];
  if (first?.url) parts.push(`Thread: ${first.url}`);
  if (first?.diffHunk) parts.push('', 'Diff hunk:', '```diff', hunkExcerpt(first.diffHunk), '```');
  parts.push('', 'Comments:');
  for (const c of thread.comments) parts.push('', `@${c.author} wrote:`, c.body.trim());
  parts.push('', instruction(pr, mode));
  return parts.join('\n');
}

// The same for a conversation comment (not tied to a line of code).
function commentPrompt(c: Pick<IssueComment, 'author' | 'body' | 'url'>, pr: PromptPr, mode: 'followup' | 'task'): string {
  const parts = [`A reviewer left a comment on pull request #${pr.number} (${pr.url}).`];
  if (c.url) parts.push(`Comment: ${c.url}`);
  parts.push('', `@${c.author} wrote:`, c.body.trim(), '', instruction(pr, mode));
  return parts.join('\n');
}

// A conversation as the drawer gets it: every thread and comment carries the
// two prompts its agent actions use, built here so the UI holds no copy of the
// wording (and the "do not reply/resolve" rule can't drift between them).
export type Prompts = { prompts: { followup: string; task: string } };
export interface ConversationView {
  pr: PrHeader;
  threads: (ReviewThread & Prompts)[];
  comments: (IssueComment & Prompts)[];
  reviews: (ReviewSummary & Prompts)[];
}

function withPrompts(conv: Conversation): ConversationView {
  const both = (fn: (mode: 'followup' | 'task') => string) => ({ followup: fn('followup'), task: fn('task') });
  return {
    pr: conv.pr,
    threads: conv.threads.map((t) => ({ ...t, prompts: both((m) => threadPrompt(t, conv.pr, m)) })),
    comments: conv.comments.map((c) => ({ ...c, prompts: both((m) => commentPrompt(c, conv.pr, m)) })),
    reviews: conv.reviews.map((r) => ({ ...r, prompts: both((m) => commentPrompt(r, conv.pr, m)) })),
  };
}

// ---------- I/O ----------

// owner/name per checkout. The sweep asks every minute, so a successful
// answer is kept for SLUG_TTL_MS; after that it is asked again, which picks up
// an `origin` that was changed (or a repo that was renamed) without a restart.
const SLUG_TTL_MS = 10 * 60_000;
const slugCache = new Map<string, { owner: string; name: string; at: number }>();

async function repoSlug(cwd: string): Promise<{ owner: string; name: string } | Failure> {
  const hit = slugCache.get(cwd);
  if (hit && Date.now() - hit.at < SLUG_TTL_MS) return { owner: hit.owner, name: hit.name };
  const res = await github.gh(cwd, ['repo', 'view', '--json', 'owner,name']);
  if (res.err) { slugCache.delete(cwd); return { reason: github.classifyError(res), message: res.stderr.trim() || undefined }; }
  const slug = parseRepoSlug(res.stdout);
  if (!slug) { slugCache.delete(cwd); return { reason: 'not-github' }; }
  slugCache.set(cwd, { ...slug, at: Date.now() });
  return slug;
}

const isFailure = (x: unknown): x is Failure => !!x && typeof x === 'object' && 'reason' in x;

function graphqlArgs(query: string, slug: { owner: string; name: string }, prNumber: number, after?: string | null): string[] {
  const args = [
    'api', 'graphql',
    '-f', `query=${query}`,
    '-f', `owner=${slug.owner}`,
    '-f', `name=${slug.name}`,
    '-F', `number=${Math.trunc(prNumber)}`,
  ];
  // A cursor is GitHub's opaque string; it goes as a raw field like any value.
  if (after) args.push('-f', `after=${after}`);
  return args;
}

// At most this many pages of 100 threads (1,000 threads) per read.
const MAX_PAGES = 10;

// Every reviewThreads page of one query, parsed by `parse`. A failed or
// unparsable page fails the whole read; past MAX_PAGES the rest is left out.
async function fetchThreadPages<T>(
  cwd: string, query: string, slug: { owner: string; name: string }, prNumber: number,
  parse: (stdout: string) => T[] | null,
): Promise<T[] | Failure> {
  const out: T[] = [];
  let after: string | null = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const res = await github.gh(cwd, graphqlArgs(query, slug, prNumber, after));
    if (res.err) return { reason: github.classifyError(res), message: res.stderr.trim() || undefined };
    const items = parse(res.stdout);
    if (!items) return { reason: 'error', message: 'Could not read the review threads from gh' };
    out.push(...items);
    after = parsePageInfo(res.stdout);
    if (!after) break;
  }
  return out;
}

// One page of the count query → its unresolved, non-outdated threads as
// placeholders (so fetchThreadPages can sum them across pages).
function countPage(stdout: string): true[] | null {
  const n = parseUnresolvedCount(stdout);
  return n === null ? null : new Array<true>(n).fill(true);
}

async function fetchConversation(cwd: string, prNumber: number): Promise<Conversation | Failure> {
  const slug = await repoSlug(cwd);
  if (isFailure(slug)) return slug;
  const [threads, viewRes] = await Promise.all([
    fetchThreadPages(cwd, THREADS_QUERY, slug, prNumber, parseThreads),
    github.gh(cwd, ['pr', 'view', String(Math.trunc(prNumber)), '--json', PR_VIEW_FIELDS]),
  ]);
  if (isFailure(threads)) return threads;
  if (viewRes.err) return { reason: github.classifyError(viewRes), message: viewRes.stderr.trim() || undefined };
  const view = parsePrView(viewRes.stdout);
  if (!view) return { reason: 'error', message: 'Could not read the pull request from gh' };
  return { pr: view.pr, threads, comments: view.comments, reviews: view.reviews };
}

async function unresolvedCount(cwd: string, prNumber: number): Promise<number | null> {
  const slug = await repoSlug(cwd);
  if (isFailure(slug)) return null;
  const pages = await fetchThreadPages(cwd, COUNT_QUERY, slug, prNumber, countPage);
  return isFailure(pages) ? null : pages.length;
}

async function listPrs(cwd: string, state: PrListState = 'open'): Promise<OpenPr[] | Failure> {
  const res = await github.gh(cwd, ['pr', 'list', '--state', state, '--limit', String(PR_LIST_LIMIT), '--json', PR_LIST_FIELDS]);
  if (res.err) return { reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  const prs = parseOpenPrs(res.stdout);
  return prs || { reason: 'error', message: 'Could not read the pull requests from gh' };
}

// Best-effort: an empty map (nothing known) when anything goes wrong.
async function openPrExtras(cwd: string): Promise<Map<number, PrExtras>> {
  const slug = await repoSlug(cwd);
  if (isFailure(slug)) return new Map();
  const res = await github.gh(cwd, ['api', 'graphql', '-f', `query=${OPEN_EXTRAS_QUERY}`, '-f', `owner=${slug.owner}`, '-f', `name=${slug.name}`]);
  // gh exits non-zero on a partial answer too (one field the token can't read),
  // and still prints the rest.
  return parseOpenExtras(res.stdout);
}

// Who `gh` is signed in as, for the "Mine" and "Review requested" filters. ''
// when unknown. Kept like the slug, so a `gh auth switch` is picked up.
let viewer: { login: string; at: number } | null = null;
async function viewerLogin(cwd: string): Promise<string> {
  if (viewer && Date.now() - viewer.at < SLUG_TTL_MS) return viewer.login;
  const res = await github.gh(cwd, ['api', 'graphql', '-f', `query=${VIEWER_QUERY}`]);
  const j = res.err ? null : parseJson(res.stdout) as { data?: { viewer?: { login?: unknown } } } | null;
  const name = str(j?.data?.viewer?.login);
  viewer = name ? { login: name, at: Date.now() } : null;
  return name;
}

// The PR's CI checks; null = unknown. Read apart from the conversation because
// some tokens can read a PR but not its checks.
async function fetchChecks(cwd: string, prNumber: number): Promise<PrCheckRun[] | null> {
  const res = await github.gh(cwd, ['pr', 'view', String(Math.trunc(prNumber)), '--json', 'statusCheckRollup']);
  return res.err ? null : parseChecks(res.stdout);
}

const LABEL_LIMIT = 500;
async function listLabels(cwd: string): Promise<PrLabel[] | Failure> {
  const res = await github.gh(cwd, ['label', 'list', '--limit', String(LABEL_LIMIT), '--json', 'name,color']);
  if (res.err) return { reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  return parseLabels(res.stdout) || { reason: 'error', message: 'Could not read the labels from gh' };
}

// Add or remove one label. The REST endpoints rather than `gh pr edit`, whose
// --add-label splits its value on commas, and a label name may hold one.
async function setLabel(cwd: string, prNumber: number, name: string, on: boolean): Promise<WriteResult> {
  const slug = await repoSlug(cwd);
  if (isFailure(slug)) return { ok: false, ...slug };
  const url = `repos/${slug.owner}/${slug.name}/issues/${Math.trunc(prNumber)}/labels`;
  const res = on
    ? await github.gh(cwd, ['api', '--method', 'POST', url, '--input', '-'], JSON.stringify({ labels: [name] }))
    : await github.gh(cwd, ['api', '--method', 'DELETE', `${url}/${encodeURIComponent(name)}`]);
  if (res.err) return { ok: false, reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  return { ok: true };
}

// `gh`'s wording for a number that is not a PR of this repo.
const isMissingPr = (f: Failure): boolean => /could not resolve to a pullrequest/i.test(f.message || '');

// Whether PR `prNumber` exists in this checkout's repository.
async function findPr(cwd: string, prNumber: number): Promise<{ number: number } | Failure> {
  const res = await github.gh(cwd, ['pr', 'view', String(Math.trunc(prNumber)), '--json', 'number']);
  if (res.err) return { reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  const j = parseJson(res.stdout) as { number?: unknown } | null;
  return j && j.number === prNumber ? { number: prNumber } : { reason: 'error', message: 'Could not read the pull request from gh' };
}

// A GraphQL call whose variables travel as the JSON body on stdin.
async function graphqlStdin(cwd: string, query: string, variables: Record<string, unknown>): Promise<WriteResult> {
  const res = await github.gh(cwd, ['api', 'graphql', '--input', '-'], JSON.stringify({ query, variables }));
  if (res.err) return { ok: false, reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  const j = parseJson(res.stdout) as { errors?: { message?: string }[] } | null;
  if (j && Array.isArray(j.errors) && j.errors.length) {
    return { ok: false, reason: 'error', message: j.errors.map((e) => e.message || '').filter(Boolean).join('; ') || undefined };
  }
  return { ok: true };
}

function replyToThread(cwd: string, threadId: string, body: string): Promise<WriteResult> {
  return graphqlStdin(cwd, REPLY_MUTATION, { threadId, body });
}

function resolveThread(cwd: string, threadId: string): Promise<WriteResult> {
  return graphqlStdin(cwd, RESOLVE_MUTATION, { threadId });
}

function unresolveThread(cwd: string, threadId: string): Promise<WriteResult> {
  return graphqlStdin(cwd, UNRESOLVE_MUTATION, { threadId });
}

async function commentOnPr(cwd: string, prNumber: number, body: string): Promise<WriteResult & { url?: string }> {
  const res = await github.gh(cwd, ['pr', 'comment', String(Math.trunc(prNumber)), '--body-file', '-'], body);
  if (res.err) return { ok: false, reason: github.classifyError(res), message: res.stderr.trim() || undefined };
  // `gh` prints the new comment's URL.
  const url = res.stdout.match(/https:\/\/\S+/)?.[0];
  return { ok: true, ...(url ? { url } : {}) };
}

export {
  fetchConversation,
  unresolvedCount,
  replyToThread,
  resolveThread,
  unresolveThread,
  commentOnPr,
  validThreadId,
  bodyError,
  parseRepoSlug,
  parseThreads,
  parseUnresolvedCount,
  parsePageInfo,
  parsePrView,
  threadPrompt,
  commentPrompt,
  withPrompts,
  isFailure,
  listPrs,
  openPrExtras,
  viewerLogin,
  fetchChecks,
  listLabels,
  setLabel,
  findPr,
  isMissingPr,
  parseOpenPrs,
  parseOpenExtras,
  parseChecks,
  parseLabels,
  parseListState,
  linkPrTasks,
  parsePrNumber,
  safeBranch,
  slugCache as _slugCache,
  THREADS_QUERY,
  COUNT_QUERY,
  MAX_BODY,
  MAX_PAGES,
};
