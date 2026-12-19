/* Ployd — worktree workspaces. No build step: native ES module.
 *
 * A worktree workspace is a worktree the developer creates from Ployd and keeps
 * open as a place to work (docs/specs/worktree-workspaces.md). On the board it
 * is a *checkout scope* of the project, not a new kind of tab:
 *
 *   - the header's switcher picks "Repo root" or one of the repo's worktrees
 *     (and creates new ones);
 *   - in a worktree scope the board shows only that worktree's cards, the
 *     header actions (Terminal, Run, Reveal, IDE) act on its checkout, and a
 *     bar under the header carries its branch, its PR and its actions — Sync,
 *     Restack, Open/Merge PR, Stack a task, Remove.
 *
 * The scope itself lives in state.view.worktreeId and is switched only through
 * enterWorkspace(), like every other view change.
 */
import { api, esc, toast } from '../core/api.js';
import { $, icon, isLive, repoWorktrees, scopedWorktree, state, worktreeById } from '../core/state.js';
import { anchorMenu, menuArrowNav } from './desktop.js';
import { openTaskModalWith } from './task-modal.js';
import { aheadBehindHtml, enterWorkspace, refreshRepoWorktreesCard } from './workspaces.js';


// ---------- the stack ----------

// The worktree a card belongs to, if it still exists.
const worktreeOfTask = (t) => (t && t.worktreeId ? worktreeById(t.repoId, t.worktreeId) : null);

// The cards stacked on a worktree that have a branch to rebase — what Restack
// would move. Mirrors worktrees.stackOrder on the server closely enough to
// decide whether the button is worth showing.
function stackedCards(wt) {
  return [...state.tasks.values()].filter((t) => t.worktreeId === wt.id && t.useWorktree && t.branch && !t.archived);
}

// Whether a card belongs on the board in the current scope. The root scope
// shows every card, so nothing about the board changes until a worktree is open.
function taskInScope(t) {
  const wt = scopedWorktree();
  return !wt || t.worktreeId === wt.id;
}

// ---------- the workspace PR ----------

async function refreshWorktreePr(wt, force) {
  if (!force && state.worktreePrByWt.has(wt.id)) return;
  state.worktreePrByWt.set(wt.id, 'loading');
  let found = { pr: null, reason: 'error' };
  try { found = await api('GET', `/api/repos/${wt.repoId}/worktrees/${wt.id}/pr`); } catch { /* stays "no PR" */ }
  state.worktreePrByWt.set(wt.id, found);
  if (scopedWorktree()?.id === wt.id) renderWorktreeBar();
}

// Same look as a card's PR chip (features/pr.js), for the worktree branch.
function prChipHtml(wt) {
  const found = state.worktreePrByWt.get(wt.id);
  if (!found || found === 'loading') return '<span class="chip pr pr-muted" title="Looking up pull request…">PR …</span>';
  const pr = found.pr;
  if (!pr) return '<span class="chip pr pr-muted" title="Open PR pushes the branch and opens one">no PR</span>';
  const st = pr.isDraft && pr.state === 'open' ? 'draft' : (pr.state || 'open');
  return `<a class="chip pr pr-${esc(st)}" href="${esc(pr.url)}" target="_blank" rel="noopener" title="${esc(pr.title ? `${pr.title} — ${st}` : st)}">` +
    `<span class="pr-dot"></span>PR #${esc(pr.number)} · ${esc(st)}</a>`;
}

// ---------- header: the checkout switcher + the worktree bar ----------

// The worktree the bar last showed, so entering one re-reads its git status and
// PR once (both are cached, and a stale dirty dot or PR state would mislead).
let lastScoped = null;

function renderWorktreeScope() {
  const wt = scopedWorktree();
  if (wt && wt.id !== lastScoped) {
    refreshRepoWorktreesCard(state.view.repoId, true);
    refreshWorktreePr({ ...wt, repoId: state.view.repoId }, true);
  }
  lastScoped = wt ? wt.id : null;
  const label = $('#worktree-switcher-label');
  if (label) label.textContent = wt ? wt.name : 'Repo root';
  $('#worktree-switcher')?.classList.toggle('scoped', !!wt);
  renderWorktreeBar();
}

