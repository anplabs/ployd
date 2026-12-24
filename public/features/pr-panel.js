/* Ployd — GitHub plugin: the pull request panel. No build step: native ES
 * module.
 *
 * Owns #pr-panel, docked to the right of the work area: every pull request of
 * the project in front (its board, or the project a terminal tab belongs to),
 * the filters over them (features/pr-filters.js says what each one means), and
 * one PR's conversation, which is the same panel the card drawer uses
 * (features/pr-review.js). It sits next to the board rather than over it, so a
 * review can be read and answered while cards move.
 *
 * Entry points are the workspace header's "PRs" button and ⌘K. Open or closed,
 * the width and each project's filters are device-local (localStorage).
 *
 * Titles, logins, labels and branch names are other people's text: all of it
 * goes through esc().
 */
import { api, esc, relativeTime, toast } from '../core/api.js';
import { $, icon, scopedWorktree, state } from '../core/state.js';
import { anchorMenu, menuArrowNav } from './desktop.js';
import { openDrawer } from './drawer.js';
import { EMPTY, SORTS, applyFilters, facets, isCheckoutPr, isFiltered, quickFilters } from './pr-filters.js';
import { DECISIONS, PR_REASONS, checksHtml, createPanel, labelHtml, openSpawnedCard } from './pr-review.js';
import { pluginInstalled } from './settings.js';
import { activePane, activeTabKey } from './tabs.js';
import { allSessions, fitTerminal } from './terminal.js';

const PREFS_KEY = 'ployd.prPanel';     // { open, width }
const FILTERS_KEY = 'ployd.prFilters'; // repoId -> { quick, labels, author, sort }
const STALE_MS = 90000;
const MIN_WIDTH = 320;
const NARROW = '(max-width: 1100px)';  // the panel floats over the board below this (styles.css)

function readJson(key) {
  try { return JSON.parse(localStorage.getItem(key)) || {}; } catch { return {}; }
}
function writeJson(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable — non-fatal */ }
}

let prefs = {};
const view = {
  open: false,
  repoId: null,
  branch: '',         // of the checkout in front: its PR leads the list
  listState: 'open',  // open | closed
  filters: { ...EMPTY },
  number: null,       // the PR whose conversation is open; null = the list
};
const lists = new Map();      // `${repoId}:${listState}` -> { data, at, loading, error }
const openNumbers = new Map(); // repoId -> the PR left open there

const repoBase = (repoId) => `/api/repos/${encodeURIComponent(repoId)}/prs`;
const listKey = () => `${view.repoId}:${view.listState}`;
const current = () => lists.get(listKey()) || {};
const rowOf = (repoId, number) => ['open', 'closed']
  .flatMap((s) => lists.get(`${repoId}:${s}`)?.data?.prs || [])
  .find((p) => p.number === number);

// ---------- what is in front ----------

// The project and branch the panel follows. null on Home.
function inFront() {
  const pane = activePane();
  if (pane === 'session') {
    const s = allSessions().find((x) => `session:${x.id}` === activeTabKey());
    if (!s) return null;
    const repo = state.repos.find((r) => r.id === s.repoId);
    if (!repo) return null;
    const wt = (repo.worktrees || []).find((w) => w.path === s.cwd);
    const task = [...state.tasks.values()].find((t) => t.worktreePath === s.cwd);
    return { repoId: repo.id, branch: wt?.branch || task?.branch || rootBranch(repo.id) };
  }
  if (pane !== 'board' || !state.view.repoId) return null;
  return { repoId: state.view.repoId, branch: scopedWorktree()?.branch || rootBranch(state.view.repoId) };
}
function rootBranch(repoId) {
  const b = state.repoBranchByRepo.get(repoId);
  return b && b !== 'loading' ? b : '';
}

// Shows or hides the panel and points it at the project in front. Called from
// applyPanes() (every view change goes through it) and renderPluginState().
function syncPrPanel() {
  const installed = pluginInstalled('github');
  const front = installed ? inFront() : null;
  const show = view.open && !!front;
  const el = $('#pr-panel');
  const btn = $('#workspace-prs');
  btn.classList.toggle('hidden', !installed);
  btn.setAttribute('aria-pressed', String(show));
  if (el.classList.contains('hidden') === show) {
    el.classList.toggle('hidden', !show);
    fitTerminal(true); // the terminal pane just changed width
  }
  if (!show) { closeLabelMenu(); syncBadge(front?.repoId); return; }
  if (view.repoId !== front.repoId) {
    enterRepo(front);
  } else if (view.branch !== front.branch) {
    view.branch = front.branch;
    render();
  }
  if (Date.now() - (current().at || 0) > STALE_MS) load();
  syncBadge(front.repoId);
}

