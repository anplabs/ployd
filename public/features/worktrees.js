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
import { $, icon, isLive, repoWorktrees, scopedWorktree, state, withOrder, worktreeById } from '../core/state.js';
import { anchorMenu, menuArrowNav } from './desktop.js';
import { openTaskModalWith } from './task-modal.js';
import { aheadBehindHtml, enterWorkspace, refreshRepoWorktreesCard, renderView, trackWorktreeRemoval } from './workspaces.js';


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

// Saves a new order of a project's worktrees, dragged in the sidebar. Shown at
// once; the server's `repos` broadcast confirms it, and a refusal undoes it.
async function reorderWorktrees(repoId, order) {
  const repo = state.repos.find((r) => r.id === repoId);
  if (!repo?.worktrees) return;
  const before = repo.worktrees;
  repo.worktrees = withOrder(before, order);
  try {
    await api('POST', `/api/repos/${repoId}/worktrees/reorder`, { order });
  } catch (e) {
    repo.worktrees = before;
    toast(e.message || 'Could not reorder worktrees');
    renderView();
  }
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
  // While it is being removed every action is off: they all act on a checkout
  // that is about to disappear, and the trash button turns into the spinner.
  const removing = state.removingWorktrees.has(wt.path);
  bar.classList.toggle('removing', removing);
  bar.classList.toggle('missing', !!wt.missing);
  if (wt.missing) {
    // The checkout was deleted outside Ployd: nothing can run here, so the only
    // action left is to forget the worktree. Its cards stay on the board.
    bar.innerHTML = `
    <span class="worktree-bar-name" title="${esc(wt.path)}">${icon('triangle-alert')}<strong>${esc(wt.name)}</strong></span>
    <span class="worktree-bar-missing">The checkout no longer exists at <code>${esc(wt.path)}</code>. New tasks, runs, Sync and the PR actions are blocked until you remove it from Ployd.</span>
    <span class="worktree-bar-spacer"></span>
    ${removing
    ? '<button class="btn ghost danger" disabled aria-busy="true"><span class="spinner"></span>Removing…</button>'
    : `<button class="btn ghost danger btn-collapsible" data-wt-action="remove" ${busy ? 'disabled' : ''} title="${busy ? 'Stop its running cards first' : `Forget this worktree; the branch ${esc(wt.branch)} and its cards stay`}">${icon('trash')}<span class="btn-label">Remove from Ployd</span></button>`}`;
    return;
  }
  bar.innerHTML = `
    <span class="worktree-bar-name" title="${esc(wt.path)}">${icon('git-fork')}<strong>${esc(wt.name)}</strong></span>
    <button class="btn ghost icon" data-wt-action="rename" title="Rename this worktree (the branch keeps its name)" aria-label="Rename this worktree">${icon('pencil')}</button>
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
    ${removing
    ? `<button class="btn ghost danger" disabled aria-busy="true"><span class="spinner"></span>${wt.adopted ? 'Forgetting…' : 'Removing…'}</button>`
    : `<button class="btn ghost icon danger" data-wt-action="remove" ${busy ? 'disabled' : ''} title="${busy ? 'Stop its running cards first' : 'Remove this worktree (the branch stays)'}" aria-label="Remove this worktree">${icon('trash')}</button>`}`;
  if (removing) for (const b of bar.querySelectorAll('[data-wt-action]')) b.disabled = true;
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
let prSeq = 0; // only the latest open-PR lookup moves "Pull request into"

// The existing-branch picker: a text box that filters the branch list as you
// type. `candidates` is the last listing ({ name, kind, path, blocked, note }),
// `picked` the branch the dialog will open (empty until one is chosen).
const combo = { candidates: [], loaded: false, loading: false, picked: '', matches: [], active: -1 };

const DEFAULT_TARGET_HINT = "Where the worktree's pull request goes. When the branch already has an open PR, its base is picked for you.";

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
    if (!combo.loaded && !combo.loading) loadCandidates(creatingFor, false);
    $('#worktree-existing').focus();
  } else {
    closeBranchList();
    $('#worktree-branch').focus();
  }
}

// What picking a branch will do, said before the click.
const WHERE_TEXT = {
  root: 'checked out in the repo root',
  workspace: 'already a worktree here',
  card: "a card's own worktree",
  worktree: 'open in another worktree',
};

function pickedCandidate() {
  return combo.candidates.find((c) => c.name === combo.picked) || null;
}

function syncExistingHint() {
  const c = pickedCandidate();
  const hint = $('#worktree-existing-hint');
  if (!c) { hint.textContent = 'A branch you already work on, here or on origin. Type any part of its name.'; return; }
  hint.textContent = c.kind === 'remote' ? `Only on origin. Ployd creates a local ${c.name} that tracks it.`
    : c.kind === 'worktree' ? `Already checked out at ${c.path}. Ployd uses that checkout as it is, and Remove only forgets it.`
      : 'Opens in a new checkout. Your commits on it are kept as they are.';
}