function renderWorktreeBar() {
  const bar = $('#worktree-bar');
  if (!bar) return;
  const wt = scopedWorktree();
  // Only over a board: the bar acts on what the board is showing.
  const onBoard = !$('#board').classList.contains('hidden');
  bar.classList.toggle('hidden', !wt || !onBoard);
  if (!wt) { bar.innerHTML = ''; return; }
  const ref = { ...wt, repoId: state.view.repoId };
  if (!wt.missing) refreshWorktreePr(ref);
  refreshRepoWorktreesCard(state.view.repoId);
  const live = (state.worktreesByRepo.get(state.view.repoId) || []);
  const info = Array.isArray(live) ? live.find((w) => w.path === wt.path) : null;
  const found = state.worktreePrByWt.get(wt.id);
  const pr = found && found !== 'loading' ? found.pr : null;
  const stack = stackedCards(wt);
  const busy = [...state.tasks.values()].some((t) => t.worktreeId === wt.id && isLive(t));
  bar.classList.toggle('missing', !!wt.missing);
  if (wt.missing) {
    // The checkout was deleted outside Ployd: nothing can run here, so the only
    // action left is to forget the worktree. Its cards stay on the board.
    bar.innerHTML = `
    <span class="worktree-bar-name" title="${esc(wt.path)}">${icon('triangle-alert')}<strong>${esc(wt.name)}</strong></span>
    <span class="worktree-bar-missing">The checkout no longer exists at <code>${esc(wt.path)}</code>. New tasks, runs, Sync and the PR actions are blocked until you remove it from Ployd.</span>
    <span class="worktree-bar-spacer"></span>
    <button class="btn ghost danger btn-collapsible" data-wt-action="remove" ${busy ? 'disabled' : ''} title="${busy ? 'Stop its running cards first' : `Forget this worktree; the branch ${esc(wt.branch)} and its cards stay`}">${icon('trash')}<span class="btn-label">Remove from Ployd</span></button>`;
    return;
  }
  bar.innerHTML = `
    <span class="worktree-bar-name" title="${esc(wt.path)}">${icon('git-fork')}<strong>${esc(wt.name)}</strong></span>
    <span class="worktree-bar-branches">
      <span class="chip">${icon('git-branch')} ${esc(wt.branch)}</span>
      ${wt.baseBranch ? `<span class="muted">into</span><span class="chip">${esc(wt.baseBranch)}</span>` : ''}
    </span>
    ${info ? `<span class="worktree-dot ${info.dirty ? 'dirty' : 'clean'}" title="${info.dirty ? `${info.files} uncommitted change${info.files === 1 ? '' : 's'}` : 'Clean'}"></span>${aheadBehindHtml(info.ahead, info.behind)}` : ''}
    ${prChipHtml(wt)}
    <span class="worktree-bar-spacer"></span>
    <button class="btn ghost btn-collapsible" data-wt-action="stack" title="New task on its own branch, stacked on ${esc(wt.branch)}; its PR targets ${esc(wt.branch)}">${icon('layers')}<span class="btn-label">Stack a task</span></button>
    <button class="btn ghost btn-collapsible" data-wt-action="sync" title="Fast-forward ${esc(wt.branch)} from origin, to bring in the stacked PRs merged on GitHub">${icon('refresh-cw')}<span class="btn-label">Sync</span></button>
    ${stack.length ? `<button class="btn ghost btn-collapsible" data-wt-action="restack" title="Rebase the ${stack.length} stacked card${stack.length === 1 ? '' : 's'} onto their parent branches">${icon('git-merge')}<span class="btn-label">Restack</span></button>` : ''}
    ${pr && pr.state === 'open'
    ? `<button class="btn ghost btn-collapsible" data-wt-action="merge-pr" title="Merge #${pr.number} into ${esc(wt.baseBranch || 'its base')}">${icon('git-merge')}<span class="btn-label">Merge PR</span></button>`
    : `<button class="btn ghost btn-collapsible" data-wt-action="open-pr" title="Push ${esc(wt.branch)} and open its pull request${wt.baseBranch ? ` into ${esc(wt.baseBranch)}` : ''}">${icon('git-pull-request')}<span class="btn-label">Open PR</span></button>`}
    <button class="btn ghost icon danger" data-wt-action="remove" ${busy ? 'disabled' : ''} title="${busy ? 'Stop its running cards first' : 'Remove this worktree (the branch stays)'}" aria-label="Remove this worktree">${icon('trash')}</button>`;
}

