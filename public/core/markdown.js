/* Ployd — GitHub-flavored Markdown to safe HTML. No build step: native ES
 * module. Pure (no DOM, no imports), so the tests load it directly.
 *
 * The input is someone else's text (a PR body, a review comment), so the output
 * is built in two steps:
 *   1. blocks()/inline() turn Markdown into HTML, passing raw HTML through as
 *      GitHub does (<details>, <summary>, <table>, <sub>…);
 *   2. sanitize() rewrites ALL of that HTML. It is the one security boundary:
 *      only allowlisted tags come out, with attributes it writes itself.
 *
 * Two rules on what comes out:
 *   - links are https only, and open outside the app;
 *   - an image is a link to it, never an <img>: opening a PR must not make the
 *     app call whatever host a comment names.
 *
 * Assign the result to an element's innerHTML on its own. Tags may be
 * unbalanced, so splicing it into a larger template could close the template's
 * elements.
 */

const MAX_DEPTH = 12; // nested quotes / lists; deeper is shown as text

const ATTRS = '(?:\\s+[a-zA-Z_:][\\w.:-]*(?:\\s*=\\s*(?:"[^"]*"|\'[^\']*\'|[^\\s"\'=<>`]+))?)*';
const TAG = `<\\/?[a-zA-Z][a-zA-Z0-9-]*${ATTRS}\\s*\\/?>`;
const ENTITY = '&(?!(?:#\\d{1,7}|#[xX][0-9a-fA-F]{1,6}|[a-zA-Z][a-zA-Z0-9]{1,31});)';

// ---------- sanitizing ----------

const TAGS = new Set(('a p br hr h1 h2 h3 h4 h5 h6 strong b em i del s ins u code pre kbd samp var sub sup q mark small '
  + 'blockquote ul ol li dl dt dd details summary table thead tbody tfoot tr th td caption div span').split(' '));
const DROP_CONTENT = new Set(['script', 'style']);

