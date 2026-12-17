/*
 * Agent skills — find the skills a checkout (and this machine) already has, and
 * bring the ones a task names with `/name` into its prompt.
 *
 * A skill is a folder with a SKILL.md (YAML frontmatter `name` + `description`,
 * then markdown instructions), the format Claude Code, Codex and other agents
 * share. Each CLI looks for them in its own places, and some backends Ployd
 * drives don't look at all. So Ployd never relies on the CLI to find one: when a
 * task's prompt names a skill, `promptBlock` reads its SKILL.md here and appends
 * the instructions to the framed prompt, with the skill's folder so relative
 * paths still resolve. The same skill therefore behaves the same on Claude,
 * Codex and Grok.
 *
 * Discovery is read-only and never throws: a missing or unreadable folder just
 * contributes nothing. The only paths read are the fixed roots below, joined
 * with directory names found in them, never a name from a request.
 */
import fs from 'fs';
import os from 'os';
import path from 'path';

// Where skills live, relative to a checkout (project skills) and to the home
// directory (the user's own). Earlier roots win when two define the same name.
// `.claude/skills` is Claude Code's, `.codex/skills` is Codex's, and
// `.agents/skills` is the agent-neutral folder several CLIs and skill
// installers share.
const ROOTS = ['.claude/skills', '.agents/skills', '.codex/skills'];

// A skill name as it is typed after `/`: what Claude Code accepts for a skill
// name, plus underscores. Anything else is skipped, so a name always reads back
// as a single token in the prompt.
const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

// Caps that keep one skill from swamping a prompt (or the server's memory).
const MAX_FILE_BYTES = 512 * 1024; // a SKILL.md bigger than this is skipped
const MAX_BODY_CHARS = 24000; // inlined instructions are cut past this
const MAX_DESCRIPTION_CHARS = 300; // what the picker shows
const MAX_PER_ROOT = 200;
const MAX_PER_PROMPT = 5;

export interface Skill {
  name: string;
  description: string;
  // `project` when it comes from the checkout, `user` from the home directory.
  source: 'project' | 'user';
  // The root it was found in, for display: `.claude/skills` or `~/.codex/skills`.
  root: string;
  dir: string; // absolute folder of the skill
  file: string; // absolute path of its SKILL.md
}

// The frontmatter fields we read. A tiny, dependency-free reader: top-level
// `key: value` lines, quoted values unquoted, and YAML block scalars (`>`, `|`,
// with an optional chomping indicator) folded into one line. Never throws.
export function parseFrontmatter(content: string): { meta: Record<string, string>; body: string } {
  const text = String(content || '').replace(/^\uFEFF/, '');
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/);
  if (!match) return { meta: {}, body: text };
  const meta: Record<string, string> = {};
  const lines = match[1].split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!m) continue;
    let value = m[2].trim();
    if (/^[>|][+-]?$/.test(value) || value === '') {
      // A block scalar (or a bare key followed by indented lines): gather the
      // indented continuation lines.
      const parts: string[] = [];
      while (i + 1 < lines.length && (/^\s+\S/.test(lines[i + 1]) || lines[i + 1].trim() === '')) {
        parts.push(lines[++i].trim());
      }
      value = parts.filter(Boolean).join(' ');
    } else {
      value = value.replace(/^"(.*)"$/, '$1').replace(/^'(.*)'$/, '$1');
    }
    meta[m[1]] = value;
  }
  return { meta, body: text.slice(match[0].length) };
}