function enterRepo({ repoId, branch }) {
  closeLabelMenu();
  view.repoId = repoId;
  view.branch = branch;
  view.listState = 'open';
  const saved = readJson(FILTERS_KEY)[repoId] || {};
  view.filters = { ...EMPTY, ...saved, labels: Array.isArray(saved.labels) ? saved.labels : [], text: '' };
  $('#pr-list-filter').value = '';
  view.number = openNumbers.get(repoId) ?? null;
  render();
  if (view.number === null) panel.clear();
  else panel.load(`${repoId}#${view.number}`);
}

function setOpen(open) {
  view.open = open;
  // Floating over a narrow window is a look, not a layout: it isn't remembered.
  if (!window.matchMedia(NARROW).matches) { prefs.open = open; writeJson(PREFS_KEY, prefs); }
  syncPrPanel();
  if (open && !$('#pr-panel').classList.contains('hidden')) {
    (view.number === null ? $('#pr-list-filter') : $('#pr-list-back')).focus();
  }
}
const togglePrPanel = () => setOpen(!view.open);

// ---------- the conversation ----------

// Made in init(), not here: this module is part of an import cycle, so
// createPanel may not exist yet while the graph is still evaluating.
let panel = null;

// Keys are `${repoId}#${number}`, so one repo's #7 is never another's.
const makePanel = () => createPanel({
  element: () => $('#pr-list-conversation'),
  foldable: false,
  context(key) {
    const [repoId, number] = key.split('#');
    return { base: `${repoBase(repoId)}/${number}`, repoId, taskId: rowOf(repoId, Number(number))?.taskId || null };
  },
  // A teammate's branch usually exists only on origin, so it is fetched before
  // the card is prefilled with it as the base.
  async spawn(seed, pr, { base, write }) {
    let fetched = { local: false, current: false };
    await write(async () => { fetched = await api('POST', `${base}/fetch-branch`); });
    // worktreeId '': cut from the PR branch, not from the open worktree.
    openSpawnedCard({ ...seed, worktreeId: '' }, pr, fetched.local);
    if (fetched.local && !fetched.current) {
      toast(`Couldn't update the local branch ${pr.headRefName} from origin. Check it before running the card.`, 'info');
    }
  },
});

function openPr(number) {
  closeLabelMenu();
  view.number = number;
  openNumbers.set(view.repoId, number);
  render();
  $('#pr-panel').scrollTop = 0;
  panel.load(`${view.repoId}#${number}`);
  $('#pr-list-back').focus();
}

function backToList() {
  const number = view.number;
  view.number = null;
  openNumbers.delete(view.repoId);
  panel.clear();
  render();
  load(); // a reply, a resolve or a label may have changed the row
  $('#pr-list-rows').querySelector(`[data-open="${number}"]`)?.focus();
}

// ---------- the list ----------

async function load() {
  const key = listKey();
  const repoId = view.repoId;
  const listState = view.listState;
  const entry = lists.get(key) || {};
  if (entry.loading) return;
  lists.set(key, { ...entry, loading: true });
  render();
  let data;
  try {
    data = await api('GET', `${repoBase(repoId)}?state=${listState}`);
  } catch (e) {
    data = { reason: 'error', message: e.message };
  }
  // A refresh that failed keeps the rows it already had, and says so.
  const failed = data.reason && entry.data?.prs;
  lists.set(key, { data: failed ? entry.data : data, error: failed ? data : null, at: Date.now(), loading: false });
  if (view.repoId === repoId) {
    render();
    // The conversation offers Fix with agent once it knows the PR's card.
    if (view.number !== null && !busyInPanel()) panel.render();
  }
  syncBadge(repoId);
}

// How many PRs are open, once the panel has read them.
function syncBadge(repoId) {
  if (repoId !== state.view.repoId) return;
  const n = lists.get(`${repoId}:open`)?.data?.prs?.length || 0;
  const badge = $('#workspace-prs-badge');
  badge.textContent = n > 99 ? '99+' : String(n);
  badge.classList.toggle('hidden', !n);
}

const PR_STATES = {
  open: ['git-pull-request', 'Open'],
  draft: ['git-pull-request', 'Draft'],
  merged: ['git-merge', 'Merged'],
  closed: ['circle-x', 'Closed'],
};

