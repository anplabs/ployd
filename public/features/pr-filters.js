/* Ployd — GitHub plugin: what the pull request panel's filters mean. No build
 * step: native ES module.
 *
 * Pure functions over the rows of GET /api/repos/:id/prs. No DOM and no imports,
 * so the tests load this file as it is. features/pr-panel.js draws the controls.
 */

// The one-click filters. `openOnly` ones read things the server only knows about
// an open PR. `needsViewer` ones are hidden when gh couldn't say who you are.
const QUICK = [
  { id: 'all', label: 'All', test: () => true },
  { id: 'mine', label: 'Mine', hint: 'You opened it, or it is assigned to you', needsViewer: true, test: (p, me) => p.author === me || (p.assignees || []).includes(me) },
  { id: 'review', label: 'Review requested', hint: 'Someone asked for your review', needsViewer: true, openOnly: true, test: (p, me) => (p.reviewers || []).includes(me) },
  { id: 'unresolved', label: 'Unresolved', hint: 'Has review threads nobody resolved', openOnly: true, test: (p) => p.unresolved > 0 },
  { id: 'failing', label: 'Failing', hint: 'CI is red on the last commit', openOnly: true, test: (p) => p.checks === 'failing' },
];

const SORTS = [
  { id: 'updated', label: 'Last updated', by: (a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)) },
  { id: 'newest', label: 'Newest', by: (a, b) => b.number - a.number },
  { id: 'oldest', label: 'Oldest', by: (a, b) => a.number - b.number },
  { id: 'unresolved', label: 'Most unresolved', by: (a, b) => (b.unresolved || 0) - (a.unresolved || 0) || b.number - a.number },
];

const EMPTY = { text: '', quick: 'all', labels: [], author: '', sort: 'updated' };

const quickFilters = (listState, viewer) =>
  QUICK.filter((q) => (viewer || !q.needsViewer) && (listState === 'open' || !q.openOnly));

// Everything but the quick filter, so each quick filter can show how many PRs
// it would leave. Several labels narrow the list: a PR must carry all of them.
function matchesRest(p, f) {
  const text = `#${p.number} ${p.title} @${p.author} ${p.headRefName} ${p.baseRefName} ${(p.labels || []).map((l) => l.name).join(' ')}`.toLowerCase();
  return f.text.toLowerCase().split(/\s+/).filter(Boolean).every((t) => text.includes(t))
    && (!f.author || p.author === f.author)
    && f.labels.every((name) => (p.labels || []).some((l) => l.name === name));
}

// → { rows, counts }: the rows to draw, in order, and each quick filter's count.
// A quick filter that isn't on offer (the closed list) counts as "All". The PR
// of the checkout in front (`branch`) leads, whatever the sort.
function applyFilters(prs, f, { listState = 'open', viewer = '', branch = '' } = {}) {
  const rest = prs.filter((p) => matchesRest(p, f));
  const offered = quickFilters(listState, viewer);
  const counts = Object.fromEntries(offered.map((q) => [q.id, rest.filter((p) => q.test(p, viewer)).length]));
  const quick = offered.find((q) => q.id === f.quick) || QUICK[0];
  const sort = SORTS.find((s) => s.id === f.sort) || SORTS[0];
  const lead = (p) => (isCheckoutPr(p, branch) ? 0 : 1);
  const rows = rest.filter((p) => quick.test(p, viewer)).sort((a, b) => lead(a) - lead(b) || sort.by(a, b));
  return { rows, counts };
}

// A fork's branch of the same name is not this checkout's.
const isCheckoutPr = (p, branch) => !!branch && !p.isCrossRepository && p.headRefName === branch;

const isFiltered = (f) => !!(f.text.trim() || f.quick !== 'all' || f.labels.length || f.author);

// The labels and authors that occur in the list, most used first.
function facets(prs) {
  const labels = new Map();
  const authors = new Map();
  for (const p of prs) {
    authors.set(p.author, (authors.get(p.author) || 0) + 1);
    for (const l of p.labels || []) labels.set(l.name, { ...l, count: (labels.get(l.name)?.count || 0) + 1 });
  }
  return {
    labels: [...labels.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
    authors: [...authors].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name, count]) => ({ name, count })),
  };
}

export { EMPTY, SORTS, applyFilters, facets, isCheckoutPr, isFiltered, quickFilters };