// Every word of the query must appear in the name, in any order, ignoring case
// ("billing fix" finds feat/fix-billing). Exact and prefix hits sort first;
// otherwise the listing's own order (local before origin) is kept.
function branchMatches(query) {
  const q = query.trim().toLowerCase();
  if (!q) return combo.candidates.slice();
  const words = q.split(/\s+/);
  const rank = (name) => {
    const n = name.toLowerCase();
    if (n === q) return 0;
    if (n.startsWith(q) || n.split('/').pop().startsWith(q)) return 1;
    return n.includes(q) ? 2 : 3;
  };
  return combo.candidates
    .map((c, i) => ({ c, i, n: c.name.toLowerCase() }))
    .filter(({ n }) => words.every((w) => n.includes(w)))
    .sort((a, b) => rank(a.c.name) - rank(b.c.name) || a.i - b.i)
    .map(({ c }) => c);
}

// The name with every typed word marked, escaped piece by piece.
function highlightName(name, query) {
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return esc(name);
  const lower = name.toLowerCase();
  const hit = new Array(name.length).fill(false);
  for (const w of words) {
    for (let at = lower.indexOf(w); at !== -1; at = lower.indexOf(w, at + 1)) hit.fill(true, at, at + w.length);
  }
  let out = '';
  for (let i = 0; i < name.length;) {
    let j = i;
    while (j < name.length && hit[j] === hit[i]) j++;
    out += hit[i] ? `<mark>${esc(name.slice(i, j))}</mark>` : esc(name.slice(i, j));
    i = j;
  }
  return out;
}

const MAX_BRANCH_ROWS = 200;

function renderBranchList() {
  const list = $('#worktree-existing-list');
  const input = $('#worktree-existing');
  const query = input.value;
  if (combo.loading && !combo.candidates.length) {
    list.innerHTML = '<span class="branch-combo-empty">Loading branches…</span>';
    input.removeAttribute('aria-activedescendant');
    return;
  }
  combo.matches = branchMatches(query).slice(0, MAX_BRANCH_ROWS);
  if (combo.active >= combo.matches.length || (combo.active >= 0 && combo.matches[combo.active].blocked)) combo.active = -1;
  if (combo.active < 0) combo.active = combo.matches.findIndex((c) => !c.blocked);
  if (!combo.matches.length) {
    list.innerHTML = `<span class="branch-combo-empty">${combo.candidates.length ? 'No branch matches. Fetch if it is new on origin.' : 'No branches found'}</span>`;
    input.removeAttribute('aria-activedescendant');
    return;
  }
  let group = '';
  list.innerHTML = combo.matches.map((c, i) => {
    const g = c.kind === 'remote' ? 'Only on origin' : 'Local branches';
    const head = g !== group ? `<span class="branch-combo-group" role="presentation">${g}</span>` : '';
    group = g;
    const cls = ['branch-combo-option', i === combo.active ? 'active' : '', c.name === combo.picked ? 'selected' : ''].filter(Boolean).join(' ');
    return `${head}<span class="${cls}" role="option" id="wt-branch-opt-${i}" data-index="${i}"
      aria-selected="${c.name === combo.picked}"${c.blocked ? ' aria-disabled="true"' : ''} title="${esc(c.name)}">
      <span class="branch-combo-name">${highlightName(c.name, query)}</span>
      ${c.note ? `<span class="branch-combo-note">${esc(c.note)}</span>` : ''}
    </span>`;
  }).join('');
  if (combo.active >= 0) {
    input.setAttribute('aria-activedescendant', `wt-branch-opt-${combo.active}`);
    list.querySelector(`#wt-branch-opt-${combo.active}`)?.scrollIntoView({ block: 'nearest' });
  } else input.removeAttribute('aria-activedescendant');
}

const branchListOpen = () => !$('#worktree-existing-list').classList.contains('hidden');

function openBranchList() {
  $('#worktree-existing-list').classList.remove('hidden');
  $('#worktree-existing').setAttribute('aria-expanded', 'true');
  renderBranchList();
}

function closeBranchList() {
  $('#worktree-existing-list').classList.add('hidden');
  const input = $('#worktree-existing');
  input.setAttribute('aria-expanded', 'false');
  input.removeAttribute('aria-activedescendant');
  // Leaving the box puts the picked name back, so what it shows is what opens.
  if (combo.picked) input.value = combo.picked;
}

function moveActive(step) {
  const n = combo.matches.length;
  if (!n) return;
  let i = combo.active;
  for (let k = 0; k < n; k++) {
    i = (i + step + n) % n;
    if (!combo.matches[i].blocked) { combo.active = i; break; }
  }
  renderBranchList();
}

