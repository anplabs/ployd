/* Ployd — GitHub plugin: a card's pull request conversation. No build step:
 * native ES module.
 *
 * Owns the conversation panel: review threads, conversation comments and review
 * bodies, with Reply / Resolve / Unresolve, a Comment composer, and two agent
 * actions per comment — Fix with agent (a follow-up to the card's own session)
 * and Create card (the New Task dialog, prefilled; nothing is created until the
 * user clicks Create). `createPanel` makes one; the drawer's "Pull request"
 * section (#pr-review) lives here, and the workspace's PR list
 * (features/pr-panel.js) makes a second.
 *
 * Also owns the swept unresolved-thread counts (server/pr-threads.ts), which
 * the card chip, the list row and the sidebar's "Needs you" read.
 *
 * Every remote string (titles, bodies, paths, hunks, logins) goes through esc()
 * before it reaches markup. The bodies are then turned from Markdown into HTML
 * in place (formatBodies), through core/markdown.js's allowlist: a review body
 * is someone else's text.
 *
 * The prompts handed to an agent are built by the server
 * (server/githubReview.ts) and arrive on each thread/comment as `prompts`; they
 * tell the agent never to reply to or resolve anything on GitHub. Only a click
 * here posts or resolves.
 */
import { api, esc, relativeTime, toast } from '../core/api.js';
import { renderMarkdown } from '../core/markdown.js';
import { $, icon, isLive, state } from '../core/state.js';
import { pluginInstalled } from './settings.js';
import { openTaskModalWith } from './task-modal.js';

// ---------- unresolved-thread counts ----------

const threadCounts = new Map(); // taskId -> unresolved, non-outdated threads

function unresolvedThreads(taskId) {
  if (!pluginInstalled('github')) return 0;
  return threadCounts.get(taskId) || 0;
}

// From GET /api/state: lift the transient field off each task into the map.
function seedThreadCounts(tasks) {
  threadCounts.clear();
  for (const t of tasks) {
    if (typeof t.unresolvedThreads === 'number') threadCounts.set(t.id, t.unresolvedThreads);
    delete t.unresolvedThreads;
  }
}

// The chip a card and a list row show. Empty when there is nothing to answer.
function threadChipHtml(t) {
  const n = unresolvedThreads(t.id);
  if (!n) return '';
  const label = `${n} unresolved review comment${n === 1 ? '' : 's'}`;
  return `<span class="chip pr-threads-chip" title="${esc(label)} on the pull request">${icon('message-square')} ${n}</span>`;
}

// The sidebar's wording for the same thing.
function unresolvedLabel(n) {
  return `${n} unresolved comment${n === 1 ? '' : 's'}`;
}

// A `pr-threads` bus event. unresolved: null means the server dropped the entry.
function applyThreadsEvent(msg) {
  const prev = threadCounts.get(msg.taskId);
  if (typeof msg.unresolved === 'number') threadCounts.set(msg.taskId, msg.unresolved);
  else threadCounts.delete(msg.taskId);
  if (drawer.key === msg.taskId && state.openTaskId === msg.taskId && prev !== msg.unresolved && !drawer.hasDraft()) {
    drawer.load(msg.taskId);
  }
}

// ---------- shared rendering ----------

const REASONS = {
  'no-pr': 'This card has no pull request yet.',
  'no-branch': 'This card has no branch yet.',
  shared: "This card works inside a shared worktree. Its PR is the workspace's; review it from the worktree workspace.",
  'gh-missing': 'GitHub CLI (gh) not found on PATH.',
  'not-authed': 'Not logged in to GitHub. Run `gh auth login`.',
  'not-github': "This checkout's remote isn't a GitHub repository.",
  error: "Couldn't read the pull request.",
};

const DECISIONS = {
  APPROVED: 'approved',
  CHANGES_REQUESTED: 'changes requested',
  REVIEW_REQUIRED: 'review required',
};

const CHECKS = {
  passing: ['circle-check', 'Checks passed'],
  pending: ['loader', 'Checks running'],
  failing: ['circle-x', 'Checks failed'],
};