function rowHtml(p) {
  const st = p.isDraft && p.state === 'open' ? 'draft' : p.state;
  const [glyph, stLabel] = PR_STATES[st] || PR_STATES.open;
  const decision = p.state === 'open' ? DECISIONS[p.reviewDecision] : null;
  const card = p.taskId ? state.tasks.get(p.taskId) : null;
  const signals = [
    isCheckoutPr(p, view.branch) ? `<span class="chip prl-here" title="The pull request of the branch checked out here">${icon('git-branch')} This checkout</span>` : '',
    st === 'draft' ? '<span class="chip prr-tag">draft</span>' : '',
    checksHtml(p.checks),
    decision ? `<span class="chip prr-decision ${esc(p.reviewDecision.toLowerCase())}">${esc(decision)}</span>` : '',
    p.unresolved ? `<span class="chip pr-threads-chip" title="${esc(p.unresolved)} unresolved review threads">${icon('message-square')} ${esc(p.unresolved)}</span>` : '',
    card ? `<button class="chip prl-card" data-card="${esc(card.id)}" title="${esc(`Open the card: ${card.title}`)}">${icon('kanban')} Card</button>` : '',
  ].join('');
  const labels = (p.labels || []).map((l) => labelHtml(l, {
    act: 'label', on: view.filters.labels.includes(l.name), title: `Filter by ${l.name}`,
  })).join('');
  return `
    <li class="prl-row">
      <button class="prl-open" data-open="${esc(p.number)}">
        <span class="prl-state ${esc(st)}" title="${esc(stLabel)}" aria-label="${esc(stLabel)}">${icon(glyph)}</span>
        <span class="prl-main">
          <span class="prl-title">${esc(p.title)}</span>
          <span class="prl-meta">#${esc(p.number)} · @${esc(p.author)} · <span title="${esc(p.updatedAt)}">${esc(p.updatedAt ? relativeTime(p.updatedAt) : '')}</span></span>
          <span class="prl-branches" title="${esc(`${p.headRefName} into ${p.baseRefName}`)}">${esc(p.headRefName)} ${icon('arrow-right')} ${esc(p.baseRefName)}</span>
        </span>
      </button>
      ${signals || labels ? `<div class="prl-tags">${signals}${labels}</div>` : ''}
    </li>`;
}

function listHtml(rows) {
  const { data } = current();
  if (!data) return `<li class="prr-empty">${icon('loader', { spin: true })} Loading pull requests…</li>`;
  if (data.reason) {
    return `<li class="prr-empty">${esc(data.reason === 'error' ? "Couldn't list the pull requests." : PR_REASONS[data.reason] || "Couldn't list the pull requests.")}${data.message ? `<div class="prr-err">${esc(data.message)}</div>` : ''}</li>`;
  }
  if (!data.prs.length) return `<li class="prr-empty">No ${view.listState} pull requests.</li>`;
  return rows.length ? rows.map(rowHtml).join('') : '<li class="prr-empty">No pull request matches the filters.</li>';
}

const optionsHtml = (items, selected) => items
  .map((o) => `<option value="${esc(o.value)}"${o.value === selected ? ' selected' : ''}>${esc(o.label)}</option>`).join('');