function pickBranch(c) {
  if (!c || c.blocked) return;
  const changed = combo.picked !== c.name;
  combo.picked = c.name;
  $('#worktree-existing').value = c.name;
  closeBranchList();
  syncExistingHint();
  if (changed) followOpenPr(creatingFor, c.name);
}

// Picking a branch that already has an open pull request points "Pull request
// into" at that PR's base, so the worktree opens on the PR as it is.
async function followOpenPr(repoId, branch) {
  const seq = ++prSeq;
  const hint = $('#worktree-target-hint');
  hint.textContent = `Looking for an open pull request on ${branch}…`;
  let pr = null;
  try { ({ pr } = await api('GET', `/api/repos/${repoId}/branch-pr?branch=${encodeURIComponent(branch)}`)); } catch { /* no gh, no answer */ }
  if (seq !== prSeq || creatingFor !== repoId || combo.picked !== branch) return;
  const target = $('#worktree-target');
  if (!pr) {
    hint.textContent = `${branch} has no open pull request. Its PR will go into the branch picked here.`;
    return;
  }
  if ([...target.options].some((o) => o.value === pr.base)) {
    target.value = pr.base;
    hint.textContent = `PR #${pr.number} already merges ${branch} into ${pr.base}, so that is picked.`;
  } else {
    hint.textContent = `PR #${pr.number} merges ${branch} into ${pr.base}, which is not a local branch here. Fetch or check it out to target it.`;
  }
}

async function loadCandidates(repoId, fetch) {
  const seq = ++candidateSeq;
  const btn = $('#worktree-fetch');
  if (fetch) btn.disabled = true;
  combo.loading = true;
  if (branchListOpen()) renderBranchList();
  let data = { local: [], remote: [], fetchError: null };
  try { data = await api('GET', `/api/repos/${repoId}/worktree-branches${fetch ? '?fetch=1' : ''}`); } catch (e) { toast(e.message); }
  if (seq !== candidateSeq || creatingFor !== repoId) return;
  btn.disabled = false;
  combo.loading = false;
  combo.loaded = true;
  if (data.fetchError) toast(`Fetch failed: ${data.fetchError}`);
  combo.candidates = [
    ...data.local.map((b) => ({
      name: b.name,
      kind: b.where === 'worktree' ? 'worktree' : 'local',
      path: b.path || '',
      blocked: b.where === 'root' || b.where === 'workspace' || b.where === 'card',
      note: b.where ? WHERE_TEXT[b.where] : '',
    })),
    ...data.remote.map((name) => ({ name, kind: 'remote', path: '', blocked: false, note: '' })),
  ];
  const still = pickedCandidate();
  if (!still || still.blocked) combo.picked = '';
  if (branchListOpen()) renderBranchList();
  syncExistingHint();
}

function onBranchKeydown(e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    e.preventDefault();
    if (!branchListOpen()) openBranchList();
    else moveActive(e.key === 'ArrowDown' ? 1 : -1);
    return;
  }
  if (e.key === 'Enter') {
    // Enter picks the highlighted branch; with one already picked and the list
    // closed it falls through to the dialog (Create).
    if (branchListOpen() && combo.matches[combo.active]) {
      e.preventDefault();
      e.stopPropagation();
      pickBranch(combo.matches[combo.active]);
    }
    return;
  }
  if (e.key === 'Escape' && branchListOpen()) {
    e.preventDefault();
    e.stopPropagation();
    closeBranchList();
    return;
  }
  if (e.key === 'Tab') closeBranchList();
}

async function openNewWorktreeModal(repoId = state.view.repoId) {
  const repo = state.repos.find((r) => r.id === repoId);
  if (!repo) { toast('Open a project first'); return; }
  creatingFor = repoId;
  $('#worktree-modal-repo').textContent = repo.name;
  $('#worktree-branch').value = '';
  $('#worktree-name').value = '';
  Object.assign(combo, { candidates: [], loaded: false, loading: false, picked: '', matches: [], active: -1 });
  $('#worktree-existing').value = '';
  closeBranchList();
  syncExistingHint();
  $('#worktree-target-hint').textContent = DEFAULT_TARGET_HINT;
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
  closeBranchList();
  $('#modal-worktree').classList.add('hidden');
}