// ---------- the switcher menu ----------

function switcherMenuOpen() { return !$('#worktree-menu').classList.contains('hidden'); }

function openSwitcherMenu(focusFirst) {
  const repoId = state.view.repoId;
  if (!repoId) return;
  const current = scopedWorktree();
  const item = (attrs, iconName, label, hint, on) => `
    <button class="quick-menu-item${on ? ' active' : ''}" role="menuitemradio" aria-checked="${!!on}" ${attrs}>
      ${icon(iconName)}
      <span class="quick-menu-item-body">
        <span class="quick-menu-item-label">${esc(label)}</span>
        <span class="quick-menu-item-hint">${esc(hint)}</span>
      </span>
    </button>`;
  const cards = (wid) => [...state.tasks.values()].filter((t) => t.worktreeId === wid && !t.archived).length;
  const menu = $('#worktree-menu');
  menu.innerHTML = `
    <div class="quick-menu-title">Checkout</div>
    ${item('data-scope=""', 'folder', 'Repo root', 'Every card of this project', !current)}
    ${repoWorktrees(repoId).map((w) => item(`data-scope="${esc(w.id)}"`, w.missing ? 'triangle-alert' : 'git-fork', w.name,
    `${w.missing ? 'Checkout missing · ' : ''}${w.branch}${w.baseBranch ? ` into ${w.baseBranch}` : ''} · ${cards(w.id)} card${cards(w.id) === 1 ? '' : 's'}`, current?.id === w.id)).join('')}
    <div class="quick-menu-title quick-menu-sep">Worktrees</div>
    <button class="quick-menu-item" role="menuitem" data-scope-new>
      ${icon('plus')}
      <span class="quick-menu-item-body">
        <span class="quick-menu-item-label">New worktree…</span>
        <span class="quick-menu-item-hint">A branch in its own checkout, to work on with cards and terminals</span>
      </span>
    </button>`;
  menu.classList.remove('hidden');
  anchorMenu(menu, $('#worktree-switcher'));
  $('#worktree-switcher').setAttribute('aria-expanded', 'true');
  if (focusFirst) menu.querySelector('.quick-menu-item')?.focus();
}

function closeSwitcherMenu(refocus) {
  if (!switcherMenuOpen()) return;
  $('#worktree-menu').classList.add('hidden');
  $('#worktree-switcher').setAttribute('aria-expanded', 'false');
  if (refocus) $('#worktree-switcher').focus();
}

// ---------- the "New worktree" dialog ----------

let creatingFor = null; // repoId while the dialog is open
let wtMode = 'new'; // 'new' | 'existing'
let candidateSeq = 0; // only the latest branch listing fills the picker

function setWorktreeMode(mode) {
  wtMode = mode;
  for (const b of document.querySelectorAll('[data-wt-mode]')) {
    const on = b.dataset.wtMode === mode;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', String(on));
  }
  $('#worktree-new-fields').classList.toggle('hidden', mode !== 'new');
  $('#worktree-existing-fields').classList.toggle('hidden', mode !== 'existing');
  if (mode === 'existing') {
    if (!$('#worktree-existing').options.length) loadCandidates(creatingFor, false);
    $('#worktree-existing').focus();
  } else $('#worktree-branch').focus();
}

// What picking a branch will do, said before the click.
const WHERE_TEXT = {
  root: 'checked out in the repo root',
  workspace: 'already a worktree here',
  card: "a card's own worktree",
  worktree: 'open in another worktree',
};

function syncExistingHint() {
  const opt = $('#worktree-existing').selectedOptions[0];
  const hint = $('#worktree-existing-hint');
  if (!opt || !opt.value) { hint.textContent = 'A branch you already work on, here or on origin.'; return; }
  const kind = opt.dataset.kind;
  hint.textContent = kind === 'remote' ? `Only on origin. Ployd creates a local ${opt.value} that tracks it.`
    : kind === 'worktree' ? `Already checked out at ${opt.dataset.path}. Ployd uses that checkout as it is, and Remove only forgets it.`
      : 'Opens in a new checkout. Your commits on it are kept as they are.';
}