function render() {
  const detail = view.number !== null;
  const { data, loading, error } = current();
  const prs = data?.prs || [];
  const f = view.filters;
  const viewer = data?.viewer || '';
  const { rows, counts } = applyFilters(prs, f, { listState: view.listState, viewer, branch: view.branch });
  const found = facets(prs);

  $('#pr-list-main').classList.toggle('hidden', detail);
  $('#pr-list-back').classList.toggle('hidden', !detail);
  $('#pr-list-refresh').classList.toggle('hidden', detail); // the conversation has its own
  $('#pr-list-refresh').disabled = !!loading;
  $('#pr-list-refresh').innerHTML = loading ? icon('loader', { spin: true }) : icon('rotate-cw');
  $('#pr-list-sub').textContent = state.repos.find((r) => r.id === view.repoId)?.name || '';
  if (detail) return;

  document.querySelectorAll('#pr-list-state [data-state]').forEach((b) => {
    b.classList.toggle('active', b.dataset.state === view.listState);
    b.setAttribute('aria-pressed', String(b.dataset.state === view.listState));
  });

  // The rows and pills are rebuilt, so keyboard focus is put back by hand.
  const focused = document.activeElement;
  const refocus = ['quick', 'open', 'label', 'card'].map((k) => (focused?.dataset?.[k] && $('#pr-list-main').contains(focused) ? `[data-${k}="${CSS.escape(focused.dataset[k])}"]` : '')).find(Boolean);

  const offered = quickFilters(view.listState, viewer);
  const active = offered.some((q) => q.id === f.quick) ? f.quick : 'all';
  $('#pr-list-quick').innerHTML = offered.map((q) => `
    <button type="button" class="filter-pill${q.id === active ? ' active' : ''}" data-quick="${q.id}" aria-pressed="${q.id === active}"${q.hint ? ` title="${esc(q.hint)}"` : ''}>${esc(q.label)}<span class="filter-pill-count">${data?.prs ? counts[q.id] : '…'}</span></button>`).join('');

  $('#pr-list-labels').disabled = !found.labels.length && !f.labels.length;
  $('#pr-list-labels-count').textContent = f.labels.length || '';
  $('#pr-list-labels-count').classList.toggle('hidden', !f.labels.length);
  // A saved author with nothing in this list stays selectable, so the filter in
  // force is always visible.
  const authors = found.authors.map((a) => ({ value: a.name, label: `@${a.name} (${a.count})` }));
  if (f.author && !authors.some((a) => a.value === f.author)) authors.push({ value: f.author, label: `@${f.author} (0)` });
  $('#pr-list-author').innerHTML = optionsHtml([{ value: '', label: 'Any author' }, ...authors], f.author);
  $('#pr-list-sort').innerHTML = optionsHtml(SORTS.map((s) => ({ value: s.id, label: s.label })), f.sort);

  const colorOf = (name) => found.labels.find((l) => l.name === name)?.color || '';
  $('#pr-list-active').innerHTML = `
    ${f.labels.map((name) => labelHtml({ name, color: colorOf(name) }, { act: 'label', on: true, remove: true, title: `Stop filtering by ${name}` })).join('')}
    ${isFiltered(f) ? `<span class="prl-count">${rows.length} of ${prs.length}</span><button type="button" class="prl-clear" data-clear>Clear filters</button>` : ''}`;
  $('#pr-list-error').textContent = error ? `Couldn't refresh the list. ${error.message || ''}` : '';
  $('#pr-list-error').classList.toggle('hidden', !error);
  $('#pr-list-rows').innerHTML = listHtml(rows);
  if (labelMenuOpen()) renderLabelMenu(found.labels);
  if (refocus) $('#pr-list-main').querySelector(refocus)?.focus();
}

// ---------- filters ----------

function setFilters(patch) {
  view.filters = { ...view.filters, ...patch };
  // The text box is a passing search; the rest is how you look at this project.
  const { quick, labels, author, sort } = view.filters;
  writeJson(FILTERS_KEY, { ...readJson(FILTERS_KEY), [view.repoId]: { quick, labels, author, sort } });
  render();
}

function toggleLabel(name) {
  const on = view.filters.labels.includes(name);
  setFilters({ labels: on ? view.filters.labels.filter((l) => l !== name) : [...view.filters.labels, name] });
}

const labelMenuOpen = () => !$('#pr-labels-menu').classList.contains('hidden');

function renderLabelMenu(labels) {
  const menu = $('#pr-labels-menu');
  const at = document.activeElement?.closest?.('#pr-labels-menu [data-label]')?.dataset.label;
  menu.innerHTML = `<div class="quick-menu-title">Labels</div>${labels.map((l) => {
    const on = view.filters.labels.includes(l.name);
    return `
      <button class="quick-menu-item prl-label-item" role="menuitemcheckbox" aria-checked="${on}" data-label="${esc(l.name)}">
        <span class="prl-check">${on ? icon('check') : ''}</span>${labelHtml(l)}<span class="prl-label-n">${l.count}</span>
      </button>`;
  }).join('')}`;
  if (at !== undefined) menu.querySelector(`[data-label="${CSS.escape(at)}"]`)?.focus();
}

function openLabelMenu() {
  renderLabelMenu(facets(current().data?.prs || []).labels);
  $('#pr-labels-menu').classList.remove('hidden');
  anchorMenu($('#pr-labels-menu'), $('#pr-list-labels'));
  // anchorMenu lines up right edges; this button is at the panel's left one.
  $('#pr-labels-menu').style.left = `${Math.round($('#pr-list-labels').getBoundingClientRect().left)}px`;
  $('#pr-list-labels').setAttribute('aria-expanded', 'true');
  $('#pr-labels-menu').querySelector('.quick-menu-item')?.focus();
}

function closeLabelMenu(refocus) {
  if (!labelMenuOpen()) return;
  $('#pr-labels-menu').classList.add('hidden');
  $('#pr-list-labels').setAttribute('aria-expanded', 'false');
  if (refocus) $('#pr-list-labels').focus();
}