// A CI verdict as a colored glyph; '' when the PR has none, or it isn't known.
function checksHtml(status, label = '') {
  const c = CHECKS[status];
  return c ? `<span class="prr-checks ${esc(status)}" title="${esc(c[1])}"${label ? '' : ` role="img" aria-label="${esc(c[1])}"`}>${icon(c[0])}${esc(label)}</span>` : '';
}

// A GitHub label in its own color. The name is always written out, so the color
// is never the only cue. With `act`, it is a button carrying data-<act>=name.
function labelHtml(l, { act = '', on = false, remove = false, title = '', disabled = false } = {}) {
  const color = /^[0-9a-f]{6}$/i.test(l.color || '') ? ` style="--label: #${l.color}"` : '';
  const inner = `<span class="gh-label-dot"></span><span class="gh-label-name">${esc(l.name)}</span>${remove ? icon('x') : ''}`;
  return act
    ? `<button type="button" class="gh-label${on ? ' on' : ''}" data-${act}="${esc(l.name)}" aria-pressed="${on}" title="${esc(title || l.name)}"${color}${disabled ? ' disabled' : ''}>${inner}</button>`
    : `<span class="gh-label" title="${esc(title || l.name)}"${color}>${inner}</span>`;
}

// Only GitHub links are made clickable.
const safeUrl = (u) => (typeof u === 'string' && /^https:\/\/[^\s"'<>]+$/.test(u) ? u : '');

const ghLink = (url, label = 'Open on GitHub') => {
  const u = safeUrl(url);
  return u ? `<a class="prr-link" href="${esc(u)}" target="_blank" rel="noopener" title="${esc(label)}" aria-label="${esc(label)}">${icon('external-link')}</a>` : '';
};

// A remote body, as escaped text. `key` names it within the panel.
const body = (text, key) => `<div class="prr-body" data-body="${esc(key)}">${esc(text || '')}</div>`;

// Format the bodies once they are in the page. Each is parsed inside its own
// element, so an unclosed or stray tag can't reach the panel around it.
function formatBodies(root) {
  root.querySelectorAll('.prr-body').forEach((b) => {
    b.innerHTML = renderMarkdown(b.textContent);
    b.classList.add('md');
    // Named like our own folds, so a redraw keeps them as the user left them.
    b.querySelectorAll('details').forEach((f, n) => { f.dataset.fold = `body:${b.dataset.body}:${n}`; });
  });
}

function commentHtml(c, when) {
  return `
    <div class="prr-comment">
      <div class="prr-author"><strong>@${esc(c.author)}</strong> <span class="prr-time" title="${esc(when || '')}">${esc(when ? relativeTime(when) : '')}</span>${ghLink(c.url)}</div>
      ${body(c.body, c.id)}
    </div>`;
}

function hunkHtml(hunk) {
  if (!hunk) return '';
  const lines = hunk.split('\n').slice(-6);
  return `<pre class="prr-hunk">${esc(lines.join('\n'))}</pre>`;
}

// A button that shows a spinner (and stays disabled) while its write is in flight.
function actBtn(view, act, id, glyph, label, extra = '') {
  const busy = view.busy === `${act}:${id}`;
  return `<button class="btn ghost small" data-act="${act}" data-id="${esc(id)}" ${view.busy ? 'disabled' : ''} ${extra}>${busy ? icon('loader', { spin: true }) : icon(glyph)}${esc(label)}</button>`;
}

// Fix with agent resumes the card's session, so it needs one, and not mid-run.
function canFollowUp(task) {
  // A shared card's PR is its workspace's, so it gets no Fix (as in its drawer).
  return !!(task && task.sessionId && !isLive(task) && !(task.worktreeId && !task.useWorktree));
}

function agentBtns(view, id, task) {
  return (canFollowUp(task) ? actBtn(view, 'fix', id, 'bot', 'Fix with agent', 'title="Resume this card\'s session with the comment as a follow-up"') : '') +
    actBtn(view, 'spawn', id, 'plus', 'Create card', 'title="Open New Task prefilled with the comment, on the PR branch"');
}

function threadHtml(view, th, task) {
  const line = th.line ?? th.originalLine;
  const where = th.path ? `${th.path}${line ? `:${line}` : ''}` : 'pull request';
  return `
    <div class="prr-thread${th.isResolved ? ' resolved' : ''}" data-thread="${esc(th.id)}">
      <div class="prr-loc">${icon('file')}<span class="prr-path">${esc(where)}</span>
        ${th.isOutdated ? '<span class="chip prr-tag">outdated</span>' : ''}
        ${th.isResolved ? '<span class="chip prr-tag">resolved</span>' : ''}
      </div>
      ${hunkHtml(th.comments[0] && th.comments[0].diffHunk)}
      ${th.comments.map((c) => commentHtml(c, c.createdAt)).join('')}
      <div class="prr-actions">
        ${actBtn(view, 'reply-open', th.id, 'message-square', 'Reply')}
        ${th.isResolved ? actBtn(view, 'unresolve', th.id, 'rotate-cw', 'Unresolve') : actBtn(view, 'resolve', th.id, 'check', 'Resolve')}
        ${agentBtns(view, th.id, task)}
      </div>
      <div class="prr-reply hidden" data-reply="${esc(th.id)}">
        <textarea rows="3" data-draft="reply:${esc(th.id)}" placeholder="Reply to this thread…"></textarea>
        <div class="prr-reply-actions">
          <button class="btn ghost small" data-act="reply-cancel" data-id="${esc(th.id)}">Cancel</button>
          ${actBtn(view, 'reply', th.id, 'message-square', 'Reply')}
        </div>
      </div>
    </div>`;
}

function spawnTitle(found, pr) {
  if (found.kind === 'thread' && found.item.path) {
    const line = found.item.line ?? found.item.originalLine;
    return `Review: ${found.item.path}${line ? `:${line}` : ''}`.slice(0, 120);
  }
  return `Review comment on #${pr.number}`;
}

// ---------- the panel ----------

/*
 * One conversation panel. A `key` says which pull request it shows.
 *
 *   element()     the container it renders into
 *   context(key)  { base, repoId, taskId } — `base` is the API path of the PR
 *                 ({base}/conversation, /threads/…, /comments); taskId is the
 *                 linked card, if any. null when there is nothing to show.
 *   foldable      wrap it in a <details> with a summary (the drawer); otherwise
 *                 the host owns the heading and the refresh button
 *   spawn(seed, pr)  opens New Task from the prefilled seed
 */
const panels = [];

// The PR's own facts above its threads: who, where, how big, labels, verdicts,
// CI and the description. The label editor lists every label of the repo.
function overviewHtml(view, d) {
  const pr = d.pr;
  const checks = d.checks || [];
  const count = (s) => checks.filter((c) => c.status === s).length;
  const worst = ['failing', 'pending', 'passing'].find(count);
  const checksLabel = { failing: `${count('failing')} of ${checks.length} checks failed`, pending: `${count('pending')} of ${checks.length} checks running`, passing: `${checks.length} check${checks.length === 1 ? '' : 's'} passed` }[worst];
  const on = new Set(pr.labels.map((l) => l.name));
  return `
    <div class="prr-facts">
      <span>@${esc(pr.author)}</span>
      <span class="prr-path">${esc(pr.headRefName)} ${icon('arrow-right')} ${esc(pr.baseRefName)}</span>
      ${pr.additions !== null && pr.deletions !== null ? `<span title="${esc(pr.changedFiles)} changed files"><span class="prr-add">+${esc(pr.additions)}</span> <span class="prr-del">−${esc(pr.deletions)}</span></span>` : ''}
      ${pr.createdAt ? `<span title="${esc(pr.createdAt)}">opened ${esc(relativeTime(pr.createdAt))}</span>` : ''}
      ${pr.assignees.length ? `<span>assigned to ${esc(pr.assignees.map((a) => `@${a}`).join(', '))}</span>` : ''}
    </div>
    <div class="prr-labels">
      ${pr.labels.map((l) => labelHtml(l)).join('')}
      <button class="prr-edit-labels" data-act="labels" aria-expanded="${view.labels}">${icon('tag')}${view.labels ? 'Done' : pr.labels.length ? 'Edit labels' : 'Add labels'}</button>
    </div>
    ${view.labels ? `<div class="prr-label-editor" role="group" aria-label="Labels on this pull request">${!view.repoLabels
      ? `${icon('loader', { spin: true })} Loading labels…`
      : view.repoLabels.length
        ? view.repoLabels.map((l) => (view.busy === `label:${l.name}`
          ? `<span class="gh-label">${icon('loader', { spin: true })}${esc(l.name)}</span>`
          : labelHtml(l, { act: 'pr-label', on: on.has(l.name), title: `${on.has(l.name) ? 'Remove' : 'Add'} ${l.name}`, disabled: !!view.busy }))).join('')
        : 'This repository has no labels.'}</div>` : ''}
    ${pr.verdicts.length ? `<div class="prr-verdicts">${pr.verdicts.map((v) => `<span class="chip prr-decision ${esc(v.state.toLowerCase())}">${icon(v.state === 'APPROVED' ? 'check' : v.state === 'DISMISSED' ? 'x' : 'message-square')} @${esc(v.author)} ${esc(DECISIONS[v.state] || v.state.toLowerCase())}</span>`).join('')}</div>` : ''}
    ${checks.length ? `<details class="prr-fold" data-fold="checks"><summary>${checksHtml(worst, checksLabel)}</summary><ul class="prr-check-list">${checks.map((c) => `<li>${checksHtml(c.status)}<span>${esc(c.name)}</span>${ghLink(c.url, 'Open the check')}</li>`).join('')}</ul></details>` : ''}
    ${pr.body.trim() ? `<details class="prr-fold" data-fold="description"><summary>Description</summary>${body(pr.body, 'description')}</details>` : ''}`;
}

function createPanel({ element, context, foldable, spawn }) {
  // What it shows. `data` is the last conversation, or { reason }.
  const view = {
    key: null,
    data: null,
    loading: false,
    open: null,      // the outer <details>; null = decide from the content
    busy: null,      // `${act}:${id}` of the write in flight
    labels: false,   // the label editor is open
    repoLabels: null, // every label of the repo, once the editor asked
  };

  // Text typed and not sent, per PR. The panel can move on to another PR (a tab
  // switch does it), and coming back finds the draft where it was.
  const stash = new Map(); // key -> { drafts, replies }

  function typed() {
    const el = element();
    const drafts = new Map();
    el.querySelectorAll('textarea[data-draft]').forEach((t) => { if (t.value) drafts.set(t.dataset.draft, t.value); });
    return { drafts, replies: new Set([...el.querySelectorAll('.prr-reply:not(.hidden)')].map((r) => r.dataset.reply)) };
  }

  function leave() {
    if (view.key === null || !element()?.querySelector('textarea[data-draft]')) return;
    const now = typed();
    if (now.drafts.size) stash.set(view.key, now);
    else stash.delete(view.key);
  }

  function clear() {
    leave();
    view.key = null;
    view.data = null;
    view.loading = false;
    view.open = null;
    view.busy = null;
    view.labels = false;
    const el = element();
    if (el) { el.innerHTML = ''; el.classList.add('hidden'); }
  }

  async function load(key) {
    const ctx = pluginInstalled('github') ? context(key) : null;
    if (!ctx) { clear(); return; }
    if (view.key !== key) {
      // Drafts stay with their own PR, never into another one.
      leave();
      view.data = null;
      view.labels = false;
      view.repoLabels = null;
      view.open = null;
      view.busy = null;
      element().innerHTML = '';
    }
    view.key = key;
    view.loading = true;
    render();
    let data;
    try {
      data = await api('GET', `${ctx.base}/conversation`);
    } catch (e) {
      data = { reason: 'error', message: e.message };
    }
    if (view.key !== key) return; // the panel moved on meanwhile
    view.data = data;
    view.loading = false;
    render();
  }

  // Anything typed and not sent yet? Then a background refresh waits.
  function hasDraft() {
    const el = element();
    return !!el && [...el.querySelectorAll('textarea[data-draft]')].some((t) => t.value.trim());
  }

  // A thread or a conversation comment / review, by id.
  function findItem(id) {
    const d = view.data;
    if (!d || d.reason) return null;
    const th = d.threads.find((t) => t.id === id);
    if (th) return { kind: 'thread', item: th };
    const c = d.comments.find((x) => x.id === id) || d.reviews.find((x) => x.id === id);
    return c ? { kind: 'comment', item: c } : null;
  }

  function render() {
    const el = element();
    if (!el) return;
    const ctx = view.key !== null && pluginInstalled('github') ? context(view.key) : null;
    if (!ctx) { el.innerHTML = ''; el.classList.add('hidden'); return; }
    const task = state.tasks.get(ctx.taskId);
    el.classList.remove('hidden');

    // Keep what the user is typing (and which reply boxes are open) across a redraw.
    const { drafts, replies: openReplies } = (!el.querySelector('textarea[data-draft]') && stash.get(view.key)) || typed();
    const folds = new Map([...el.querySelectorAll('details[data-fold]')].map((f) => [f.dataset.fold, f.open]));

    const refresh = `<button class="btn ghost icon small" data-act="refresh" title="Refresh the pull request" aria-label="Refresh the pull request">${view.loading ? icon('loader', { spin: true }) : icon('rotate-cw')}</button>`;
    const d = view.data;
    let inner;
    let summary = 'Pull request';
    if (!d) {
      inner = `<div class="prr-empty">${icon('loader', { spin: true })} Loading the conversation…</div>`;
    } else if (d.reason) {
      inner = `<div class="prr-empty">${esc(REASONS[d.reason] || REASONS.error)}${d.message ? `<div class="prr-err">${esc(d.message)}</div>` : ''}</div>`;
    } else {
      const pr = d.pr;
      const open = d.threads.filter((t) => !t.isResolved);
      const done = d.threads.filter((t) => t.isResolved);
      const unresolved = open.filter((t) => !t.isOutdated).length;
      summary = `Pull request #${pr.number}${unresolved ? ` · ${unresolved} unresolved` : ''}`;
      const st = pr.isDraft && pr.state === 'open' ? 'draft' : pr.state;
      const decision = DECISIONS[pr.reviewDecision];
      const convo = [
        ...d.reviews.map((r) => ({ kind: 'review', at: r.submittedAt, item: r })),
        ...d.comments.map((c) => ({ kind: 'comment', at: c.createdAt, item: c })),
      ].sort((a, b) => String(a.at).localeCompare(String(b.at)));
      inner = `
        <div class="prr-head">
          <span class="prr-title">${esc(pr.title)}</span>
          <span class="chip pr pr-${esc(st)}">#${esc(pr.number)} · ${esc(st)}</span>
          ${decision ? `<span class="chip prr-decision ${esc(pr.reviewDecision.toLowerCase())}">${esc(decision)}</span>` : ''}
          ${ghLink(pr.url, 'Open the pull request on GitHub')}
        </div>
        ${overviewHtml(view, d)}
        <div class="prr-group-label">Review threads</div>
        ${open.length ? open.map((t) => threadHtml(view, t, task)).join('') : '<div class="prr-empty">No open review threads.</div>'}
        ${done.length ? `<details class="prr-resolved" data-fold="resolved"><summary>${done.length} resolved thread${done.length === 1 ? '' : 's'}</summary>${done.map((t) => threadHtml(view, t, task)).join('')}</details>` : ''}
        <div class="prr-group-label">Conversation</div>
        ${convo.length ? convo.map(({ kind, item }) => `
          <div class="prr-thread prr-convo" data-comment="${esc(item.id)}">
            ${kind === 'review' ? `<div class="prr-loc">${icon('search')}<span class="prr-path">review${item.state ? ` · ${esc(item.state.toLowerCase().replace(/_/g, ' '))}` : ''}</span></div>` : ''}
            ${commentHtml(item, kind === 'review' ? item.submittedAt : item.createdAt)}
            <div class="prr-actions">${agentBtns(view, item.id, task)}</div>
          </div>`).join('') : '<div class="prr-empty">No conversation comments.</div>'}
        <div class="prr-composer">
          <textarea rows="2" data-draft="comment" placeholder="Comment on the pull request…"></textarea>
          ${actBtn(view, 'comment', 'pr', 'message-square', 'Comment')}
        </div>`;
      if (view.open === null) view.open = unresolved > 0;
    }

    el.innerHTML = foldable ? `
      <details class="prr"${view.open ? ' open' : ''}>
        <summary>${icon('github')}<span class="prr-summary">${esc(summary)}</span>${refresh}</summary>
        <div class="prr-content">${inner}</div>
      </details>` : `
      <div class="prr">
        <div class="prr-bar"><span class="prr-summary">${esc(summary)}</span>${refresh}</div>
        <div class="prr-content">${inner}</div>
      </div>`;

    formatBodies(el);
    el.querySelectorAll('details[data-fold]').forEach((f) => { if (folds.has(f.dataset.fold)) f.open = folds.get(f.dataset.fold); });
    el.querySelectorAll('textarea[data-draft]').forEach((t) => { if (drafts.has(t.dataset.draft)) t.value = drafts.get(t.dataset.draft); });
    el.querySelectorAll('.prr-reply').forEach((r) => { if (openReplies.has(r.dataset.reply)) r.classList.remove('hidden'); });
  }

  // Run a write with the button spinning, toast gh's message verbatim on
  // failure; the caller reloads the conversation once it lands.
  async function write(act, id, fn) {
    const key = view.key;
    view.busy = `${act}:${id}`;
    render();
    try {
      await fn();
      return true;
    } catch (e) {
      toast(e.message);
      return false;
    } finally {
      if (view.key === key) { view.busy = null; render(); }
    }
  }

  async function toggleLabelEditor(repoId) {
    const key = view.key;
    view.labels = !view.labels;
    render();
    if (!view.labels || view.repoLabels) return;
    let labels = null;
    try {
      ({ labels } = await api('GET', `/api/repos/${encodeURIComponent(repoId)}/labels`));
    } catch (e) { toast(e.message); }
    if (view.key !== key) return;
    view.repoLabels = labels;
    if (!labels) view.labels = false;
    render();
  }

  async function onClick(e) {
    const label = e.target.closest('[data-pr-label]');
    if (label && !view.busy) {
      const key = view.key;
      const name = label.dataset.prLabel;
      const ctx = context(key);
      if (!ctx) return;
      const ok = await write('label', name, () => api('POST', `${ctx.base}/labels`, { name, on: label.getAttribute('aria-pressed') !== 'true' }));
      if (ok && view.key === key) await load(key);
      if (view.key === key) element().querySelector(`[data-pr-label="${CSS.escape(name)}"]`)?.focus();
      return;
    }
    const btn = e.target.closest('[data-act]');
    if (!btn || !element().contains(btn)) return;
    const act = btn.dataset.act;
    const id = btn.dataset.id;
    const key = view.key;
    const ctx = context(key);
    if (!ctx) return;
    const reload = () => { if (view.key === key) load(key); };
    if (act === 'refresh') {
      e.preventDefault(); // inside <summary>: don't fold the section
      e.stopPropagation();
      load(key);
      return;
    }
    if (view.busy) return;
    const tid = id ? encodeURIComponent(id) : '';

    if (act === 'labels') {
      await toggleLabelEditor(ctx.repoId);
      element().querySelector('[data-act="labels"]')?.focus();
      return;
    }
    if (act === 'reply-open' || act === 'reply-cancel') {
      const box = element().querySelector(`.prr-reply[data-reply="${CSS.escape(id)}"]`);
      if (!box) return;
      box.classList.toggle('hidden', act === 'reply-cancel');
      if (act === 'reply-open') box.querySelector('textarea').focus();
      return;
    }
    if (act === 'reply') {
      const ta = element().querySelector(`textarea[data-draft="reply:${CSS.escape(id)}"]`);
      const text = ta ? ta.value : '';
      if (!text.trim()) { toast('Write a reply first'); return; }
      const ok = await write(act, id, () => api('POST', `${ctx.base}/threads/${tid}/reply`, { body: text }));
      if (ok) { clearDraft(key, `reply:${id}`); reload(); }
      return;
    }
    if (act === 'resolve' || act === 'unresolve') {
      const ok = await write(act, id, () => api('POST', `${ctx.base}/threads/${tid}/${act}`));
      if (ok) reload();
      return;
    }
    if (act === 'comment') {
      const ta = element().querySelector('textarea[data-draft="comment"]');
      const text = ta ? ta.value : '';
      if (!text.trim()) { toast('Write a comment first'); return; }
      const ok = await write(act, id, () => api('POST', `${ctx.base}/comments`, { body: text }));
      if (ok) { clearDraft(key, 'comment'); reload(); }
      return;
    }
    const found = findItem(id);
    if (!found) return;
    if (act === 'fix') {
      const task = state.tasks.get(ctx.taskId);
      if (!canFollowUp(task)) { toast('This card has no session to resume, or is running'); return; }
      const ok = await write(act, id, () => api('POST', `/api/tasks/${encodeURIComponent(task.id)}/dispatch`, { message: found.item.prompts.followup }));
      if (ok) toast('Sent to the agent as a follow-up', 'info');
      return;
    }
    if (act === 'spawn') {
      const pr = view.data.pr;
      await spawn({
        repoId: ctx.repoId,
        prompt: found.item.prompts.task,
        useWorktree: true,
        title: spawnTitle(found, pr),
        // The prompt pushes to the PR branch itself. "Open a PR" (on from the
        // last-used settings, say) would open a second PR into that branch.
        withoutAddons: ['pull_request'],
      }, pr, { ...ctx, write: (fn) => write(act, id, fn) });
    }
  }

  // The write redrew the panel and carried the sent text over; drop it.
  // By key: the panel may show another PR by the time the write lands.
  function clearDraft(key, draft) {
    stash.get(key)?.drafts.delete(draft);
    if (view.key !== key) return;
    const ta = element().querySelector(`textarea[data-draft="${CSS.escape(draft)}"]`);
    if (ta) ta.value = '';
  }

  function init() {
    element().addEventListener('click', onClick);
    // The outer section remembers being folded or unfolded by hand.
    element().addEventListener('toggle', (e) => {
      if (e.target.matches && e.target.matches('details.prr')) view.open = e.target.open;
    }, true);
    element().addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || !(e.metaKey || e.ctrlKey)) return;
      const ta = e.target.closest('textarea[data-draft]');
      if (!ta) return;
      const draft = ta.dataset.draft;
      const sel = draft === 'comment' ? '[data-act="comment"]' : `[data-act="reply"][data-id="${CSS.escape(draft.slice('reply:'.length))}"]`;
      const btn = element().querySelector(sel);
      if (btn) { e.preventDefault(); btn.click(); }
    });
  }

  const panel = {
    load, clear, render, hasDraft, init,
    get key() { return view.key; },
    get taskId() { return view.key === null ? null : context(view.key)?.taskId || null; },
  };
  panels.push(panel);
  return panel;
}