async function loadCandidates(repoId, fetch) {
  const seq = ++candidateSeq;
  const select = $('#worktree-existing');
  const btn = $('#worktree-fetch');
  if (fetch) btn.disabled = true;
  if (!select.options.length) { select.innerHTML = '<option value="">Loading…</option>'; select.disabled = true; }
  let data = { local: [], remote: [], fetchError: null };
  try { data = await api('GET', `/api/repos/${repoId}/worktree-branches${fetch ? '?fetch=1' : ''}`); } catch (e) { toast(e.message); }
  if (seq !== candidateSeq || creatingFor !== repoId) return;
  btn.disabled = false;
  if (data.fetchError) toast(`Fetch failed: ${data.fetchError}`);
  const keep = select.value;
  const localOpts = data.local.map((b) => {
    const blocked = b.where === 'root' || b.where === 'workspace' || b.where === 'card';
    const note = b.where ? ` (${WHERE_TEXT[b.where]})` : '';
    return `<option value="${esc(b.name)}" data-kind="${b.where === 'worktree' ? 'worktree' : 'local'}" data-path="${esc(b.path || '')}"${blocked ? ' disabled' : ''}>${esc(b.name)}${esc(note)}</option>`;
  }).join('');
  const remoteOpts = data.remote.map((b) => `<option value="${esc(b)}" data-kind="remote">${esc(b)}</option>`).join('');
  select.innerHTML = (localOpts ? `<optgroup label="Local branches">${localOpts}</optgroup>` : '')
    + (remoteOpts ? `<optgroup label="Only on origin">${remoteOpts}</optgroup>` : '')
    || '<option value="">No branches found</option>';
  const usable = [...select.options].filter((o) => o.value && !o.disabled);
  select.value = usable.some((o) => o.value === keep) ? keep : (usable[0]?.value || '');
  select.disabled = !usable.length;
  syncExistingHint();
}

async function openNewWorktreeModal(repoId = state.view.repoId) {
  const repo = state.repos.find((r) => r.id === repoId);
  if (!repo) { toast('Open a project first'); return; }
  creatingFor = repoId;
  $('#worktree-modal-repo').textContent = repo.name;
  $('#worktree-branch').value = '';
  $('#worktree-name').value = '';
  $('#worktree-existing').innerHTML = '';
  const selects = [$('#worktree-base'), $('#worktree-target')];
  for (const sel of selects) { sel.innerHTML = '<option value="">Loading…</option>'; sel.disabled = true; }
  $('#modal-worktree').classList.remove('hidden');
  setWorktreeMode('new');
  let current = null, branches = [];
  try { ({ current, branches } = await api('GET', `/api/repos/${repoId}/branches`)); } catch { /* empty list */ }
  if (creatingFor !== repoId) return;
  const preferred = repo.settings?.baseBranch && branches.includes(repo.settings.baseBranch) ? repo.settings.baseBranch : current;
  const html = branches.map((b) => `<option value="${esc(b)}"${b === preferred ? ' selected' : ''}>${esc(b)}${b === current ? ' (current)' : ''}</option>`).join('')
    || '<option value="">(current HEAD)</option>';
  for (const sel of selects) { sel.innerHTML = html; sel.disabled = false; }
}

function closeNewWorktreeModal() {
  creatingFor = null;
  $('#modal-worktree').classList.add('hidden');
}