function onListClick(e) {
  const hit = (name) => e.target.closest(`[data-${name}]`)?.dataset[name];
  const card = hit('card');
  if (card) { openDrawer(card); return; }
  const label = hit('label');
  if (label !== undefined) { toggleLabel(label); return; }
  const quick = hit('quick');
  if (quick) { setFilters({ quick }); return; }
  if (hit('clear') !== undefined) {
    $('#pr-list-filter').value = '';
    setFilters({ ...EMPTY, sort: view.filters.sort });
    $('#pr-list-filter').focus();
    return;
  }
  const listState = hit('state');
  if (listState && listState !== view.listState) {
    view.listState = listState;
    render();
    if (Date.now() - (current().at || 0) > STALE_MS) load();
    return;
  }
  const number = hit('open');
  if (number) openPr(Number(number));
}

// ---------- keeping it current ----------

// Typing, or on a button in the conversation: a redraw would pull it away.
const busyInPanel = () => panel.hasDraft() || $('#pr-list-conversation').contains(document.activeElement);

function refreshIfStale() {
  if (document.hidden || $('#pr-panel').classList.contains('hidden')) return;
  if (Date.now() - (current().at || 0) < STALE_MS) return;
  load();
  if (view.number !== null && !busyInPanel()) panel.load(panel.key);
}

// ---------- width ----------

function applyWidth(px) {
  const max = Math.max(MIN_WIDTH, Math.min(760, Math.round(window.innerWidth * 0.55)));
  const w = Math.round(Math.max(MIN_WIDTH, Math.min(px, max)));
  $('#pr-panel').style.setProperty('--pr-panel-w', `${w}px`);
  $('#pr-panel-resize').setAttribute('aria-valuenow', String(w));
  return w;
}

function initResize() {
  const handle = $('#pr-panel-resize');
  const width = () => $('#pr-panel').getBoundingClientRect().width;
  const commit = (px) => { prefs.width = applyWidth(px); writeJson(PREFS_KEY, prefs); fitTerminal(true); };
  handle.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const start = width();
    handle.setPointerCapture(e.pointerId);
    handle.classList.add('dragging');
    const move = (m) => { applyWidth(start + startX - m.clientX); fitTerminal(); };
    const end = () => {
      handle.removeEventListener('pointermove', move);
      handle.classList.remove('dragging');
      commit(width());
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('lostpointercapture', end, { once: true });
  });
  handle.addEventListener('keydown', (e) => {
    const step = { ArrowLeft: 24, ArrowRight: -24 }[e.key];
    if (!step) return;
    e.preventDefault();
    commit(width() + step);
  });
}

// Load-time wiring. Called from app.js.
export function init() {
  prefs = readJson(PREFS_KEY);
  view.open = !!prefs.open && !window.matchMedia(NARROW).matches;
  if (Number(prefs.width)) applyWidth(Number(prefs.width));
  panel = makePanel();
  panel.init();
  initResize();
  $('#workspace-prs').addEventListener('click', togglePrPanel);
  $('#pr-list-close').addEventListener('click', () => { setOpen(false); $('#workspace-prs').focus(); });
  $('#pr-list-refresh').addEventListener('click', load);
  $('#pr-list-back').addEventListener('click', backToList);
  $('#pr-list-filter').addEventListener('input', (e) => setFilters({ text: e.target.value }));
  $('#pr-list-author').addEventListener('change', (e) => setFilters({ author: e.target.value }));
  $('#pr-list-sort').addEventListener('change', (e) => setFilters({ sort: e.target.value }));
  $('#pr-list-main').addEventListener('click', onListClick);
  $('#pr-list-labels').addEventListener('click', () => (labelMenuOpen() ? closeLabelMenu() : openLabelMenu()));
  $('#pr-labels-menu').addEventListener('click', (e) => {
    const item = e.target.closest('[data-label]');
    if (item) toggleLabel(item.dataset.label);
  });
  $('#pr-labels-menu').addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.stopPropagation(); closeLabelMenu(true); return; }
    menuArrowNav($('#pr-labels-menu'), e);
  });
  // pointerdown, not click: picking a label redraws the menu, and by the time a
  // click bubbles here its target is no longer inside anything.
  document.addEventListener('pointerdown', (e) => {
    if (labelMenuOpen() && !e.target.closest('#pr-labels-menu, #pr-list-labels')) closeLabelMenu();
  });
  setInterval(refreshIfStale, 30000);
  window.addEventListener('focus', refreshIfStale);
}

export { syncPrPanel, togglePrPanel };