function readSkillFile(file: string): string | null {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

// The skills directly under one root. Symlinked skill folders are followed
// (skill installers commonly link one folder into several agents' roots).
function scanRoot(base: string, rel: string, source: Skill['source'], label: string): Skill[] {
  const dir = path.join(base, rel);
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Skill[] = [];
  for (const entry of entries) {
    if (out.length >= MAX_PER_ROOT) break;
    if (entry.name.startsWith('.')) continue;
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    const skillDir = path.join(dir, entry.name);
    const file = path.join(skillDir, 'SKILL.md');
    const content = readSkillFile(file);
    if (content === null) continue;
    const { meta } = parseFrontmatter(content);
    const name = NAME_RE.test(meta.name || '') ? meta.name : entry.name;
    if (!NAME_RE.test(name)) continue;
    let description = (meta.description || '').replace(/\s+/g, ' ').trim();
    if (description.length > MAX_DESCRIPTION_CHARS) {
      description = description.slice(0, MAX_DESCRIPTION_CHARS - 1).trimEnd() + '…';
    }
    out.push({ name, description, source, root: label, dir: skillDir, file });
  }
  return out.sort((a, b) => a.name.localeCompare(b.name));
}

export interface DiscoverOptions {
  // The home directory whose user-level skills are included. Defaults to the
  // real one; `null` leaves user skills out (tests pass a temp dir instead).
  home?: string | null;
}

// Every skill visible from these checkouts (the first is the one a task runs
// in; the repo root usually follows it), then the user's own. A name is listed
// once: the project's copy beats the user's, and an earlier root beats a later
// one, which is the precedence Claude Code itself applies.
export function discover(checkouts: Array<string | null | undefined>, opts: DiscoverOptions = {}): Skill[] {
  const home = opts.home === undefined ? os.homedir() : opts.home;
  const seen = new Set<string>();
  const out: Skill[] = [];
  const add = (list: Skill[]): void => {
    for (const s of list) {
      const key = s.name.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(s);
    }
  };
  const bases = [...new Set(checkouts.filter((c): c is string => !!c).map((c) => path.resolve(c)))];
  for (const base of bases) {
    for (const rel of ROOTS) add(scanRoot(base, rel, 'project', rel));
  }
  if (home) {
    for (const rel of ROOTS) add(scanRoot(home, rel, 'user', `~/${rel}`));
  }
  return out;
}

// The `/name` tokens in a prompt, in order of first use. A token starts the
// text or follows whitespace or an opening bracket, and ends at whitespace,
// the end, or sentence punctuation, never at another `/`, so a path such as
// `/usr/bin` or `src/api` is not read as a skill.
export function referencedNames(prompt: unknown): string[] {
  const re = /(^|[\s([{])\/([a-z0-9][a-z0-9_-]{0,63})(?=$|[\s.,;:!?)\]}'"`])/gi;
  const out: string[] = [];
  const text = String(prompt || '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[2].toLowerCase();
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

// The skills a prompt names, resolved against what discovery finds. Names that
// match no skill are left alone (a `/` in prose is not an error).
export function referenced(prompt: unknown, checkouts: Array<string | null | undefined>, opts: DiscoverOptions = {}): Skill[] {
  const names = referencedNames(prompt);
  if (!names.length) return [];
  const byName = new Map(discover(checkouts, opts).map((s) => [s.name.toLowerCase(), s]));
  return names.map((n) => byName.get(n)).filter((s): s is Skill => !!s).slice(0, MAX_PER_PROMPT);
}

// The framing block for the skills a prompt names: each one's instructions,
// read now from this machine, with the folder they belong to. '' when the
// prompt names none, so a prompt without skills is framed exactly as before.
export function promptBlock(prompt: unknown, checkouts: Array<string | null | undefined>, opts: DiscoverOptions = {}): string {
  const skills = referenced(prompt, checkouts, opts);
  if (!skills.length) return '';
  const sections = skills.map((s) => {
    const content = readSkillFile(s.file) || '';
    let body = parseFrontmatter(content).body.trim();
    if (body.length > MAX_BODY_CHARS) {
      body = body.slice(0, MAX_BODY_CHARS).trimEnd() +
        `\n\n[Cut at ${MAX_BODY_CHARS} characters. Read the rest from ${s.file}.]`;
    }
    const head = [`## /${s.name}`, `Skill folder: \`${s.dir}\` (from \`${s.root}\`).`];
    if (s.description) head.push(`Use: ${s.description}`);
    return [...head, '', body || `Read the instructions from ${s.file}.`].join('\n');
  });
  return '\n\n---\n\n# Skills\n\n' +
    'The task above invokes these skills with `/name`. Ployd loaded each one from this machine. ' +
    'Follow its instructions for this task. A file the skill names by a relative path is inside its skill folder.\n\n' +
    sections.join('\n\n');
}