async function createWorktree() {
  const repoId = creatingFor;
  if (!repoId) return;
  const existing = wtMode === 'existing';
  if (existing && !combo.picked) {
    // A name typed in full counts as picked, even without choosing it from the list.
    const typed = combo.candidates.find((c) => c.name === $('#worktree-existing').value.trim() && !c.blocked);
    if (typed) pickBranch(typed);
  }
  const branch = existing ? combo.picked : $('#worktree-branch').value.trim();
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

// ---------- renaming ----------

// The name is only Ployd's label: the branch and the checkout folder keep
// theirs. A dialog rather than a text box in the sidebar row, because the rail
// is rebuilt on every SSE tick and would drop what is being typed.
let renaming = null; // { repoId, id } while the dialog is open

function openRenameWorktree(repoId, worktreeId) {
  const wt = worktreeById(repoId, worktreeId);
  if (!wt) return;
  renaming = { repoId, id: wt.id };
  const input = $('#worktree-rename-name');
  input.value = wt.name;
  input.placeholder = wt.branch;
  $('#worktree-rename-branch').textContent = wt.branch;
  $('#modal-worktree-rename').classList.remove('hidden');
  input.focus();
  input.select();
}

function closeRenameWorktree() {
  renaming = null;
  $('#modal-worktree-rename').classList.add('hidden');
}

async function saveWorktreeName() {
  if (!renaming) return;
  const { repoId, id } = renaming;
  const btn = $('#worktree-rename-save');
  if (btn.disabled) return;
  btn.disabled = true;
  try {
    // The `repos` broadcast redraws every surface that shows the name.
    await api('PATCH', `/api/repos/${repoId}/worktrees/${id}`, { name: $('#worktree-rename-name').value.trim() });
    if (renaming?.id === id) closeRenameWorktree();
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
  if (action === 'rename') { openRenameWorktree(repoId, wt.id); return; }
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
    if (state.removingWorktrees.has(wt.path)) return;
    const removeOnce = (body) => trackWorktreeRemoval(wt.path,
      wt.adopted ? `Forgetting ${wt.name}…` : `Removing the worktree ${wt.name}…`, () => api('DELETE', base, body));
    try {
      await removeOnce();
    } catch (e) {
      if (e.status !== 409 || !/uncommitted/i.test(e.message)) { toast(e.message); return; }
      if (!confirm(`"${wt.name}" has uncommitted changes.\n\nRemove it anyway? This discards those changes.`)) return;
      try { await removeOnce({ force: true }); } catch (e2) { toast(e2.message); return; }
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
    ...(current ? [{ label: 'Rename Worktree', hint: current.name, icon: 'pencil', run: () => openRenameWorktree(repoId, current.id) }] : []),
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
  const branchInput = $('#worktree-existing');
  branchInput.addEventListener('focus', () => { if (!branchListOpen()) openBranchList(); });
  branchInput.addEventListener('click', () => { if (!branchListOpen()) openBranchList(); });
  branchInput.addEventListener('input', () => {
    // Editing the text un-picks the branch until another one is chosen.
    if (combo.picked && branchInput.value !== combo.picked) {
      combo.picked = '';
      syncExistingHint();
      $('#worktree-target-hint').textContent = DEFAULT_TARGET_HINT;
    }
    combo.active = -1;
    if (!branchListOpen()) openBranchList(); else renderBranchList();
  });
  branchInput.addEventListener('keydown', onBranchKeydown);
  branchInput.addEventListener('blur', () => setTimeout(() => {
    if (document.activeElement !== branchInput) closeBranchList();
  }, 0));
  // mousedown, not click: the list sits inside the field's <label>, and keeping
  // focus in the box stops the blur from closing the list under the pointer.
  $('#worktree-existing-list').addEventListener('mousedown', (e) => {
    e.preventDefault();
    const opt = e.target.closest('[data-index]');
    if (opt) pickBranch(combo.matches[Number(opt.dataset.index)]);
  });
  $('#worktree-existing-list').addEventListener('click', (e) => e.preventDefault());
  $('#worktree-fetch').addEventListener('click', () => { if (creatingFor) loadCandidates(creatingFor, true); });
  $('#worktree-create').addEventListener('click', createWorktree);
  $('#modal-worktree').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT') { e.preventDefault(); createWorktree(); }
    if (e.key === 'Escape') { e.preventDefault(); closeNewWorktreeModal(); }
  });

  $('#worktree-rename-cancel').addEventListener('click', closeRenameWorktree);
  $('#worktree-rename-save').addEventListener('click', saveWorktreeName);
  $('#modal-worktree-rename').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.tagName === 'INPUT' && !e.isComposing) { e.preventDefault(); saveWorktreeName(); }
    if (e.key === 'Escape' && !e.isComposing) { e.preventDefault(); e.stopPropagation(); closeRenameWorktree(); }
  });
}

export {
  closeSwitcherMenu, openNewWorktreeModal, openRenameWorktree, openStackedTask, refreshWorktreePr, renderWorktreeBar,
  renderWorktreeScope, reorderWorktrees, stackedCards, summarizeRestack, taskInScope, worktreeCommands, worktreeOfTask,
};
