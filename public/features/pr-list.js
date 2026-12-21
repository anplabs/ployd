/* Ployd — GitHub plugin: every open pull request in a workspace. No build step:
 * native ES module.
 *
 * Owns the "Pull requests" modal (#modal-prs): the list, its text filter, and
 * one PR's conversation, which is the same panel the card drawer uses
 * (features/pr-review.js). Entry points are the workspace "…" menu and ⌘K.
 *
 * Titles, logins and branch names are other people's text: all of it goes
 * through esc().
 */
import { api, esc, relativeTime, toast } from '../core/api.js';
import { $, icon, state } from '../core/state.js';
import { openDrawer } from './drawer.js';
import { createPanel, openSpawnedCard } from './pr-review.js';
import { pluginInstalled } from './settings.js';
import { closeWorkspaceMenu } from './workspace-menu.js';

const DECISIONS = {
  APPROVED: ['approved', 'approved'],
  CHANGES_REQUESTED: ['changes requested', 'changes_requested'],
  REVIEW_REQUIRED: ['review required', 'review_required'],
};

const REASONS = {
  'gh-missing': 'GitHub CLI (gh) not found on PATH.',
  'not-authed': 'Not logged in to GitHub. Run `gh auth login`.',
  'not-github': "This checkout's remote isn't a GitHub repository.",
  error: "Couldn't list the pull requests.",
};

const view = {
  repoId: null,
  data: null,      // { prs } or { reason, message }
  loading: false,
  number: null,    // the PR whose conversation is open; null = the list
  seq: 0,          // drops the answer of a superseded list request
};

const repoBase = (repoId) => `/api/repos/${encodeURIComponent(repoId)}/prs`;
const rowOf = (number) => view.data?.prs?.find((p) => p.number === number);

// Keys are `${repoId}#${number}`, so one repo's #7 is never another's.
const panel = createPanel({
  element: () => $('#pr-list-conversation'),
  foldable: false,
  context(key) {
    const [repoId, number] = key.split('#');
    return { base: `${repoBase(repoId)}/${number}`, repoId, taskId: rowOf(Number(number))?.taskId || null };
  },
  // A teammate's branch usually exists only on origin, so it is fetched before
  // the card is prefilled with it as the base.
  async spawn(seed, pr, { base, write }) {
    let fetched = { local: false, current: false };
    await write(async () => { fetched = await api('POST', `${base}/fetch-branch`); });
    close();
    // worktreeId '': cut from the PR branch, not from the open worktree.
    openSpawnedCard({ ...seed, worktreeId: '' }, pr, fetched.local);
    if (fetched.local && !fetched.current) {
      toast(`Couldn't update the local branch ${pr.headRefName} from origin. Check it before running the card.`, 'info');
    }
  },
});

function close() {
  $('#modal-prs').classList.add('hidden');
}

function openPrList(repoId = state.view.repoId) {
  if (!repoId || !pluginInstalled('github')) return;
  // Reopening the same workspace keeps the last list while it reloads.
  if (view.repoId !== repoId) {
    view.repoId = repoId;
    view.data = null;
    $('#pr-list-filter').value = '';
  }
  view.number = null;
  panel.clear();
  $('#pr-list-sub').textContent = state.repos.find((r) => r.id === repoId)?.name || '';
  $('#modal-prs').classList.remove('hidden');
  render();
  load();
  $('#pr-list-filter').focus();
}

async function load() {
  const seq = ++view.seq;
  view.loading = true;
  render();
  let data;
  try {
    data = await api('GET', repoBase(view.repoId));
  } catch (e) {
    data = { reason: 'error', message: e.message };
  }
  if (seq !== view.seq) return;
  view.data = data;
  view.loading = false;
  render();
}

function matching(prs) {
  const tokens = $('#pr-list-filter').value.trim().toLowerCase().split(/\s+/).filter(Boolean);
  return prs.filter((p) => {
    const text = `#${p.number} ${p.title} ${p.author} ${p.headRefName} ${p.baseRefName}`.toLowerCase();
    return tokens.every((t) => text.includes(t));
  });
}

function rowHtml(p) {
  const decision = DECISIONS[p.reviewDecision];
  const card = p.taskId ? state.tasks.get(p.taskId) : null;
  return `
    <li class="prl-row">
      <button class="prl-open" data-open="${esc(p.number)}">
        <span class="prl-title">${esc(p.title)} <span class="prl-num">#${esc(p.number)}</span></span>
        <span class="prl-meta">
          <span>@${esc(p.author)}</span>
          <span class="prl-branches">${esc(p.headRefName)} ${icon('arrow-right')} ${esc(p.baseRefName)}</span>
          <span title="${esc(p.updatedAt)}">${esc(p.updatedAt ? relativeTime(p.updatedAt) : '')}</span>
        </span>
      </button>
      <span class="prl-tags">
        ${p.isDraft ? '<span class="chip prr-tag">draft</span>' : ''}
        ${decision ? `<span class="chip prr-decision ${decision[1]}">${decision[0]}</span>` : ''}
        ${p.unresolved ? `<span class="chip pr-threads-chip" title="${esc(p.unresolved)} unresolved review comments">${icon('message-square')} ${esc(p.unresolved)}</span>` : ''}
        ${card ? `<button class="chip prl-card" data-card="${esc(card.id)}" title="${esc(`Open the card: ${card.title}`)}">${icon('kanban')} Card</button>` : ''}
      </span>
    </li>`;
}

function listHtml() {
  const d = view.data;
  if (!d) return `<li class="prr-empty">${icon('loader', { spin: true })} Loading pull requests…</li>`;
  if (d.reason) {
    return `<li class="prr-empty">${esc(REASONS[d.reason] || REASONS.error)}${d.message ? `<div class="prr-err">${esc(d.message)}</div>` : ''}</li>`;
  }
  if (!d.prs.length) return '<li class="prr-empty">No open pull requests.</li>';
  const rows = matching(d.prs);
  return rows.length ? rows.map(rowHtml).join('') : '<li class="prr-empty">No pull request matches the filter.</li>';
}

function render() {
  const detail = view.number !== null;
  $('#pr-list-main').classList.toggle('hidden', detail);
  $('#pr-list-back').classList.toggle('hidden', !detail);
  $('#pr-list-refresh').classList.toggle('hidden', detail); // the panel has its own
  $('#pr-list-refresh').disabled = view.loading;
  $('#pr-list-refresh').innerHTML = view.loading ? icon('loader', { spin: true }) : icon('rotate-cw');
  $('#pr-list-rows').innerHTML = listHtml();
}

function onClick(e) {
  const card = e.target.closest('[data-card]');
  if (card) {
    close();
    openDrawer(card.dataset.card);
    return;
  }
  const open = e.target.closest('[data-open]');
  if (!open) return;
  view.number = Number(open.dataset.open);
  render();
  panel.load(`${view.repoId}#${view.number}`);
}

// Load-time wiring. Called from app.js.
export function init() {
  panel.init();
  $('#workspace-prs').addEventListener('click', () => { closeWorkspaceMenu(); openPrList(); });
  $('#pr-list-close').addEventListener('click', close);
  $('#modal-prs').addEventListener('click', (e) => { if (e.target === $('#modal-prs')) close(); });
  $('#pr-list-refresh').addEventListener('click', load);
  $('#pr-list-back').addEventListener('click', () => {
    view.number = null;
    render();
    load(); // a reply or resolve may have changed the counts
  });
  $('#pr-list-filter').addEventListener('input', render);
  $('#pr-list-rows').addEventListener('click', onClick);
}

export { openPrList };
