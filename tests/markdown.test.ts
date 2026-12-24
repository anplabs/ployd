import test from 'node:test';
import assert from 'node:assert/strict';

const load = async (): Promise<(s: string) => string> =>
  (await import('../public/core/markdown.js' as string)).renderMarkdown;

test('markdown: a Linear linkback renders as a fold with Markdown inside', async () => {
  const md = await load();
  const html = md('<!-- linear-linkback -->\n<details>\n<summary><a href="https://linear.app/x/issue/DEV-1/a">DEV-1 Add</a></summary>\n<p>\n\n## Problem\n\nSet `HARMONY_USER_NAME`, **now**.\n\n* Workspace secrets.\n* Mine\n\n</p>\n</details>');
  assert.doesNotMatch(html, /linkback|&lt;/);
  assert.match(html, /<details>\s*<summary><a href="https:\/\/linear\.app\/x\/issue\/DEV-1\/a" target="_blank" rel="noopener noreferrer">DEV-1 Add<\/a><\/summary>/);
  assert.match(html, /<h2>Problem<\/h2><p>Set <code>HARMONY_USER_NAME<\/code>, <strong>now<\/strong>\.<\/p>/);
  assert.match(html, /<ul><li>Workspace secrets\.<\/li><li>Mine<\/li><\/ul>/);
  assert.match(html, /<\/details>/);
});

test('markdown: blocks', async () => {
  const md = await load();
  assert.equal(md('a\nb'), '<p>a<br>\nb</p>');
  assert.equal(md('```ts\nif (a < b && c) **x**\n\n<b>\n```'), '<pre><code>if (a &lt; b &amp;&amp; c) **x**\n\n&lt;b&gt;</code></pre>');
  assert.equal(md('- [x] done\n- [ ] todo'), '<ul><li><input type="checkbox" disabled checked> done</li><li><input type="checkbox" disabled> todo</li></ul>');
  assert.equal(md('1. a\n   - b\n2. c'), '<ol><li>a<ul><li>b</li></ul></li><li>c</li></ol>');
  assert.equal(md('- a\n\n- b'), '<ul><li><p>a</p></li><li><p>b</p></li></ul>');
  assert.equal(md('| a | b |\n|---|:-:|\n| `x` | 1 \\| 2 |'), '<table><thead><tr><th>a</th><th align="center">b</th></tr></thead><tbody><tr><td><code>x</code></td><td align="center">1 | 2</td></tr></tbody></table>');
  assert.equal(md('> [!WARNING]\n> careful'), '<blockquote><p><strong>Warning</strong></p><p>careful</p></blockquote>');
  assert.equal(md('Title\n---\n\n---'), '<h2>Title</h2><hr>');
  assert.equal(md(''), '');
});

test('markdown: inline', async () => {
  const md = await load();
  assert.equal(md('***a*** _b_ ~~c~~ snake_case_name 2 * 3 * 4 \\*d\\*'), '<p><strong><em>a</em></strong> <em>b</em> <del>c</del> snake_case_name 2 * 3 * 4 *d*</p>');
  assert.equal(md('``a`b`` and `open'), '<p><code>a`b</code> and `open</p>');
  const a = (u: string, t: string) => `<a href="${u}" target="_blank" rel="noopener noreferrer">${t}</a>`;
  assert.equal(md('[**x**](https://a.co/b_c_d "t"), https://a.co/x_y_z?a=1&b=2.'), `<p>${a('https://a.co/b_c_d', '<strong>x</strong>')}, ${a('https://a.co/x_y_z?a=1&amp;b=2', 'https://a.co/x_y_z?a=1&amp;b=2')}.</p>`);
  assert.equal(md('[x][1]\n\n[1]: https://a.co'), `<p>${a('https://a.co', 'x')}</p>`);
  assert.equal(md('a < b > c & d &amp; e'), '<p>a &lt; b &gt; c &amp; d &amp; e</p>');
});

test('markdown: images are links, so nothing is fetched', async () => {
  const md = await load();
  assert.match(md('![shot](https://a.co/i.png)'), /<a href="https:\/\/a\.co\/i\.png"[^>]*>shot<\/a>/);
  assert.match(md('![](https://a.co/i.png)'), />image<\/a>/);
  assert.equal(md('<img alt="" src="https://a.co/dot.svg"> Score'), '<p> Score</p>');
  const nested = md('<a href="https://a.co"><picture><source srcset="https://b.co/x"><img alt="Fix it" src="https://b.co/i.png"></picture></a>');
  assert.match(nested, /^<p><a href="https:\/\/a\.co"[^>]*>Fix it<\/a>/);
  assert.doesNotMatch(nested, /b\.co|<img|<source/);
});

test('markdown: hostile input leaves only allowlisted tags and attributes', async () => {
  const md = await load();
  const hostile = [
    '<script>alert(1)</script>', '<style>*{display:none}</style>', '<img src=x onerror=alert(1)>',
    '<details ontoggle=alert(1) open>x</details>', '<a href="javascript:alert(1)">x</a>', '[x](javascript:alert(1))',
    '[x](JaVaScRiPt:alert(1))', '[x](&#106;avascript:alert(1))', '<a href="data:text/html,x">x</a>',
    '[x](https://a.co/"onclick="alert(1))', '![" onerror="alert(1)](https://a.co)', '<https://a.co/"onclick="x>',
    '<svg onload=alert(1)>', '<iframe src="https://a.co"></iframe>', '<button data-act="resolve" data-id="1">x</button>',
    '<div class="modal" id="toasts" style="position:fixed" data-act="resolve">x</div>', '<input type="text" autofocus onfocus=alert(1)>',
    '<scr<script>ipt>alert(1)</script>', '<p title="<script>">x', '`</code><script>`', '```\n</code></pre><script>\n```',
    '\uE0000\uE001', '| <script> |\n|---|\n| <b onclick=x> |', '[x](http://localhost.evil.co)', '<form action="https://a.co"><textarea>',
  ];
  const allowed = /^<(?:\/?[a-z][a-z0-9]*|a(?: href="https:\/\/[^"<>]*" target="_blank" rel="noopener noreferrer"| title="[^"<>]*")|details open|input type="checkbox" disabled(?: checked)?|(?:td|th) align="[a-z]+")>$/;
  for (const src of hostile) {
    const html = md(src);
    for (const tag of html.match(/<[^>]*>?/g) || []) assert.match(tag, allowed, `${src} -> ${html}`);
    assert.doesNotMatch(html, /<\/?(?:script|style|svg|iframe|img|button|form|textarea|undefined)/, src);
  }
});

test('markdown: a pathological body stays fast', async () => {
  const md = await load();
  const n = 65536;
  const units = ['`', '[', '![', '*', '**a ', '_a ', '__', '~~a', '<', '<a ', '<a b="', '<!--', '> ', '- ', '  - a\n', '[a](', '[a](b "', '|', 'https://a', '\\', '&', '# ', '<details>\n', '|a|\n|-|\n', '>\n', '* * ', '` `` ', ')', '-', '=', ' '];
  for (const u of units) {
    for (const s of [u.repeat(n / u.length), `x ${u.repeat(n / u.length)}x`, `<a x${u.repeat(n / u.length)}`, `https://a(${u.repeat(n / u.length)}`]) {
      const t = Date.now();
      md(s);
      const ms = Date.now() - t;
      assert.ok(ms < 1500, `${JSON.stringify(u)} took ${ms}ms`);
    }
  }
});