async function createWorktree() {
  const repoId = creatingFor;
  if (!repoId) return;
  const existing = wtMode === 'existing';
  const branch = existing ? $('#worktree-existing').value : $('#worktree-branch').value.trim();
  if (!branch) {
    toast(existing ? 'Pick a branch' : 'Name the branch');
    (existing ? $('#worktree-existing') : $('#worktree-branch')).focus();
    return;
  }
  const btn = $('#worktree-create');
  btn.disabled = true;
  try {
    const wt = await api('POST', `/api/repos/${repoId}/worktrees`, {
      branch,
      name: $('#worktree-name').value.trim(),
      base: (existing ? $('#worktree-target') : $('#worktree-base')).value || undefined,
    });
    // The `repos` broadcast carries the record too, but the scope needs it now.
    const repo = state.repos.find((r) => r.id === repoId);
    if (repo && !(repo.worktrees || []).some((w) => w.id === wt.id)) repo.worktrees = [...(repo.worktrees || []), wt];
    closeNewWorktreeModal();
    refreshRepoWorktreesCard(repoId, true);
    enterWorkspace(repoId, wt.id);
    toast(wt.adopted ? `Using the existing checkout of ${wt.branch}` : `Worktree ready on ${wt.branch}`, 'info');
  } catch (e) {
    toast(e.message);
  } finally {
    btn.disabled = false;
  }
}

// ---------- actions ----------

// New task stacked on a branch: its own worktree cut from `baseBranch`, and its
// PR targets that branch. From the bar it is the worktree branch; from a card's
// menu, that card's branch (which is how a stack grows deeper).
function openStackedTask(repoId, worktreeId, baseBranch) {
  openTaskModalWith({ repoId, worktreeId: worktreeId || null, useWorktree: true, baseBranch });
}

function summarizeRestack(results) {
  if (!results.length) return { msg: 'Nothing to restack', type: 'info' };
  const count = (s) => results.filter((r) => r.status === s);
  const conflicts = count('conflict');
  const parts = [];
  if (count('rebased').length) parts.push(`${count('rebased').length} rebased`);
  if (count('up-to-date').length) parts.push(`${count('up-to-date').length} up to date`);
  if (count('skipped').length) parts.push(`${count('skipped').length} skipped`);
  if (conflicts.length) parts.push(`conflict in ${conflicts.map((r) => `"${r.title}"`).join(', ')}`);
  const failedPush = results.filter((r) => r.pushed === false);
  if (failedPush.length) parts.push(`push failed for ${failedPush.map((r) => `"${r.title}"`).join(', ')}`);
  return { msg: `Restack: ${parts.join(', ')}`, type: conflicts.length || failedPush.length ? 'error' : 'info' };
}