// The base-branch picker lists local branches only. When the PR's head is not
// one, say so instead of letting the card quietly start from the current branch.
function openSpawnedCard(seed, pr, local) {
  openTaskModalWith({ ...seed, baseBranch: local ? pr.headRefName : undefined });
  if (!local) toast(`The PR branch ${pr.headRefName} isn't a local branch here, so the card can't start from it. Check it out first, or pick another base branch.`, 'info');
}

// ---------- the drawer section ----------

const drawer = createPanel({
  element: () => $('#pr-review'),
  foldable: true,
  context(taskId) {
    const task = state.tasks.get(taskId);
    if (!task || !task.branch) return null;
    return { base: `/api/tasks/${encodeURIComponent(taskId)}/pr`, repoId: task.repoId, taskId };
  },
  async spawn(seed, pr, { repoId }) {
    let local = true;
    try {
      const { branches } = await api('GET', `/api/repos/${encodeURIComponent(repoId)}/branches`);
      local = (branches || []).includes(pr.headRefName);
    } catch { /* keep going; the picker shows what it found */ }
    openSpawnedCard(seed, pr, local);
  },
});

const clearPrReview = () => drawer.clear();
const loadPrReview = (taskId) => drawer.load(taskId);

// Load-time wiring. Called from app.js.
export function init() {
  drawer.init();
}

// Re-draw from the cached conversation (a task change can show/hide Fix).
function rerenderPrReview(taskId) {
  for (const p of panels) if (p.taskId === taskId) p.render();
}

export { DECISIONS, REASONS as PR_REASONS, applyThreadsEvent, checksHtml, clearPrReview, createPanel, labelHtml, loadPrReview, openSpawnedCard, rerenderPrReview, seedThreadCounts, threadChipHtml, unresolvedLabel, unresolvedThreads };