const BARE_AMP = new RegExp(ENTITY, 'g');
const escCode = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
// For text that may already hold entities: they stay, everything else is escaped.
const escKeep = (s) => s.replace(BARE_AMP, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function parseAttrs(raw) {
  const out = new Map();
  for (const m of raw.matchAll(/([a-zA-Z_:][\w.:-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g)) {
    const name = m[1].toLowerCase();
    if (!out.has(name)) out.set(name, m[2] ?? m[3] ?? m[4] ?? '');
  }
  return out;
}

function linkAttrs(url) {
  const u = (url || '').trim();
  if (/^https:\/\/[^\s"<>]+$/i.test(u)) return ` href="${escKeep(u)}" target="_blank" rel="noopener noreferrer"`;
  return u ? ` title="${escKeep(u)}"` : ''; // not followed, but still readable
}

function sanitize(html) {
  const token = new RegExp(`<!--[\\s\\S]*?(?:-->|$)|<(\\/?)([a-zA-Z][a-zA-Z0-9-]*)(${ATTRS})\\s*\\/?>|[<>]|${ENTITY}`, 'g');
  let out = '';
  let last = 0;
  let dropping = ''; // inside <script>/<style>: nothing comes out
  let links = 0;     // <a> can't nest; only the outermost is written
  for (const m of html.matchAll(token)) {
    if (!dropping) out += html.slice(last, m.index);
    last = m.index + m[0].length;
    const tag = m[2] && m[2].toLowerCase();
    const closing = m[1] === '/';
    if (dropping) {
      if (closing && tag === dropping) dropping = '';
    } else if (!tag) {
      if (m[0].length === 1) out += { '<': '&lt;', '>': '&gt;', '&': '&amp;' }[m[0]];
    } else if (DROP_CONTENT.has(tag)) {
      if (!closing) dropping = tag;
    } else if (tag === 'img') {
      const a = parseAttrs(m[3]);
      const alt = escKeep(a.get('alt') || '');
      const decorative = a.has('alt') && !alt.trim(); // alt="": a status dot, a spacer
      if (!decorative) out += links ? alt : `<a${linkAttrs(a.get('src'))}>${alt || 'image'}</a>`;
    } else if (tag === 'input') {
      const a = parseAttrs(m[3]);
      if ((a.get('type') || '').toLowerCase() === 'checkbox') out += `<input type="checkbox" disabled${a.has('checked') ? ' checked' : ''}>`;
    } else if (!TAGS.has(tag)) {
      // unknown tag: its text stays, the tag goes
    } else if (tag === 'a') {
      if (closing) { if (links && --links === 0) out += '</a>'; }
      else if (++links === 1) out += `<a${linkAttrs(parseAttrs(m[3]).get('href'))}>`;
    } else if (closing) {
      out += `</${tag}>`;
    } else {
      const a = parseAttrs(m[3]);
      let attrs = '';
      if (tag === 'details' && a.has('open')) attrs = ' open';
      if (tag === 'ol' && /^\d{1,9}$/.test(a.get('start') || '')) attrs = ` start="${a.get('start')}"`;
      if (tag === 'td' || tag === 'th') {
        if (/^(left|center|right)$/i.test(a.get('align') || '')) attrs += ` align="${a.get('align').toLowerCase()}"`;
        for (const k of ['colspan', 'rowspan']) if (/^\d{1,2}$/.test(a.get(k) || '')) attrs += ` ${k}="${a.get(k)}"`;
      }
      out += `<${tag}${attrs}>`;
    }
  }
  return dropping ? out : out + html.slice(last);
}

// ---------- inline ----------

const PUNCT = /[!-/:-@[-`{-~]/;
const unescape = (s) => s.replace(/\\([!-/:-@[-`{-~])/g, '$1');
const attr = (s) => s.replace(/"/g, '&quot;');

// '[' index -> its ']' index, in one pass (a scan per '[' would be quadratic).
function matchBrackets(src) {
  const pairs = new Map();
  const open = [];
  for (let i = 0; i < src.length; i++) {
    if (src[i] === '\\') i++;
    else if (src[i] === '[') open.push(i);
    else if (src[i] === ']' && open.length) pairs.set(open.pop(), i);
  }
  return pairs;
}

const refKey = (s) => s.trim().replace(/\s+/g, ' ').toLowerCase();

function inline(src, refs, inLink = false) {
  // Finished pieces are parked behind a private-use marker, so the emphasis
  // pass at the end can't touch code, URLs or tags.
  const parked = [];
  const park = (html) => `\uE000${parked.push(html) - 1}\uE001`;
  const at = (re, i) => { re.lastIndex = i; return re.exec(src); };
  const tagRe = new RegExp(TAG, 'y');
  const destRe = /\(\s*(?:<([^<>\n]*)>|((?:[^\s()\\]|\\.|\([^\s()]*\))*))(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/y;
  const pairs = matchBrackets(src);
  const unclosed = new Set(); // backtick run lengths with no closer ahead
  let out = '';
  let i = 0;

  while (i < src.length) {
    const ch = src[i];
    let m;
    if (ch === '\\' && i + 1 < src.length) {
      if (src[i + 1] === '\n') { out += '\n'; i += 2; continue; }
      if (PUNCT.test(src[i + 1])) { out += park(escCode(src[i + 1])); i += 2; continue; }
    } else if (ch === '`') {
      const run = at(/`+/y, i)[0];
      let end = -1;
      if (!unclosed.has(run.length)) {
        const next = /`+/g;
        next.lastIndex = i + run.length;
        while ((m = next.exec(src))) if (m[0].length === run.length) { end = m.index; break; }
        if (end < 0) unclosed.add(run.length);
      }
      if (end < 0) { out += park(run); i += run.length; continue; }
      let code = src.slice(i + run.length, end).replace(/\n/g, ' ');
      if (code.startsWith(' ') && code.endsWith(' ') && code.trim()) code = code.slice(1, -1);
      out += park(`<code>${escCode(code)}</code>`);
      i = end + run.length;
      continue;
    } else if (ch === '<') {
      if (src.startsWith('<!--', i)) {
        const end = src.indexOf('-->', i + 4);
        i = end < 0 ? src.length : end + 3;
        continue;
      }
      if ((m = at(/<(https?:\/\/[^\s<>]+)>/y, i))) {
        out += park(`<a href="${attr(m[1])}">${escKeep(m[1])}</a>`);
        i += m[0].length;
        continue;
      }
      if ((m = at(tagRe, i))) { out += park(m[0]); i += m[0].length; continue; }
    } else if ((ch === '[' && !inLink) || (ch === '!' && src[i + 1] === '[')) {
      const image = ch === '!';
      const start = image ? i + 1 : i;
      const close = pairs.get(start);
      if (close !== undefined) {
        const label = src.slice(start + 1, close);
        let url;
        let end;
        if ((m = at(destRe, close + 1))) {
          url = unescape(m[1] ?? m[2]);
          end = close + 1 + m[0].length;
        } else {
          m = at(/\[([^[\]]*)\]/y, close + 1);
          url = refs.get(refKey((m && m[1]) || label));
          end = close + 1 + (m ? m[0].length : 0);
        }
        if (url !== undefined) {
          out += park(image
            ? `<img src="${attr(url)}" alt="${attr(unescape(label)) || 'image'}">`
            : `<a href="${attr(url)}">${inline(label, refs, true)}</a>`);
          i = end;
          continue;
        }
      }
    } else if (ch === 'h' && !inLink && !/\w/.test(src[i - 1] || '') && (m = at(/https?:\/\/[^\s<>`\uE000]+/y, i))) {
      let url = m[0].replace(/[?!.,:;*_~'"]{1,20}$/, '');
      if (url.endsWith(')') && !url.includes('(')) url = url.replace(/\)[?!.,:;*_~'")]{0,20}$/, '');
      out += park(`<a href="${attr(url)}">${escKeep(url)}</a>`);
      i += url.length;
      continue;
    }
    out += ch;
    i++;
  }

  // Spans are length-bounded so a wall of unmatched markers stays cheap.
  out = out
    .replace(/\*\*(?=\S)([\s\S]{0,1000}?\S)\*\*(?!\*)/g, '<strong>$1</strong>')
    .replace(/(?<!\w)__(?=\S)([\s\S]{0,1000}?\S)__(?!\w)/g, '<strong>$1</strong>')
    .replace(/\*(?=[^\s*])([^*]{0,1000}?[^\s*])\*/g, '<em>$1</em>')
    .replace(/(?<!\w)_(?=[^\s_])([\s\S]{0,1000}?[^\s_])_(?!\w)/g, '<em>$1</em>')
    .replace(/~~(?=\S)([\s\S]{0,1000}?\S)~~/g, '<del>$1</del>')
    .replace(/\n/g, '<br>\n'); // GitHub keeps line breaks in PR bodies and comments
  return out.replace(/\uE000(\d+)\uE001/g, (_, n) => parked[n]);
}

// ---------- blocks ----------

const FENCE = /^ {0,3}(`{3,}(?=[^`]*$)|~{3,})/;
const HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*))?$/;
const RULE = /^ {0,3}(?:(?:\* *){3,}|(?:- *){3,}|(?:_ *){3,})$/;
const QUOTE = /^ {0,3}> ?/;
const ITEM = /^( {0,3})([-*+]|\d{1,9}[.)])( +(?=\S)|\s*$)/;
const REF = /^ {0,3}\[([^[\]]+)\]:\s*<?(https?:\/\/[^\s<>]+)>?(?:\s+["'(].*)?$/;
const HTML_BLOCK = /^ {0,3}<\/?(?:address|article|aside|blockquote|body|caption|center|col|colgroup|dd|details|dialog|div|dl|dt|fieldset|figcaption|figure|footer|form|h[1-6]|head|header|hr|html|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)(?=[\s/>]|$)/i;
const HTML_VERBATIM = /^ {0,3}<(pre|script|style)(?=[\s>]|$)/i; // runs to its end tag, blank lines included
const LONE_TAG = new RegExp(`^ {0,3}${TAG}\\s*$`);
const TABLE_RULE = /^ {0,3}\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const ALERT = /^\s*\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*$/i;

const blank = (l) => !l.trim();
const indentOf = (l) => l.length - l.trimStart().length;
const startsHtml = (l) => l.trimStart().startsWith('<!--') || HTML_BLOCK.test(l) || HTML_VERBATIM.test(l);

// Does this line end the paragraph above it?
function interrupts(l) {
  if (FENCE.test(l) || HEADING.test(l) || RULE.test(l) || QUOTE.test(l) || startsHtml(l)) return true;
  const m = ITEM.exec(l);
  return !!m && l.length > m[0].length && (!/\d/.test(m[2]) || parseInt(m[2], 10) === 1);
}

function cells(row) {
  const out = [''];
  const s = row.trim().replace(/^\|/, '');
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '\\' && s[i + 1] === '|') { out[out.length - 1] += '|'; i++; }
    else if (s[i] === '|') out.push('');
    else out[out.length - 1] += s[i];
  }
  if (out.length > 1 && blank(out[out.length - 1])) out.pop();
  return out.map((c) => c.trim());
}

const isTable = (lines, i) => i + 1 < lines.length && lines[i].includes('|') && TABLE_RULE.test(lines[i + 1])
  && cells(lines[i]).length === cells(lines[i + 1]).length;

function table(lines, i, refs) {
  const head = cells(lines[i]);
  const align = cells(lines[i + 1]).map((c) => {
    const l = c.startsWith(':');
    const r = c.endsWith(':');
    return l && r ? ' align="center"' : r ? ' align="right"' : l ? ' align="left"' : '';
  });
  const row = (cols, tag) => `<tr>${head.map((_, n) => `<${tag}${align[n]}>${inline(cols[n] || '', refs)}</${tag}>`).join('')}</tr>`;
  let html = `<table><thead>${row(head, 'th')}</thead><tbody>`;
  for (i += 2; i < lines.length && !blank(lines[i]) && !interrupts(lines[i]); i++) html += row(cells(lines[i]), 'td');
  return { html: `${html}</tbody></table>`, next: i };
}

function list(lines, i, refs, depth) {
  const first = ITEM.exec(lines[i]);
  const kind = first[2].slice(-1); // -, *, +, '.' or ')': another one starts a new list
  const ordered = /\d/.test(first[2]);
  const items = [];
  let loose = false;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || m[2].slice(-1) !== kind || RULE.test(lines[i])) break;
    const gap = m[3].length > 4 || !m[3] ? 1 : m[3].length;
    const width = m[1].length + m[2].length + gap;
    const item = [lines[i].slice(width)];
    let gapAbove = false;
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (blank(l)) { gapAbove = true; item.push(''); continue; }
      if (indentOf(l) >= width) {
        if (gapAbove && indentOf(l) === width) loose = true;
        item.push(l.slice(width));
      } else if (gapAbove || interrupts(l) || ITEM.test(l)) break;
      else item.push(l.trimStart()); // a paragraph line carried on without the indent
      gapAbove = false;
    }
    items.push(item);
    if (gapAbove && i < lines.length && ITEM.exec(lines[i])?.[2].slice(-1) === kind) loose = true;
  }
  const tag = ordered ? 'ol' : 'ul';
  const start = ordered && parseInt(first[2], 10) !== 1 ? ` start="${parseInt(first[2], 10)}"` : '';
  const html = items.map((item) => {
    const task = /^\[([ xX])\]\s+/.exec(item[0]);
    if (task) item[0] = item[0].slice(task[0].length);
    const box = task ? `<input type="checkbox"${task[1] === ' ' ? '' : ' checked'}> ` : '';
    return `<li>${box}${blocks(item, refs, depth + 1, !loose)}</li>`;
  }).join('');
  return { html: `<${tag}${start}>${html}</${tag}>`, next: i };
}

function blocks(lines, refs, depth = 0, tight = false) {
  if (depth > MAX_DEPTH) return escCode(lines.join('\n'));
  let out = '';
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    let m;
    if (blank(l) || REF.test(l)) { i++; continue; }

    if (indentOf(l) >= 4) {
      const code = [];
      for (; i < lines.length && (blank(lines[i]) || indentOf(lines[i]) >= 4); i++) code.push(lines[i].slice(4));
      out += `<pre><code>${escCode(code.join('\n').trimEnd())}</code></pre>`;
      continue;
    }
    if ((m = FENCE.exec(l))) {
      const close = new RegExp(`^ {0,3}${m[1][0]}{${m[1].length},}\\s*$`);
      const indent = indentOf(l);
      const code = [];
      for (i++; i < lines.length && !close.test(lines[i]); i++) code.push(lines[i].slice(Math.min(indent, indentOf(lines[i]))));
      i++;
      out += `<pre><code>${escCode(code.join('\n'))}</code></pre>`;
      continue;
    }
    if ((m = HEADING.exec(l))) {
      const h = `h${m[1].length}`;
      out += `<${h}>${inline((m[2] || '').trim().replace(/(?:^|(?<=\s))#+$/, '').trim(), refs)}</${h}>`;
      i++;
      continue;
    }
    if (RULE.test(l)) { out += '<hr>'; i++; continue; }
    if (QUOTE.test(l)) {
      const quote = [];
      for (; i < lines.length && !blank(lines[i]) && (QUOTE.test(lines[i]) || !interrupts(lines[i])); i++) quote.push(lines[i].replace(QUOTE, ''));
      const alert = ALERT.exec(quote[0]);
      if (alert) quote.shift();
      const title = alert ? `<p><strong>${alert[1][0].toUpperCase()}${alert[1].slice(1).toLowerCase()}</strong></p>` : '';
      out += `<blockquote>${title}${blocks(quote, refs, depth + 1)}</blockquote>`;
      continue;
    }
    if (ITEM.test(l)) {
      const r = list(lines, i, refs, depth);
      out += r.html;
      i = r.next;
      continue;
    }
    if (l.trimStart().startsWith('<!--')) {
      while (i < lines.length && !lines[i].includes('-->')) i++;
      if (i < lines.length) out += `${lines[i].slice(lines[i].indexOf('-->') + 3)}\n`;
      i++;
      continue;
    }
    if ((m = HTML_VERBATIM.exec(l))) {
      const end = `</${m[1].toLowerCase()}>`;
      for (; i < lines.length; i++) {
        out += `${lines[i]}\n`;
        if (lines[i].toLowerCase().includes(end)) { i++; break; }
      }
      continue;
    }
    if (HTML_BLOCK.test(l) || LONE_TAG.test(l)) {
      for (; i < lines.length && !blank(lines[i]); i++) out += `${lines[i]}\n`;
      continue;
    }
    if (isTable(lines, i)) {
      const r = table(lines, i, refs);
      out += r.html;
      i = r.next;
      continue;
    }

    const para = [l.trim()];
    let level = 0;
    for (i++; i < lines.length && !blank(lines[i]); i++) {
      if ((m = /^ {0,3}(=+|-+)\s*$/.exec(lines[i]))) { level = m[1][0] === '=' ? 1 : 2; i++; break; }
      if (interrupts(lines[i]) || isTable(lines, i)) break;
      para.push(lines[i].trim());
    }
    const html = inline(para.join('\n'), refs);
    out += level ? `<h${level}>${html}</h${level}>` : tight ? html : `<p>${html}</p>`;
  }
  return out;
}

function renderMarkdown(text) {
  const lines = String(text || '')
    .replace(/[\uE000\uE001]/g, '') // our own markers
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((l) => l.replace(/^[ \t]+/, (ws) => ws.replace(/\t/g, '    ')));
  const refs = new Map();
  for (const l of lines) {
    const m = REF.exec(l);
    if (m && !refs.has(refKey(m[1]))) refs.set(refKey(m[1]), m[2]);
  }
  return sanitize(blocks(lines, refs));
}

export { renderMarkdown };