async function runAction(action, btn) {
  const wt = scopedWorktree();
  const repoId = state.view.repoId;
  if (!wt || !repoId) return;
  const base = `/api/repos/${repoId}/worktrees/${wt.id}`;
  if (action !== 'remove' && wt.missing) { toast(`The checkout of "${wt.name}" no longer exists. Remove the worktree from Ployd.`); return; }
  if (action === 'stack') { openStackedTask(repoId, wt.id, wt.branch); return; }
  if (action === 'remove') {
    const ask = wt.missing
      ? `Remove "${wt.name}" from Ployd?\n${wt.path}\n\nIts checkout is already gone. The branch ${wt.branch} stays. Its cards stay on the board.`
      : wt.adopted
      ? `Stop using "${wt.name}" in Ployd?\n${wt.path}\n\nPloyd did not create this checkout, so it stays on disk as it is. Its cards stay on the board.`
      : `Remove the worktree "${wt.name}"?\n${wt.path}\n\nThe branch ${wt.branch} stays. Its cards stay on the board.`;
    if (!confirm(ask)) return;
    try {
      await api('DELETE', base);
    } catch (e) {
      if (e.status !== 409 || !/uncommitted/i.test(e.message)) { toast(e.message); return; }
      if (!confirm(`"${wt.name}" has uncommitted changes.\n\nRemove it anyway? This discards those changes.`)) return;
      try { await api('DELETE', base, { force: true }); } catch (e2) { toast(e2.message); return; }
    }
    state.worktreePrByWt.delete(wt.id);
    refreshRepoWorktreesCard(repoId, true);
    enterWorkspace(repoId, null);
    toast(wt.adopted ? `Ployd no longer tracks ${wt.name}; the checkout is untouched` : `Removed the worktree; ${wt.branch} is still there`, 'info');
    return;
  }
  if (btn) btn.disabled = true;
  try {
    if (action === 'sync') {
      const { status } = await api('POST', `${base}/sync`);
      toast(status === 'missing' ? `${wt.branch} is not on origin yet; nothing to sync`
        : status === 'updated' ? `Synced ${wt.branch} from origin` : `${wt.branch} is up to date`, 'info');
      refreshRepoWorktreesCard(repoId, true);
    } else if (action === 'restack') {
      const { results } = await api('POST', `${base}/restack`);
      const { msg, type } = summarizeRestack(results);
      toast(msg, type);
    } else if (action === 'open-pr') {
      const { url } = await api('POST', `${base}/pr`);
      toast(url ? `Opened ${url}` : 'Pull request opened', 'info');
      refreshWorktreePr({ ...wt, repoId }, true);
    } else if (action === 'merge-pr') {
      const found = state.worktreePrByWt.get(wt.id);
      const number = found && found.pr ? `#${found.pr.number}` : 'the pull request';
      if (!confirm(`Merge ${number} into ${wt.baseBranch || 'its base'}?`)) return;
      await api('POST', `${base}/pr/merge`);
      toast(`Merged ${number}`, 'info');
      refreshWorktreePr({ ...wt, repoId }, true);
    }
  } catch (e) {
    toast(e.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

// ⌘K entries: one per worktree of the open project, plus "New Worktree".
function worktreeCommands() {
  const repoId = state.view.mode === 'workspace' ? state.view.repoId : null;
  if (!repoId) return [];
  const current = scopedWorktree();
  return [
    { label: 'New Worktree', hint: 'A branch in its own checkout, to work on with cards and terminals', icon: 'git-fork', run: () => openNewWorktreeModal(repoId) },
    ...(current ? [{ label: 'Switch to Repo Root', hint: 'Every card of this project', icon: 'folder', run: () => enterWorkspace(repoId, null) }] : []),
    ...repoWorktrees(repoId).filter((w) => w.id !== current?.id).map((w) => ({
      label: `Switch to Worktree ${w.name}`, hint: w.branch, icon: 'git-fork', run: () => enterWorkspace(repoId, w.id),
    })),
  ];
}

// Load-time wiring. Called from app.js in the original source order.
export function init() {
  $('#worktree-switcher').addEventListener('click', (e) => {
    e.stopPropagation();
    switcherMenuOpen() ? closeSwitcherMenu() : openSwitcherMenu();
  });
  $('#worktree-switcher').addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' || switcherMenuOpen()) return;
    e.preventDefault();
    openSwitcherMenu(true);
  });
  $('#worktree-menu').addEventListener('click', (e) => {
    e.stopPropagation();
    if (e.target.closest('[data-scope-new]')) { closeSwitcherMenu(); openNewWorktreeModal(); return; }
    const pick = e.target.closest('[data-scope]');
    if (!pick) return;
    closeSwitcherMenu();
    enterWorkspace(state.view.repoId, pick.dataset.scope || null);
  });
  $('#worktree-menu').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); closeSwitcherMenu(true); return; }
    menuArrowNav($('#worktree-menu'), e);
  });
  document.addEventListener('click', (e) => {
    if (switcherMenuOpen() && !e.target.closest('#worktree-menu')) closeSwitcherMenu();
  });

  $('#worktree-bar').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-wt-action]');
    if (btn) runAction(btn.dataset.wtAction, btn);
  });

  $('#worktree-cancel').addEventListener('click', closeNewWorktreeModal);
  for (const b of document.querySelectorAll('[data-wt-mode]')) b.addEventListener('click', () => setWorktreeMode(b.dataset.wtMode));
  $('#worktree-existing').addEventListener('change', syncExistingHint);
  $('#worktree-fetch').addEventListener('click', () => { if (creatingFor) loadCandidates(creatingFor, true); });
  $('#worktree-create').addEventListener('click', createWorktree);
  $('#modal-worktree').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); createWorktree(); }
    if (e.key === 'Escape') { e.preventDefault(); closeNewWorktreeModal(); }
  });
}

export {
  closeSwitcherMenu, openNewWorktreeModal, openStackedTask, refreshWorktreePr, renderWorktreeBar,
  renderWorktreeScope, stackedCards, summarizeRestack, taskInScope, worktreeCommands, worktreeOfTask,
};
