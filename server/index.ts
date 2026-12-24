import express from 'express';
import type { Request, Response, NextFunction } from 'express';
import path from 'path';
import fs from 'fs';
import os from 'os';
import crypto from 'crypto';
import type { Server } from 'http';
import type { AddressInfo } from 'net';

import { spawnCompat } from './spawnCompat';
import { db, save, id, now, readLog, removeLog, getTask, getRepo, getGrooming, getOrchestration, DATA_DIR } from './store';
import { broadcast, sse } from './bus';
import { appRoot } from './paths';
import type { GroomSpec } from './groomer';
import type { AskSession, Task, Attachment, CustomModel, SessionAgent, Grooming, GroomingTarget, Orchestration, Repo, RepoWorktree, PublicSettings, WorktreeInfo, TaskAgent } from './types';
import { suggestModel } from './models';
import * as git from './git';
import * as runner from './runner';
import * as reviewSettings from './reviewSettings';
import * as attachments from './attachments';
import * as addons from './addons';
import * as permissions from './permissions';
import * as personas from './personas';
import * as groomer from './groomer';
import * as orchestrator from './orchestrator';
import * as orchestratorEngine from './orchestrator-engine';
import * as sessionNotify from './sessionNotify';
import * as autoStart from './autoStart';
import { readMemory } from './ask';
import * as github from './github';
import * as linear from './linear';
import * as repoSpecs from './repoSpecs';
import * as skills from './skills';
import * as repoSettings from './repoSettings';
import * as plugins from './plugins';
import * as autonomous from './autonomous';
import * as conflicts from './conflicts';
import * as prRefresh from './pr-refresh';
import * as prThreads from './pr-threads';
import * as githubReview from './githubReview';
import * as framing from './framing';
import * as terminal from './terminal';
import * as sessionAgents from './sessionAgents';
import * as desktop from './desktop';
import * as scripts from './scripts';
import * as gitActions from './gitActions';
import * as usage from './usage';
import * as resources from './resources';
import * as taskService from './tasks';
import * as mcp from './mcp';
import * as memory from './memory';
import * as worktrees from './worktrees';
import * as voice from './voice';

const app = express();

// ---------- remote access (opt-in LAN mode) ----------
//
// Invariant #1 normally pins the server to 127.0.0.1 with no auth — localhost IS
// the security boundary. The opt-in "Remote Access (LAN)" mode deliberately
// relaxes that so the board is reachable from other machines on the same
// network; to keep it safe it MUST replace the lost boundary with a shared
// token. HTTPS / internet tunneling / multi-user accounts are out of scope for
// v1 (LAN + single shared token only).
const REMOTE_TOKEN_COOKIE = 'ployd_token';
// The cookie's name from before the rename. Still accepted (never set) so a
// phone paired under the old name stays paired after the upgrade.
const LEGACY_REMOTE_TOKEN_COOKIE = 'srpopo_token';

// The port the HTTP server is actually listening on, captured at start()/rebind
// so GET /api/remote-access can build the LAN pairing URL.
let listenPort = 0;

// Non-internal IPv4 addresses of this machine, e.g. ['192.168.1.20']. Cross-
// platform via os.networkInterfaces(); used to build the pairing URL(s).
function lanAddresses(): string[] {
  const out: string[] = [];
  for (const nets of Object.values(os.networkInterfaces())) {
    for (const net of nets || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

// True when a request originates from this same machine. We read the raw socket
// address (never a forwardable header) so a LAN client can't spoof localhost.
// Localhost is always trusted: the Electron window and a local browser must
// never be prompted for a token, and GET /api/remote-access is localhost-only.
function isLocalRequest(req: Request): boolean {
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

// Hand-rolled Cookie header parser — no cookie-parser dependency (invariant:
// express is the only runtime dep). Returns a { name: value } map.
function parseCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const name = part.slice(0, eq).trim();
    if (!name) continue;
    try { out[name] = decodeURIComponent(part.slice(eq + 1).trim()); }
    catch { out[name] = part.slice(eq + 1).trim(); }
  }
  return out;
}

// Constant-time compare of a provided token against the configured secret,
// guarding the length mismatch timingSafeEqual would throw on.
function tokenMatches(provided: string): boolean {
  const expected = db.settings.remoteAccessToken || '';
  if (!expected || !provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// A tiny, dependency-free "enter access token" page served to unauthorized
// top-level navigations from the LAN. It just posts the token back as ?token=
// so the middleware can validate it and set the auth cookie.
function tokenPromptPage(): string {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ployd — Access token</title>
<style>
  :root { color-scheme: dark; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center;
    background: #1a1436; color: #ece9f5;
    font: 15px/1.5 -apple-system, BlinkMacSystemFont, 'Segoe UI', system-ui, sans-serif; }
  .card { width: min(360px, 90vw); background: #241c4a; border: 1px solid #3a2f6b;
    border-radius: 14px; padding: 28px; box-shadow: 0 12px 40px rgba(0,0,0,.35); }
  h1 { font-size: 18px; margin: 0 0 6px; }
  p { margin: 0 0 18px; color: #b7b0d6; font-size: 13px; }
  input { width: 100%; box-sizing: border-box; padding: 10px 12px; border-radius: 8px;
    border: 1px solid #46397f; background: #171132; color: #ece9f5; font-size: 14px; }
  button { margin-top: 14px; width: 100%; padding: 10px 12px; border: 0; border-radius: 8px;
    background: #7c5cff; color: #fff; font-size: 14px; font-weight: 600; cursor: pointer; }
  button:hover { background: #6b4bf0; }
</style></head>
<body><form class="card" onsubmit="event.preventDefault();
    var t=document.getElementById('t').value.trim();
    if(t)location.href='/?token='+encodeURIComponent(t);">
  <h1>Ployd</h1>
  <p>This board is protected. Enter the access token from the host machine's Settings &rsaquo; Remote Access.</p>
  <input id="t" type="password" autofocus placeholder="Access token" autocomplete="off">
  <button type="submit">Unlock</button>
</form></body></html>`;
}

// Drop the `token` query parameter from a URL, preserving everything else (and
// returning a bare path when it was the only parameter). The base passed to URL
// is a throwaway — only the path + remaining query are used, so the redirect
// stays relative and can't be pointed off-origin.
function strippedTokenUrl(originalUrl: string): string {
  let u: URL;
  try { u = new URL(originalUrl, 'http://localhost'); }
  catch { return '/'; }
  u.searchParams.delete('token');
  const qs = u.searchParams.toString();
  return u.pathname + (qs ? `?${qs}` : '');
}

// The remote-access authorization decision, split out from the middleware so it
// is unit-testable without spoofing socket addresses. Reads the configured token
// from db.settings; every request-derived value is passed in. Returns whether to
// allow the request and, when allowing, the Set-Cookie value to persist (only
// when the token didn't already arrive as the cookie).
interface RemoteAuthResult {
  allow: boolean;
  setCookie?: string;
}
function authorizeRemote(input: {
  local: boolean;
  cookieToken: string;
  headerToken: string;
  queryToken: string;
}): RemoteAuthResult {
  // Off by default → today's behavior exactly: no auth (the server is bound to
  // 127.0.0.1 only, so only this machine can reach it anyway).
  if (!db.settings.remoteAccess) return { allow: true };
  // Localhost is always trusted and never prompted.
  if (input.local) return { allow: true };

  const provided = input.cookieToken || input.headerToken || input.queryToken;
  if (provided && tokenMatches(provided)) {
    // If the token came via header or query (not already the cookie), persist it
    // as a cookie so subsequent same-origin fetch AND EventSource requests
    // authenticate automatically — EventSource can't send custom headers, so the
    // cookie is essential for the live SSE board. HttpOnly keeps the secret out
    // of page JS; SameSite=Lax is right for a same-origin app.
    if (input.cookieToken !== provided) {
      return {
        allow: true,
        setCookie: `${REMOTE_TOKEN_COOKIE}=${encodeURIComponent(provided)}; HttpOnly; SameSite=Lax; Path=/`,
      };
    }
    return { allow: true };
  }
  return { allow: false };
}

// ---------- DNS-rebinding defense (invariant #1) ----------
//
// Binding 127.0.0.1 stops other machines from reaching us, but it does NOT stop
// a web page the user happens to visit. In a DNS-rebinding attack `evil.com`
// re-resolves to 127.0.0.1 with a short TTL: the browser then connects to our
// loopback socket while the page's origin is still `evil.com`, so the request is
// same-origin — no CORS, no preflight, and the page can read every response.
// isLocalRequest() sees 127.0.0.1 and waves it through, which hands an arbitrary
// website the whole API (POST /api/terminal/:tid/input alone is a shell).
//
// The socket address can't distinguish the two, but the Host header can: a real
// local client sends `localhost` / `127.0.0.1` / `[::1]`, a rebound one sends the
// attacker's domain. So we allowlist the hosts we actually serve on, and only
// those. This is the second half of the localhost boundary — keep it in front of
// the token gate, the body parser and the static handler.
function isHostAllowed(rawHost: string, remote: boolean, lanIps: string[]): boolean {
  // Strip the port, then the brackets IPv6 literals carry (`[::1]:7777` → `::1`).
  const host = rawHost.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  // No Host at all (HTTP/1.0) is not something a browser or our own clients do.
  if (!host) return false;
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1') return true;
  // The LAN addresses are only served when remote access is on — and a request
  // arriving on one is still subject to the token gate below. A hostname is
  // allowed there too, since the pairing URL is easier to type as `mac.local`
  // than a raw IP, and an attacker can't register the user's own machine name.
  if (!remote) return false;
  if (lanIps.includes(host)) return true;
  const self = os.hostname().toLowerCase().replace(/\.local$/, '');
  return host === self || host === `${self}.local`;
}

function hostAllowed(req: Request): boolean {
  return isHostAllowed(req.headers.host || '', !!db.settings.remoteAccess, lanAddresses());
}

app.use((req: Request, res: Response, next: NextFunction) => {
  if (hostAllowed(req)) return next();
  // 403, not 401: no token can make a wrong Host right, so there is nothing to
  // prompt for. Deliberately terse — don't echo the attacker's host back.
  return err(res, 403, 'Invalid Host header');
});

// Gate every request when remote access is on. Registered before the body
// parser and the static handler so unauthorized LAN clients can't reach either.
app.use((req: Request, res: Response, next: NextFunction) => {
  const cookies = parseCookies(req.headers.cookie);
  const bearer = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || '');
  const decision = authorizeRemote({
    local: isLocalRequest(req),
    cookieToken: cookies[REMOTE_TOKEN_COOKIE] || cookies[LEGACY_REMOTE_TOKEN_COOKIE] || '',
    headerToken: bearer ? bearer[1] : '',
    queryToken: typeof req.query.token === 'string' ? req.query.token : '',
  });

  if (decision.allow) {
    if (decision.setCookie) res.setHeader('Set-Cookie', decision.setCookie);
    // The pairing hand-off puts the token in the query string (tokenPromptPage
    // navigates to /?token=…), which then sticks in browser history, in the
    // address bar and in the Referer of any outbound link — a credential that
    // grants shell access to the host machine, left lying around on whatever
    // phone did the pairing. Now that it's a cookie, bounce to the same URL
    // without it. Only for top-level navigations: an API caller passing ?token=
    // wants its response, not a redirect.
    if (decision.setCookie && typeof req.query.token === 'string' && req.method === 'GET' && !req.path.startsWith('/api/')) {
      return res.redirect(302, strippedTokenUrl(req.originalUrl));
    }
    return next();
  }

  // Unauthorized LAN request: a plain 401 for the API, a token-entry page for a
  // top-level navigation (which then retries with ?token=).
  if (req.path.startsWith('/api/')) {
    return err(res, 401, 'Remote access requires a valid token');
  }
  res.status(401).type('html').send(tokenPromptPage());
});

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(appRoot(), 'public')));

// Read once at boot — package.json never changes underneath a running process.
const appVersion: string = JSON.parse(
  fs.readFileSync(path.join(appRoot(), 'package.json'), 'utf8')
).version;

// Slug + prompt framing live in server/framing.ts so the dispatch route and the
// Autonomous Mode engine build worktree names and framed prompts identically.
const slugify = framing.slugify;

function err(res: Response, code: number, message: string): void {
  res.status(code).json({ error: message });
}

// A worktree-workspace refusal carries its own status (server/worktrees.ts);
// anything else is `fallback`.
function errFrom(res: Response, e: unknown, fallback = 500): void {
  err(res, e instanceof worktrees.WorktreeError ? e.code : fallback, (e as Error).message);
}


// The board-facing view of settings: never leak the raw Linear token, only a
// derived boolean. This is the ONLY shape sent to the UI (GET /api/settings,
// GET /api/state, and the `settings` broadcast); PATCH is the only writer.
function publicSettings(): PublicSettings {
  return {
    notifications: db.settings.notifications,
    sounds: db.settings.sounds,
    linearConfigured: !!(db.settings.linearApiToken && db.settings.linearApiToken.trim()),
    maxParallelSessions: db.settings.maxParallelSessions,
    detachedRuns: !!db.settings.detachedRuns,
    detachedRunsSupported: process.platform !== 'win32',
    installedPlugins: plugins.sanitize(db.settings.installedPlugins),
    mergeStrategy: db.settings.mergeStrategy,
    autoResolveConflicts: !!db.settings.autoResolveConflicts,
    minMergeGrade: db.settings.minMergeGrade,
    codeReview: db.settings.codeReview,
    assignPrToSelf: !!db.settings.assignPrToSelf,
    remoteAccess: !!db.settings.remoteAccess,
    // Derived boolean only — the raw token never leaves the localhost-only
    // GET /api/remote-access endpoint.
    remoteAccessConfigured: !!(db.settings.remoteAccessToken && db.settings.remoteAccessToken.trim()),
    customModels: db.settings.customModels || [],
    memory: !!db.settings.memory,
    defaultEditor: db.settings.defaultEditor || '',
    resourceMonitor: !!db.settings.resourceMonitor,
    // On unless explicitly turned off, matching the arg builder's own reading of
    // the flag (server/agents/claude.ts) so the checkbox can't disagree with it.
    isolateMcpServers: db.settings.isolateMcpServers !== false,
    sessionMemoryMb: db.settings.sessionMemoryMb ?? 'auto',
    // Derived, so the board can show what "Auto" means on this machine today.
    sessionMemoryAutoMb: runner.autoSessionMemoryMb(),
    notifySessions: db.settings.notifySessions !== false,
    sessionAgents: db.settings.sessionAgents || [],
    sessionAgentsFound: sessionAgents.availability(db.settings.sessionAgents),
    voiceModel: voice.sanitizeModel(db.settings.voiceModel),
    voiceLanguage: voice.sanitizeLanguage(db.settings.voiceLanguage),
  };
}

// Coerce the board's custom-model list into clean, storable entries: each needs a
// stable id, a non-empty label + model, and a string→string env map. Anything
// malformed is dropped rather than trusted, and ANTHROPIC_API_KEY is stripped
// from env here too (invariant #2) so it can never be smuggled back in via a
// custom model. Ids are preserved when the board round-trips them, minted
// otherwise, so editing an existing model doesn't orphan running tasks.
function sanitizeCustomModels(value: unknown): CustomModel[] {
  if (!Array.isArray(value)) return [];
  const out: CustomModel[] = [];
  const seenIds = new Set<string>();
  for (const raw of value.slice(0, 50)) {
    if (!raw || typeof raw !== 'object') continue;
    const entry = raw as Record<string, unknown>;
    const label = String(entry.label ?? '').trim().slice(0, 80);
    const model = String(entry.model ?? '').trim().slice(0, 400);
    if (!label || !model) continue;
    let mid = String(entry.id ?? '').trim();
    if (!mid || seenIds.has(mid)) mid = id();
    seenIds.add(mid);
    const env: Record<string, string> = {};
    if (entry.env && typeof entry.env === 'object') {
      for (const [k, v] of Object.entries(entry.env as Record<string, unknown>)) {
        const key = k.trim();
        // Invariant #2: never let a custom model reintroduce an Anthropic API key.
        if (!key || key === 'ANTHROPIC_API_KEY') continue;
        env[key.slice(0, 200)] = String(v ?? '').slice(0, 2000);
      }
    }
    out.push({ id: mid, label, model, env });
  }
  return out;
}

// Capacity gating (max parallel `claude` children) lives in the task service so
// the REST routes and the MCP server enforce the same cap; these thin aliases
// keep the existing call sites readable.
const atCapacity = taskService.atCapacity;
const capacityError = taskService.capacityError;

// Map a linear.ts failure reason to an HTTP status + user-facing message.
function linearFail(res: Response, reason: linear.LinearReason): void {
  const map: Record<linear.LinearReason, [number, string]> = {
    'no-token': [400, 'Add your Linear API key in Settings first'],
    unauthorized: [401, 'Linear rejected the API key — check it in Settings'],
    'not-found': [404, 'Linear issue not found'],
    error: [502, 'Could not reach Linear — try again'],
  };
  const [code, message] = map[reason] || [502, 'Linear request failed'];
  err(res, code, message);
}

// Is a marketplace plugin currently installed?
function pluginInstalled(pluginId: string): boolean {
  return plugins.sanitize(db.settings.installedPlugins).includes(pluginId);
}

// Normalize the "where do spawned tasks land" knob; anything unknown → backlog.
function sanitizeTarget(value: unknown): GroomingTarget {
  return value === 'ready' || value === 'auto' ? value : 'backlog';
}

// Build a grooming card (draft) from a composed idea — the single source of
// truth for the card's shape, shared by POST /api/groomings and the Linear
// import path. The caller decides whether to run it right away.
function createGrooming(repo: Repo, idea: string, body: Record<string, unknown>, extra?: Partial<Grooming>): Grooming {
  // The workspace's "Brief an Idea" defaults fill in only what the caller left
  // out — `'key' in body`, not truthiness, so an explicit value always wins.
  const ws = repoSettings.forRepo(repo.id);
  const model = 'model' in body ? body.model : ws.groomModel;
  const target = 'target' in body ? body.target : ws.groomTarget;
  const grooming: Grooming = {
    id: id(),
    title: groomer.deriveTitle(idea),
    idea,
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    model: (model as string) || 'default',
    target: sanitizeTarget(target),
    branchName: body.branchName ? String(body.branchName).trim() : null,
    status: 'draft',
    sessionId: null,
    resolvedModel: null,
    costUsd: 0,
    numTurns: null,
    durationMs: null,
    runCount: 0,
    activeSubagents: 0,
    lastOutcome: null,
    lastError: null,
    questions: [],
    taskIds: [],
    archived: false,
    createdAt: now(),
    updatedAt: now(),
    startedAt: null,
    finishedAt: null,
    ...extra,
  };
  db.groomings.push(grooming);
  save();
  broadcast({ type: 'grooming', grooming });
  return grooming;
}

// Create the tasks a finished grooming proposed. Where they land follows the
// card's target: always backlog, always ready, or (auto) the session's own
// per-task `ready` judgment. Returns the new task ids for grooming.taskIds.
function spawnGroomedTasks(grooming: Grooming, specs: GroomSpec[]): string[] {
  const ids: string[] = [];
  const taken = new Set<string>();
  for (const t of db.tasks) {
    if (t.repoId !== grooming.repoId) continue;
    if (t.branch) taken.add(t.branch);
    if (t.branchName) taken.add(t.branchName);
  }
  for (const spec of specs) {
    // A spec that builds on an earlier one is stacked on that task: it waits
    // for it and is cut from its branch (worktrees.prepareCheckout). Specs come
    // in order, so the earlier task already has its id.
    const stackedOn = spec.stackedOn != null ? ids[spec.stackedOn] || null : null;
    // "Groom & work" starts each task by itself (server/autoStart.ts), except raw
    // session output that was kept as a prompt: a person must read that first.
    const startNow = !!grooming.startTasks && !spec.unstructured;
    const status =
      grooming.startTasks ? (startNow ? 'ready' : 'backlog')
      : grooming.target === 'ready' ? 'ready'
      : grooming.target === 'auto' && spec.ready ? 'ready'
      : 'backlog';
    // grooming spawns Claude tasks; the user can switch a card's agent later.
    const agent: TaskAgent = 'claude';
    const task: Task = {
      id: id(),
      title: spec.title || grooming.title,
      prompt: spec.prompt,
      brief: grooming.idea, // preserved so the drawer can show idea → prompt
      groomingId: grooming.id,
      repoId: grooming.repoId,
      repoName: grooming.repoName,
      repoPath: grooming.repoPath,
      agent,
      addons: ['pull_request'],
      prDraft: false,
      // Grading in Code Review is opt-in per task (an extra session); the user
      // turns it on when they want this one graded before Validation.
      autoCodeReview: false,
      personas: [],
      autoPersona: false,
      attachments: [],
      useWorktree: true,
      worktreePath: null,
      // A fixed branch name only makes sense when the grooming spawned exactly
      // one task — branches must be unique per worktree. A Linear issue's tasks
      // all keep its branch name (numbered), so Linear links every one of them.
      branchName: grooming.linearIssue && grooming.branchName
        ? linear.uniqueBranch(grooming.branchName, taken)
        : specs.length === 1 ? grooming.branchName : null,
      baseBranch: null,
      branch: null,
      stackedOn,
      // Suggested per the task's own judged complexity, in this agent's own
      // model vocabulary — not simply copied from whichever model ran the
      // grooming session (see server/models.ts).
      model: suggestModel(agent, spec.complexity),
      permissionMode: 'acceptEdits',
      allowedTools: '',
      promptPermissions: true,
      status,
      sessionId: null,
      resolvedModel: null,
      costUsd: 0,
      numTurns: null,
      durationMs: null,
      modelUsage: {},
      runCount: 0,
      activeSubagents: 0,
      lastOutcome: null,
      lastError: null,
      resolvingConflicts: false,
      archived: false,
      createdAt: now(),
      updatedAt: now(),
      startedAt: null,
      finishedAt: null,
    };
    if (grooming.linearIssue) {
      task.linearIssue = { ...grooming.linearIssue, ...(specs.length > 1 ? { partial: true } : {}) };
    }
    if (startNow) task.autoStart = true;
    db.tasks.push(task);
    ids.push(task.id);
    broadcast({ type: 'task', task });
  }
  save();
  return ids;
}

// Kick off (or resume) the read-only grooming session for a card. On a launch
// failure the card is rolled back to draft and the error rethrown for the route
// to report. `resumePrompt` continues a paused (awaiting) session with the
// developer's answers; omit it to start the idea fresh.
function runGrooming(grooming: Grooming, resumePrompt?: string): Grooming {
  try {
    return runner.groom(grooming, {
      onSpawn: (specs) => spawnGroomedTasks(grooming, specs),
      resumePrompt,
    });
  } catch (e) {
    grooming.status = 'draft';
    grooming.lastOutcome = 'error';
    grooming.lastError = (e as Error).message;
    grooming.updatedAt = now();
    save();
    broadcast({ type: 'grooming', grooming });
    throw e;
  }
}

// ---------- health ----------

// Probe one agent CLI for its version; resolves to null when it isn't installed
// (or doesn't answer), so a missing backend is a fact rather than an error.
// spawnCompat (not execFile) so this works on Windows, where these CLIs are
// `.cmd` shims execFile can't launch directly.
function probeAgentBin(bin: string): Promise<string | null> {
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      resolve(value);
    };
    let child;
    try {
      child = spawnCompat(bin, ['--version'], { stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      child.kill();
      finish(null);
    }, 10000);
    child.stdout?.on('data', (chunk) => { out += chunk; });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', (code) => { clearTimeout(timer); finish(code === 0 ? out.trim() : null); });
  });
}

// Health reports every agent backend, not just Claude: any one CLI is enough to
// run a task, so `ok` means "at least one backend is available" — a Codex-only or
// Grok-only install is healthy.
app.get('/api/health', async (req: Request, res: Response) => {
  const [claudeVersion, codexVersion, grokVersion, user] = await Promise.all([
    probeAgentBin(runner.CLAUDE_BIN),
    probeAgentBin(runner.CODEX_BIN),
    probeAgentBin(runner.GROK_BIN),
    git.userName(),
  ]);
  const ok = !!(claudeVersion || codexVersion || grokVersion);
  res.json({
    ok,
    claude: claudeVersion,
    codex: codexVersion,
    grok: grokVersion,
    error: ok ? null : `No agent CLI found (${runner.CLAUDE_BIN}, ${runner.CODEX_BIN}, ${runner.GROK_BIN})`,
    node: process.version,
    version: appVersion,
    // Only so the home screen can say hello by name (git config user.name).
    // Local, already on this machine, and never sent anywhere.
    user,
  });
});

// ---------- state / events ----------

app.get('/api/state', (req: Request, res: Response) => {
  // A checkout deleted since the last sweep shows as missing on the first paint.
  worktrees.refreshMissing();
  res.json({
    repos: db.repos,
    // Annotate each task with any live permission prompts so a board that loads
    // (or reconnects) mid-run immediately shows what's waiting on the user.
    tasks: db.tasks
      .filter((t) => !t.archived)
      .map((t) => ({
        ...t,
        pendingPermissions: permissions.listForTask(t.id),
        autoApprovePermissions: permissions.isAutoApprove(t.id),
        // GitHub plugin: the last swept unresolved-thread count (in memory only).
        unresolvedThreads: prThreads.get(t.id),
      })),
    groomings: db.groomings.filter((g) => !g.archived),
    orchestrations: db.orchestrations.filter((o) => !o.archived),
    settings: publicSettings(),
    // Live autonomous-session snapshot so a reconnecting board rebuilds its banner
    // (like pendingPermissions above, this is process-local and never persisted).
    autonomous: autonomous.status(),
  });
});

app.get('/api/events', (req: Request, res: Response) => sse(req, res));

// ---------- MCP server ----------

// Board control over MCP's Streamable HTTP transport, live for as long as
// Ployd is running. An outside MCP client (e.g. `claude mcp add --transport http
// ployd http://127.0.0.1:7777/mcp`) can list/create/dispatch/stop tasks through
// the same code paths as the REST API. See server/mcp.ts; localhost binding is
// the only security boundary, exactly as for /api.
app.post('/mcp', async (req: Request, res: Response) => {
  try {
    await mcp.handlePost(req, res);
  } catch (e) {
    if (!res.headersSent) {
      res.status(500).json({ jsonrpc: '2.0', id: null, error: { code: -32603, message: (e as Error).message } });
    }
  }
});
app.get('/mcp', (req: Request, res: Response) => mcp.handleUnsupported(res));
app.delete('/mcp', (req: Request, res: Response) => mcp.handleUnsupported(res));

// ---------- settings ----------

// User preferences (e.g. desktop notifications). Persisted in db.json and
// broadcast so every connected board — and the Electron shell — stays in sync.
app.get('/api/settings', (req: Request, res: Response) => res.json(publicSettings()));

app.patch('/api/settings', (req: Request, res: Response) => {
  if ('notifications' in req.body) db.settings.notifications = !!req.body.notifications;
  if ('sounds' in req.body) db.settings.sounds = !!req.body.sounds;
  // The Linear token is a secret: accept it here (trimmed) but never echo it back.
  if ('linearApiToken' in req.body) db.settings.linearApiToken = String(req.body.linearApiToken || '').trim();
  if ('maxParallelSessions' in req.body) {
    const n = Math.trunc(Number(req.body.maxParallelSessions));
    if (!Number.isFinite(n) || n < 1 || n > 20) {
      return err(res, 400, 'maxParallelSessions must be a whole number between 1 and 20');
    }
    db.settings.maxParallelSessions = n;
  }
  // Detached runs (docs/specs/detached-runner.md): read when a run starts, so
  // flipping it never touches a live run. A strict boolean — a stray value must
  // not quietly change how runs survive a quit.
  if ('detachedRuns' in req.body) {
    if (typeof req.body.detachedRuns !== 'boolean') return err(res, 400, 'detachedRuns must be true or false');
    db.settings.detachedRuns = req.body.detachedRuns;
  }
  // Marketplace: the board sends the full desired set of installed plugin ids;
  // unknown ids are dropped so only real plugins can be toggled on.
  if ('installedPlugins' in req.body) db.settings.installedPlugins = plugins.sanitize(req.body.installedPlugins);
  if ('mergeStrategy' in req.body) {
    const strategy = req.body.mergeStrategy;
    if (!['merge', 'squash', 'rebase'].includes(strategy)) {
      return err(res, 400, 'mergeStrategy must be one of merge, squash, rebase');
    }
    db.settings.mergeStrategy = strategy;
  }
  // The Code Review grade Autonomous Mode requires before it merges (1..5).
  if ('minMergeGrade' in req.body) {
    const grade = Math.trunc(Number(req.body.minMergeGrade));
    if (!Number.isFinite(grade) || grade < 1 || grade > 5) {
      return err(res, 400, 'minMergeGrade must be a whole number between 1 and 5');
    }
    db.settings.minMergeGrade = grade;
  }
  // The Code Review stage. A partial object: only the keys sent change.
  if ('codeReview' in req.body) {
    const merged = reviewSettings.merge(db.settings.codeReview, req.body.codeReview);
    if ('error' in merged) return err(res, 400, merged.error);
    db.settings.codeReview = merged.settings;
  }
  // Whether a spawned session inherits the user's own MCP servers. On by default;
  // turning it off is the escape hatch for a workflow that needs them (see
  // mcpIsolationArgs in server/agents/claude.ts).
  if ('isolateMcpServers' in req.body) db.settings.isolateMcpServers = !!req.body.isolateMcpServers;
  // The per-session heap budget: 'auto' (derived from this machine), 0 (no
  // budget), or a size in MB. The floor is deliberately generous — a too-small
  // budget would fail every run, which is worse than the problem it solves.
  if ('sessionMemoryMb' in req.body) {
    const raw = req.body.sessionMemoryMb;
    if (raw === 'auto') {
      db.settings.sessionMemoryMb = 'auto';
    } else {
      const mb = Math.trunc(Number(raw));
      if (!Number.isFinite(mb) || mb < 0 || (mb > 0 && mb < 512) || mb > 65536) {
        return err(res, 400, "sessionMemoryMb must be 'auto', 0 (no budget), or between 512 and 65536 MB");
      }
      db.settings.sessionMemoryMb = mb;
    }
  }
  // Session notices (server/sessionNotify.ts). Strictly a boolean: this one
  // decides whether Ployd types into a live shell, so a stray value is refused
  // rather than coerced. Turning it off drops whatever is still queued.
  if ('notifySessions' in req.body) {
    if (typeof req.body.notifySessions !== 'boolean') return err(res, 400, 'notifySessions must be true or false');
    db.settings.notifySessions = req.body.notifySessions;
    if (!db.settings.notifySessions) sessionNotify.clear();
  }
  if ('autoResolveConflicts' in req.body) db.settings.autoResolveConflicts = !!req.body.autoResolveConflicts;
  if ('assignPrToSelf' in req.body) db.settings.assignPrToSelf = !!req.body.assignPrToSelf;
  if ('memory' in req.body) db.settings.memory = !!req.body.memory;
  // The opt-in resource monitor. Turning it off also drops the cached sample and
  // CPU baselines, so re-enabling starts from a fresh delta rather than a stale one.
  if ('resourceMonitor' in req.body) {
    db.settings.resourceMonitor = !!req.body.resourceMonitor;
    if (!db.settings.resourceMonitor) resources.reset();
  }
  // The "Open in IDE" quick action's editor. Only a known catalog id sticks;
  // an empty string clears it (back to the button asking which editor to use).
  if ('defaultEditor' in req.body) {
    const id = String(req.body.defaultEditor || '').trim();
    if (!id || desktop.EDITORS.some((e) => e.id === id)) db.settings.defaultEditor = id;
  }
  // Custom models (e.g. Amazon Bedrock): the board sends the full desired list;
  // we sanitize it into clean entries (invalid rows dropped, API key stripped).
  if ('customModels' in req.body) db.settings.customModels = sanitizeCustomModels(req.body.customModels);
  // Custom session agents: the board sends the full desired list; malformed rows
  // are dropped, like custom models (server/sessionAgents.ts).
  if ('sessionAgents' in req.body) db.settings.sessionAgents = sessionAgents.sanitize(req.body.sessionAgents);
  // Voice Input: an unknown model or language is a 400, not silently dropped,
  // because the card only ever sends values it was offered.
  if ('voiceModel' in req.body) {
    const v = req.body.voiceModel;
    if (v !== '' && voice.sanitizeModel(v) !== v) return err(res, 400, 'Unknown voice model');
    db.settings.voiceModel = v;
  }
  if ('voiceLanguage' in req.body) {
    const v = String(req.body.voiceLanguage ?? '');
    if (voice.sanitizeLanguage(v) !== v) return err(res, 400, 'voiceLanguage must be "auto" or a language code such as "en"');
    db.settings.voiceLanguage = v;
  }

  // Remote access: rotate the token on request (revokes all remote sessions),
  // then apply the on/off toggle — generating a token lazily when first enabling
  // so LAN binding is never exposed without the gate active. A change to the
  // toggle re-binds the live server (LAN vs localhost) below.
  if (req.body.regenerateRemoteToken === true) {
    db.settings.remoteAccessToken = crypto.randomBytes(24).toString('hex');
  }
  let rebindNeeded = false;
  if ('remoteAccess' in req.body) {
    const enabled = !!req.body.remoteAccess;
    if (enabled && !db.settings.remoteAccessToken) {
      db.settings.remoteAccessToken = crypto.randomBytes(24).toString('hex');
    }
    if (enabled !== db.settings.remoteAccess) rebindNeeded = true;
    db.settings.remoteAccess = enabled;
  }

  save();
  const settings = publicSettings();
  broadcast({ type: 'settings', settings });
  // Re-bind only AFTER this response has flushed: rebind() force-closes every live
  // connection (including this request's own socket), so doing it inline would
  // truncate the reply the local board is waiting on.
  if (rebindNeeded) res.on('finish', () => rebind());
  res.json(settings);
});

// The raw token + full LAN pairing URL(s). Localhost-only: this is the single
// place the secret is exposed, and only to an already-trusted local connection
// (the desktop app / a local browser) — never to the LAN, never in a broadcast.
app.get('/api/remote-access', (req: Request, res: Response) => {
  if (!isLocalRequest(req)) return err(res, 403, 'Only available on this machine');
  const token = db.settings.remoteAccessToken || '';
  const lan = lanAddresses();
  const urls = token ? lan.map((ip) => `http://${ip}:${listenPort}/?token=${token}`) : [];
  res.json({
    enabled: !!db.settings.remoteAccess,
    token,
    lan,
    url: urls[0] || null,
    urls,
  });
});

// Catalog of optional task behaviors the UI renders as checkboxes.
app.get('/api/addons', (req: Request, res: Response) => res.json(addons.catalog()));

// Catalog of expert personas the UI renders as selectable role checkboxes.
app.get('/api/personas', (req: Request, res: Response) => res.json(personas.catalog()));

// Marketplace catalog. `installed` is the current set so the UI can render each
// plugin as installed/available; installing/uninstalling goes through PATCH
// /api/settings (installedPlugins), keeping settings' single writer.
app.get('/api/plugins', (req: Request, res: Response) =>
  res.json({ plugins: plugins.catalog(), installed: plugins.sanitize(db.settings.installedPlugins) }));

// ---------- resources ----------

// Live CPU/memory snapshot for this app and the agent sessions it spawned (see
// server/resources.ts). Poll-based: the board asks for it while its monitor chip
// is visible, and snapshots are cached briefly so several boards share one
// sample. Returns `{ enabled: false }` — not an error — while the feature is off
// in Settings, which is also what tells the board to hide the chip.
app.get('/api/resources', async (req: Request, res: Response) => {
  try {
    res.json(await resources.snapshot());
  } catch (e) {
    err(res, 500, `Could not sample resources: ${(e as Error).message}`);
  }
});

// ---------- usage ----------

// Local spend/token dashboard (Settings → Usage): aggregates the append-only
// usage ledger (server/usage.ts) by period, model, and repo. `period` is one of
// '7d' | '30d' | '90d' | 'all' (default '30d'); `repoId` optionally scopes to
// one repo/project.
app.get('/api/usage', (req: Request, res: Response) => {
  const period = typeof req.query.period === 'string' ? req.query.period : undefined;
  const repoId = typeof req.query.repoId === 'string' && req.query.repoId ? req.query.repoId : undefined;
  res.json(usage.computeSummary({ period, repoId }));
});

// ---------- autonomous mode (marketplace plugin) ----------

// The safe, UI-facing session snapshot (mirrors the /api/state annotation).
app.get('/api/autonomous', (req: Request, res: Response) => res.json(autonomous.status()));

// Start an autonomous session for one repo, capped at a dollar budget. Gated on
// the plugin being installed; one session at a time (a second start is a 409).
app.post('/api/autonomous/start', async (req: Request, res: Response) => {
  if (!plugins.sanitize(db.settings.installedPlugins).includes('autonomous')) {
    return err(res, 400, 'Install the Autonomous Mode plugin first');
  }
  const repo = getRepo(req.body.repoId);
  if (!repo) return err(res, 400, 'Unknown repo');
  const budgetUsd = Number(req.body.budgetUsd);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0 || budgetUsd > 1000) {
    return err(res, 400, 'budgetUsd must be a number between 0 and 1000');
  }
  if (autonomous.isActive()) return err(res, 409, 'Autonomous mode is already running');
  const reviewMode = !!req.body.reviewMode;
  try {
    res.json(await autonomous.start({ repoId: repo.id, budgetUsd, reviewMode }));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Stop the active session: stop starting new tasks, let in-flight runs finish.
app.post('/api/autonomous/stop', (req: Request, res: Response) => res.json(autonomous.stop()));

// ---------- repos ----------

app.post('/api/repos', async (req: Request, res: Response) => {
  const raw = String(req.body.path || '').trim();
  if (!raw) return err(res, 400, 'path is required');
  const repoPath = raw.replace(/^~(?=\/|$)/, process.env.HOME || '~');
  if (!fs.existsSync(repoPath)) return err(res, 400, `Path does not exist: ${repoPath}`);
  if (!(await git.isGitRepo(repoPath))) return err(res, 400, `Not a git repository: ${repoPath}`);
  if (db.repos.some((r) => r.path === repoPath)) return err(res, 409, 'Repo already added');

  const repo = {
    id: id(),
    path: repoPath,
    name: await git.displayName(repoPath),
    branch: await git.currentBranch(repoPath),
    addedAt: now(),
  };
  db.repos.push(repo);
  save();
  broadcast({ type: 'repos', repos: db.repos });
  res.json(repo);
});

// Reorders the repos list to match the given id sequence. Both places that
// render repos (the Workspaces grid, the Manage Repositories list) render
// `db.repos` in array order and nothing else sorts it, so persisting a
// drag-and-drop reorder is just rewriting this array.
app.post('/api/repos/reorder', (req: Request, res: Response) => {
  const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : null;
  if (!order || order.length !== db.repos.length || new Set(order).size !== order.length ||
      !order.every((rid: string) => db.repos.some((r) => r.id === rid))) {
    return err(res, 400, 'order must list every current repo id exactly once');
  }
  const byId = new Map(db.repos.map((r) => [r.id, r]));
  db.repos = order.map((rid: string) => byId.get(rid)!);
  save();
  broadcast({ type: 'repos', repos: db.repos });
  res.json({ ok: true, repos: db.repos });
});

// Per-workspace settings (server/repoSettings.ts): the repo's branch-naming
// convention and the defaults new tasks / groomings here are prefilled with.
// Scope is settings only — a repo's name and path stay immutable.
//
// The body's `settings` replaces the stored object wholesale rather than being
// deep-merged, so the modal can turn a field back off simply by omitting it; a
// sanitized result with nothing in it deletes the key entirely, which is what
// makes "Reset to app defaults" return the workspace to Ployd's own defaults.
app.patch('/api/repos/:id', (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const raw = req.body?.settings;
  if (raw !== undefined && (typeof raw !== 'object' || raw === null || Array.isArray(raw))) {
    return err(res, 400, 'settings must be an object');
  }
  const settings = repoSettings.sanitize(raw);
  if (repoSettings.configured(settings)) repo.settings = settings;
  else delete repo.settings;
  save();
  broadcast({ type: 'repos', repos: db.repos });
  res.json(repo);
});

// Live lookup of the repo's current checked-out branch — refreshed on demand
// (e.g. when the New Task / Brief modals open) rather than the snapshot taken
// when the repo was added, which can go stale as the user switches branches.
app.get('/api/repos/:id/branch', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const [branch, remoteUrl, ab] = await Promise.all([
    git.currentBranch(repo.path),
    git.remoteWebUrl(repo.path),
    git.aheadBehind(repo.path),
  ]);
  res.json({ branch, remoteUrl, ahead: ab?.ahead ?? null, behind: ab?.behind ?? null });
});

// The repo's local branches (plus the current one), so the New Task / Brief
// modals can offer a base-branch picker instead of always cutting from HEAD.
app.get('/api/repos/:id/branches', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  res.json(await git.listBranches(repo.path));
});

// Create a new branch off the repo's current HEAD (or an explicit `from`) and
// check it out, so the user can spin up a fresh branch from the board and base
// tasks on it. Refreshes the repo's stored branch snapshot and re-lists.
app.post('/api/repos/:id/branches', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const name = String(req.body?.name || '').trim();
  if (!name) return err(res, 400, 'Branch name is required');
  const from = req.body?.from ? String(req.body.from).trim() : null;
  try {
    repo.branch = await git.createBranch(repo.path, name, from);
    save();
    broadcast({ type: 'repos', repos: db.repos });
    res.json(await git.listBranches(repo.path));
  } catch (e) {
    err(res, 400, (e as Error).message);
  }
});

// Live worktree list for a repo, sourced from `git worktree list` (ground
// truth) rather than stored task.worktreePath values, which can go stale.
app.get('/api/repos/:id/worktrees', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  worktrees.refreshMissing();
  const entries = await git.listWorktrees(repo.path);
  const list: WorktreeInfo[] = entries.map((e) => {
    // A shared card points at its workspace's checkout without owning it, so it
    // is never reported as the owner.
    const task = db.tasks.find((t) => t.worktreePath === e.path && !worktrees.sharesWorktree(t));
    const ws = worktrees.byPath(repo, e.path);
    return {
      path: e.path,
      branch: e.branch,
      dirty: e.dirty,
      files: e.files,
      ahead: e.ahead,
      behind: e.behind,
      taskId: task?.id ?? null,
      taskTitle: task?.title ?? null,
      taskStatus: task?.status ?? null,
      workspaceId: ws?.id ?? null,
      workspaceName: ws?.name ?? null,
    };
  });
  res.json({ worktrees: list });
});

// Removes a worktree by path, e.g. from the Workspace popover's live list.
// Unlike POST /api/tasks/:id/worktree/remove (which only clears a task's own
// worktree), this also handles orphaned worktrees that have no owning task
// (task deleted/archived while the worktree survived, or one created outside
// Ployd). The path is checked against `git worktree list` for the repo
// first so this can't be pointed at an arbitrary filesystem path.
app.post('/api/repos/:id/worktrees/remove', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const wtPath = String(req.body?.path || '');
  if (worktrees.byPath(repo, wtPath)) return err(res, 409, 'This worktree is a workspace; remove it from the workspace instead');
  const live = await git.listWorktrees(repo.path);
  const task = db.tasks.find((t) => t.worktreePath === wtPath && t.repoId === repo.id && !worktrees.sharesWorktree(t));
  // Either a worktree git still knows about, or one this server recorded on a
  // task — never a path the client made up. A task-owned path that git no
  // longer lists is stale rather than unknown, and clearing it is exactly what
  // this route is for.
  if (!live.some((w) => w.path === wtPath) && !task) return err(res, 404, 'Worktree not found');
  if (task && runner.isRunning(task.id)) return err(res, 409, 'Stop the task first');
  try {
    const { leftover } = await git.removeWorktree(repo.path, wtPath);
    if (task) {
      task.worktreePath = null;
      task.updatedAt = now();
      broadcast({ type: 'task', task });
    }
    save();
    res.json({ ok: true, leftover });
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// ---------- worktree workspaces (docs/specs/worktree-workspaces.md) ----------

// The repo + workspace a `/api/repos/:id/worktrees/:wid/...` route acts on, or
// null after answering 404.
function workspaceFor(req: Request, res: Response): { repo: Repo; wt: RepoWorktree } | null {
  const repo = getRepo(req.params.id);
  if (!repo) { err(res, 404, 'Repo not found'); return null; }
  const wt = worktrees.find(repo.id, req.params.wid);
  if (!wt) { err(res, 404, 'Worktree not found'); return null; }
  return { repo, wt };
}

// The branches a new worktree workspace can open: local ones (with where each
// is checked out) and the ones only on origin. `?fetch=1` fetches origin first.
app.get('/api/repos/:id/worktree-branches', async (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  let fetchError: string | null = null;
  if (req.query.fetch === '1') {
    try { await git.fetchOrigin(repo.path); } catch (e) { fetchError = (e as Error).message; }
  }
  const c = await git.branchCandidates(repo.path);
  const own = new Set(worktrees.list(repo).map((w) => w.branch));
  const root = path.normalize(repo.path);
  const cardPaths = new Set(db.tasks.filter((t) => t.repoId === repo.id && t.worktreePath && !worktrees.sharesWorktree(t))
    .map((t) => path.normalize(t.worktreePath as string)));
  res.json({
    current: c.current,
    local: c.local.map((b) => ({
      name: b.name,
      where: own.has(b.name) ? 'workspace'
        : !b.checkedOutAt ? null
          : path.normalize(b.checkedOutAt) === root ? 'root'
            : cardPaths.has(path.normalize(b.checkedOutAt)) ? 'card' : 'worktree',
      path: b.checkedOutAt,
    })),
    remote: c.remote,
    fetchError,
  });
});

// The open pull request of an existing branch, if any, and the branch it merges
// into — so the New Worktree dialog can preselect "Pull request into". The name
// goes to `gh` as an argv value (no shell); a leading dash or a control
// character is refused so it can't read as a flag.
app.get('/api/repos/:id/branch-pr', async (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const branch = String(req.query.branch || '').trim();
  // eslint-disable-next-line no-control-regex
  if (!branch || branch.length > 250 || branch.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(branch)) {
    return err(res, 400, 'Invalid branch name');
  }
  res.json({ pr: await github.openPrForBranch(repo.path, branch) });
});

// Create a worktree workspace: a new branch cut from `base` (or HEAD), or an
// existing branch checked out in its own worktree.
app.post('/api/repos/:id/worktrees', async (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  try {
    res.json(await worktrees.create(repo, req.body || {}));
  } catch (e) {
    errFrom(res, e);
  }
});

// Save the order the sidebar was dragged into.
app.post('/api/repos/:id/worktrees/reorder', (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  try {
    res.json({ ok: true, worktrees: worktrees.reorder(repo, req.body?.order) });
  } catch (e) {
    errFrom(res, e);
  }
});

app.patch('/api/repos/:id/worktrees/:wid', (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  try {
    res.json(worktrees.update(found.repo, found.wt, req.body || {}));
  } catch (e) {
    errFrom(res, e);
  }
});

// Remove the checkout and the record (the branch stays). `force` discards
// uncommitted changes; without it a dirty checkout is a 409.
app.delete('/api/repos/:id/worktrees/:wid', async (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  const force = !!(req.body?.force || req.query.force === '1');
  try {
    res.json({ ok: true, ...(await worktrees.remove(found.repo, found.wt, { force, isLive: runner.isRunning })) });
  } catch (e) {
    errFrom(res, e);
  }
});

// Fast-forward the workspace branch from origin (stacked PRs merged on GitHub).
app.post('/api/repos/:id/worktrees/:wid/sync', async (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  try {
    res.json(await worktrees.sync(found.wt));
  } catch (e) {
    errFrom(res, e);
  }
});

// Rebase every stacked card onto its parent branch. A conflicting card is left
// as it was; with autoResolveConflicts on, its session is resumed to fix it,
// exactly like a PR conflict.
app.post('/api/repos/:id/worktrees/:wid/restack', async (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  try {
    const results = await worktrees.restack(found.wt, runner.isRunning);
    if (db.settings.autoResolveConflicts) {
      for (const r of results) {
        if (r.status !== 'conflict' || atCapacity()) continue;
        const task = getTask(r.taskId);
        if (task && conflicts.resolveConflicts(task)) r.reason = `${r.reason || 'conflict'} (resolving it in the card's session)`;
      }
    }
    res.json({ results });
  } catch (e) {
    errFrom(res, e);
  }
});

app.get('/api/repos/:id/worktrees/:wid/pr', async (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  res.json(await worktrees.prFor(found.wt));
});

// Push the workspace branch and open its PR against the workspace's base.
app.post('/api/repos/:id/worktrees/:wid/pr', async (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  try {
    res.json(await worktrees.openPr(found.wt, { draft: !!req.body?.draft }));
  } catch (e) {
    errFrom(res, e);
  }
});

app.post('/api/repos/:id/worktrees/:wid/pr/merge', async (req: Request, res: Response) => {
  const found = workspaceFor(req, res);
  if (!found) return;
  let result;
  try { result = await worktrees.mergePr(found.wt); } catch (e) { return errFrom(res, e); }
  if (!result.ok) return err(res, 502, result.message || 'Could not merge the pull request');
  res.json({ ok: true, alreadyMerged: !!result.alreadyMerged });
});

// Resolves the checkout a "work on this here" action targets: the repo root by
// default, or one of its live worktrees. Anything else is rejected — the board
// only ever sends a path it got from `git worktree list`, and re-checking it here
// keeps these routes from being pointed at an arbitrary filesystem location.
// Returns null when the path isn't a checkout of this repo.
async function resolveRepoTarget(repo: Repo, rawPath: unknown): Promise<string | null> {
  const target = rawPath ? String(rawPath) : repo.path;
  if (target === repo.path) return target;
  const live = await git.listWorktrees(repo.path);
  return live.some((w) => w.path === target) ? target : null;
}

// Brings back the shell sessions that were open when the server last stopped
// (see server/terminal.ts). Each saved checkout goes through the same check the
// terminal routes use: its repo must still be registered, the path must be the
// repo root or one of its live worktrees, and the directory must still exist.
// Anything else is skipped, so the saved list can't open a shell anywhere a
// route couldn't.
async function restoreTerminalSessions(): Promise<terminal.Summary[]> {
  return terminal.restore(async (repoId, cwd) => {
    const repo = getRepo(repoId);
    if (!repo) return null;
    const target = await resolveRepoTarget(repo, cwd);
    if (!target) return null;
    try {
      return fs.statSync(target).isDirectory() ? target : null;
    } catch {
      return null;
    }
  });
}
// Once per process: start() can be called again on a busy port (Electron walks
// a port ladder), and a second pass would spawn every shell twice.
let terminalsRestored = false;
let runsReattached = false;

// Opens an in-app shell session rooted at the repo root or one of its live
// worktrees, so the user can drop into a terminal on the checkout they're
// viewing without leaving Ployd. `kind` boots the shell straight into an
// agent CLI ('claude' | 'codex' | 'grok'), or `kind: 'custom'` + `agentId` into
// one of the user's own agents from Settings. The body names an agent by *id*
// only: its command is looked up in Settings here, an unknown id is refused, and
// a `command` in the body is ignored — so this route can't be handed a command
// line to run (same rule as the Run button's scripts route). Returns the new
// session's summary; the board then streams it via GET /api/terminal/:id/stream.
app.post('/api/repos/:id/terminal', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.body?.path);
  if (!target) return err(res, 404, 'Path not found');
  const kind = req.body?.kind;
  if (kind !== undefined && !terminal.isKind(kind)) return err(res, 400, 'Unknown session kind');
  let agent: SessionAgent | undefined;
  if (kind === 'custom' || req.body?.agentId !== undefined) {
    agent = sessionAgents.find(db.settings.sessionAgents, req.body?.agentId);
    if (!agent) return err(res, 404, 'No such session agent in Settings');
  }
  const cols = Number(req.body?.cols) || 80;
  const rows = Number(req.body?.rows) || 24;
  try {
    res.json(terminal.create({ cwd: target, repoId: repo.id, kind: agent ? 'custom' : kind, agent, cols, rows }));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// ---------- agent skills (the `/name` menu in the task composers) ----------

// The agent skills a checkout can use (server/skills.ts): its own, under
// .claude/skills, .agents/skills or .codex/skills, then the user's under the
// home directory. Feeds the `/` menu in the task composers. Read-only, and the
// checkout goes through resolveRepoTarget like the other checkout routes.
app.get('/api/repos/:id/skills', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.query.path);
  if (!target) return err(res, 404, 'Path not found');
  const list = skills.discover([target, repo.path]);
  res.json({ skills: list.map(({ name, description, source, root }) => ({ name, description, source, root })) });
});

// ---------- voice input (Voice Input plugin, server/voice.ts) ----------

// Speech-to-text runs on this machine (whisper.cpp). The audio is the raw body,
// route-scoped like attachments, so the global JSON parser is untouched.
voice.setModelsDir(path.join(DATA_DIR, 'models'));

app.get('/api/voice', (req: Request, res: Response) => {
  if (!pluginInstalled('voice')) return err(res, 400, 'Install the Voice Input plugin first');
  res.json(voice.status(db.settings));
});

// Downloads one of voice.MODELS (an id, never a URL) into PLOYD_DATA_DIR/models.
// Answers at once; the board polls GET /api/voice for progress.
app.post('/api/voice/models/:id/download', (req: Request, res: Response) => {
  if (!pluginInstalled('voice')) return err(res, 400, 'Install the Voice Input plugin first');
  const r = voice.startDownload(req.params.id);
  if (!r.ok) return err(res, r.status, r.error);
  res.status(202).json(voice.status(db.settings));
});

app.post(
  '/api/voice/transcribe',
  express.raw({ type: ['audio/wav', 'application/octet-stream'], limit: '20mb' }),
  async (req: Request, res: Response) => {
    if (!pluginInstalled('voice')) return err(res, 400, 'Install the Voice Input plugin first');
    const audio = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    try {
      res.json({ text: await voice.transcribe(audio, db.settings) });
    } catch (e) {
      const status = e instanceof voice.VoiceError ? e.status : 500;
      err(res, status, (e as Error).message || 'Transcription failed');
    }
  },
);

// ---------- package scripts (the checkout's own npm/pnpm run targets) ----------

// What the workspace's Run button offers: this checkout's package.json scripts
// and the package manager that runs them. Gated on the Node Scripts plugin, and
// answers `{ manager: null, scripts: [] }` (not an error) for a checkout with no
// package.json — that's what keeps the button hidden for a non-Node repo.
app.get('/api/repos/:id/scripts', async (req: Request, res: Response) => {
  if (!pluginInstalled('node-scripts')) return err(res, 400, 'Install the Node Scripts plugin first');
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.query.path);
  if (!target) return err(res, 404, 'Path not found');
  res.json({ path: target, ...scripts.read(target) });
});

// Runs one of them in a new in-app terminal session on that checkout. The body
// names a *script*; the command is looked up in the checkout's manifest here
// (scripts.commandFor), so this route can't be handed a command line to run.
// The session is a plain shell with the command typed at its prompt, so
// stopping the script leaves the tab alive.
app.post('/api/repos/:id/scripts/run', async (req: Request, res: Response) => {
  if (!pluginInstalled('node-scripts')) return err(res, 400, 'Install the Node Scripts plugin first');
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.body?.path);
  if (!target) return err(res, 404, 'Path not found');
  const command = scripts.commandFor(scripts.read(target), req.body?.script);
  if (!command) return err(res, 404, 'No such script in this checkout');
  const cols = Number(req.body?.cols) || 80;
  const rows = Number(req.body?.rows) || 24;
  try {
    res.json(terminal.create({ cwd: target, repoId: repo.id, command, cols, rows }));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// ---------- quick git actions (the workspace header's Git button) ----------

// The task currently running an agent in `target`, if any. A quick action that
// changes files (pull, commit, stash) is refused while one is: the agent would
// be editing a tree that just moved under it.
function liveTaskIn(target: string): Task | undefined {
  const want = path.resolve(target);
  return db.tasks.find((t) => runner.isRunning(t.id) && path.resolve(t.worktreePath || t.repoPath) === want);
}

// Branch, upstream, ahead/behind, changed files and stash count for the
// checkout in scope: what the Git menu shows before you pick anything.
app.get('/api/repos/:id/git', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.query.path);
  if (!target) return err(res, 404, 'Path not found');
  try {
    res.json({ path: target, busy: liveTaskIn(target)?.title || null, ...(await gitActions.status(target)) });
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Runs one allowlisted operation (gitActions.OPS) on that checkout. The body
// names the op; the argv is fixed server-side, and only a commit's message
// travels from the request, as the value of `-m` through execFile.
app.post('/api/repos/:id/git/:op', async (req: Request, res: Response) => {
  const op = req.params.op;
  if (!gitActions.isOp(op)) return err(res, 404, 'Unknown git action');
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.body?.path);
  if (!target) return err(res, 404, 'Path not found');
  const live = gitActions.touchesWorktree(op) ? liveTaskIn(target) : undefined;
  if (live) return err(res, 409, `"${live.title}" is running in this checkout. Stop it first`);
  try {
    res.json(await gitActions.perform(target, op, { message: req.body?.message }));
  } catch (e) {
    const status = e instanceof gitActions.GitActionError ? e.status : 500;
    err(res, status, (e as Error).message);
  }
});

// ---------- desktop hand-offs (Finder / IDE quick actions) ----------

// What the board needs to label and populate the quick actions: the OS file
// manager's name, and which editors are actually installed on this machine.
app.get('/api/desktop', (req: Request, res: Response) => {
  res.json({
    fileManager: desktop.FILE_MANAGER_LABEL,
    editors: desktop.detect(req.query.refresh === '1'),
    defaultEditor: db.settings.defaultEditor || '',
  });
});

// Reveals a checkout in the OS file manager (Finder / File Explorer / xdg-open).
app.post('/api/repos/:id/reveal', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.body?.path);
  if (!target) return err(res, 404, 'Path not found');
  try {
    desktop.reveal(target);
    res.json({ ok: true, path: target });
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Opens a checkout in the user's IDE — the one named in the request, else the
// configured default. 409 (not 400) when no editor is chosen yet, so the board
// can tell "pick one first" apart from a real failure and open its picker.
app.post('/api/repos/:id/editor', async (req: Request, res: Response) => {
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const target = await resolveRepoTarget(repo, req.body?.path);
  if (!target) return err(res, 404, 'Path not found');
  const editorId = String(req.body?.editor || db.settings.defaultEditor || '').trim();
  if (!editorId) return err(res, 409, 'No editor configured');
  try {
    desktop.openInEditor(editorId, target);
    res.json({ ok: true, path: target, editor: editorId });
  } catch (e) {
    err(res, 400, (e as Error).message);
  }
});

// Every shell session this server is holding, live or exited — what a
// reloading board rebuilds its tabs and sidebar rows from. Status changes
// afterwards arrive as `terminal` events on the SSE bus.
app.get('/api/terminal/sessions', (req: Request, res: Response) => {
  res.json({ sessions: terminal.list() });
});

// Live output for the shell sessions named in `?ids=a,b,c` (SSE). Replays each
// one's buffered screen on connect, then streams raw output as
// `{ id, b64 }` events — `b64: ''` means that shell exited, `gone: true` means
// there is no such session.
//
// One stream for every session on purpose: a browser allows only ~6 concurrent
// connections per host, and a stream per tab would starve the board's own SSE
// feed and the keystroke POSTs. The client reopens it whenever the set of
// mounted sessions changes, repainting from the replay.
app.get('/api/terminal/stream', (req: Request, res: Response) => {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write(': connected\n\n');
  const ids = String(req.query.ids || '').split(',').map((s) => s.trim()).filter(Boolean);
  const offs: Array<() => void> = [];
  for (const sid of ids) {
    const off = terminal.attach(sid, (b64) => res.write(`data: ${JSON.stringify({ id: sid, b64 })}\n\n`));
    if (off) offs.push(off);
    else res.write(`data: ${JSON.stringify({ id: sid, gone: true })}\n\n`);
  }
  const heartbeat = setInterval(() => res.write(': ping\n\n'), 25000);
  req.on('close', () => { clearInterval(heartbeat); for (const off of offs) off(); });
});

// Reorder some sessions among themselves (one checkout's rows in the sidebar).
app.post('/api/terminal/reorder', (req: Request, res: Response) => {
  const order = Array.isArray(req.body?.order) ? req.body.order.map(String) : null;
  if (!order || !terminal.reorder(order)) return err(res, 400, 'order must list existing sessions, each once');
  res.json({ ok: true });
});

app.post('/api/terminal/:tid/input', (req: Request, res: Response) => {
  const ok = terminal.write(req.params.tid, String(req.body?.data ?? ''));
  if (!ok) return err(res, 404, 'Session not found');
  res.json({ ok: true });
});

app.post('/api/terminal/:tid/resize', (req: Request, res: Response) => {
  const cols = Number(req.body?.cols) || 80;
  const rows = Number(req.body?.rows) || 24;
  terminal.resize(req.params.tid, cols, rows);
  res.json({ ok: true });
});

// Kills the shell but keeps the session listed as exited, so its tab goes red
// and its scrollback stays readable.
app.post('/api/terminal/:tid/close', (req: Request, res: Response) => {
  terminal.close(req.params.tid);
  res.json({ ok: true });
});

// Dismisses a session for good (killing it first if it's still alive).
app.delete('/api/terminal/:tid', (req: Request, res: Response) => {
  terminal.remove(req.params.tid);
  res.json({ ok: true });
});

// Unregisters a repo. Without `?force=1` it refuses while the repo still has
// cards on the board (409, with `counts` so the board can say what would go).
// With it, every task, grooming and orchestration of the repo — archived ones
// included — is deleted along with its session log and attachments. Files on
// disk (the repo itself, its worktrees) are never touched. Live work still
// blocks it: stopping a run is the card's job, and a half-dead run would write
// to a task that no longer exists.
app.delete('/api/repos/:id', (req: Request, res: Response) => {
  const repoId = req.params.id;
  const idx = db.repos.findIndex((r) => r.id === repoId);
  if (idx === -1) return err(res, 404, 'Repo not found');
  const tasks = db.tasks.filter((t) => t.repoId === repoId);
  const groomings = db.groomings.filter((g) => g.repoId === repoId);
  const orchestrations = db.orchestrations.filter((o) => o.repoId === repoId);
  const force = req.query.force === '1' || req.query.force === 'true';
  if (!force) {
    const counts = {
      tasks: tasks.filter((t) => !t.archived).length,
      groomings: groomings.filter((g) => !g.archived).length,
      orchestrations: orchestrations.filter((o) => !o.archived).length,
    };
    if (counts.tasks || counts.groomings || counts.orchestrations) {
      return res.status(409).json({
        error: 'Repo has tasks, groomings or orchestrations; confirm to remove them with the repo',
        counts,
      });
    }
  }
  const live = [...tasks, ...groomings, ...orchestrations].some((x) => runner.isRunning(x.id));
  if (live) return err(res, 409, 'Stop the running work in this repo before removing it');
  if (autonomous.status().repoId === repoId) return err(res, 409, 'Stop Autonomous Mode for this repo before removing it');

  for (const t of tasks) {
    removeLog(t.id);
    attachments.removeDir(t.id);
    permissions.forgetTask(t.id);
  }
  for (const g of groomings) removeLog(g.id);
  for (const o of orchestrations) {
    removeLog(o.id);
    orchestratorEngine.forget(o.id);
  }
  const dropRepo = <T extends { repoId: string }>(list: T[]): void => {
    for (let i = list.length - 1; i >= 0; i--) if (list[i].repoId === repoId) list.splice(i, 1);
  };
  dropRepo(db.tasks);
  dropRepo(db.groomings);
  dropRepo(db.orchestrations);
  db.repos.splice(idx, 1);
  memory.removeMemory(repoId);
  save();
  for (const t of tasks) broadcast({ type: 'task-removed', taskId: t.id });
  for (const g of groomings) broadcast({ type: 'grooming-removed', groomingId: g.id });
  for (const o of orchestrations) broadcast({ type: 'orchestration-removed', orchestrationId: o.id });
  broadcast({ type: 'repos', repos: db.repos });
  res.json({ ok: true, removed: { tasks: tasks.length, groomings: groomings.length, orchestrations: orchestrations.length } });
});

// ---------- ask ployd (free-form Q&A about a repo) ----------

// Answer a developer's free-form question about a registered repo by running
// a short, read-only Claude session inside it (see server/ask.ts, runner.ask).
// Ephemeral — never written to db.json — so it responds immediately with an
// id and streams its session over the normal SSE bus (`log` events keyed by
// this id), finishing with a broadcast `ask` event carrying the answer.
app.post('/api/repos/:id/ask', (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const question = String(req.body?.question || '').trim();
  if (!question) return err(res, 400, 'question is required');
  if (atCapacity()) return err(res, 409, capacityError());

  const session: AskSession = {
    id: `ask-${id()}`,
    status: 'running',
    question,
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    model: 'default',
    sessionId: null,
    resolvedModel: null,
    costUsd: 0,
    numTurns: null,
    durationMs: null,
    activeSubagents: 0,
    lastOutcome: null,
    lastError: null,
    updatedAt: now(),
    finishedAt: null,
  };

  try {
    runner.ask(session, question, readMemory(repo.id));
  } catch (e) {
    return err(res, 500, (e as Error).message);
  }
  res.json({ askId: session.id });
});

app.post('/api/asks/:id/stop', (req: Request, res: Response) => {
  if (!runner.stop(req.params.id)) return err(res, 409, 'Ask session is not running');
  res.json({ ok: true });
});

// ---------- project memory ----------
//
// A private, per-repo markdown document of durable learnings, distilled in the
// background after each task that finishes successfully (see
// runner.distillMemory) and injected into grooming sessions for context (see
// groomer.metaPrompt). Lives only under Ployd's own data dir — never inside
// the user's repository (see server/memory.ts).

app.get('/api/repos/:id/memory', (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  res.json(memory.memoryInfo(repo.id));
});

app.put('/api/repos/:id/memory', (req: Request, res: Response) => {
  const repo = getRepo(req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  if (typeof req.body.content !== 'string') return err(res, 400, 'content must be a string');
  memory.writeMemory(repo.id, req.body.content);
  broadcast({ type: 'memory', repoId: repo.id, updatedAt: now() });
  res.json(memory.memoryInfo(repo.id));
});

// ---------- tasks ----------

// What a card sharing a worktree workspace answers when asked for a PR action:
// it commits on the workspace branch, so the workspace owns that PR.
const SHARED_PR_MESSAGE = 'This card works inside a shared worktree; review and merge its PR from the worktree workspace';

app.post('/api/tasks', (req: Request, res: Response) => {
  try {
    res.json(taskService.createTask(req.body));
  } catch (e) {
    errFrom(res, e, 400);
  }
});

// ---------- groomings (idea grooming) ----------

// "Brief an Idea": create a grooming card for a rough idea. The card has its
// own lifecycle (draft → running → finished/failed) and never becomes a task —
// when its read-only session finishes it spawns one or more tasks in Backlog
// (or Ready, per its target). Pass `run: false` to keep it as a draft; by
// default the session starts right away. Gated on the Idea Grooming plugin.
app.post('/api/groomings', (req: Request, res: Response) => {
  if (!pluginInstalled('grooming')) return err(res, 400, 'Install the Idea Grooming plugin first');
  const idea = String(req.body.idea || req.body.brief || '').trim();
  if (!idea) return err(res, 400, 'idea is required');
  const repo = getRepo(req.body.repoId);
  if (!repo) return err(res, 400, 'Unknown repo');
  const run = req.body.run !== false;
  if (run && atCapacity()) return err(res, 409, capacityError());

  try {
    const grooming = createGrooming(repo, idea, req.body);
    if (run) runGrooming(grooming);
    res.json(grooming);
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Start (or re-run) a draft/failed grooming card's read-only session. Like a
// task dispatch, `running` is entered only through the runner, never via PATCH.
app.post('/api/groomings/:id/run', (req: Request, res: Response) => {
  const grooming = getGrooming(req.params.id);
  if (!grooming) return err(res, 404, 'Grooming not found');
  if (runner.isRunning(grooming.id)) return err(res, 409, 'Grooming is already running');
  if (grooming.status === 'finished') return err(res, 409, 'Grooming already finished — brief a new idea instead');
  if (atCapacity()) return err(res, 409, capacityError());
  try {
    res.json(runGrooming(grooming));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Answer the clarifying questions a paused (awaiting) grooming asked, and resume
// its session so it can finish. `answers` is an array of strings aligned to the
// card's `questions`; a blank/missing entry tells the session to use its own
// judgment for that one. Like /run this re-enters `running` through the runner.
app.post('/api/groomings/:id/answers', (req: Request, res: Response) => {
  const grooming = getGrooming(req.params.id);
  if (!grooming) return err(res, 404, 'Grooming not found');
  if (runner.isRunning(grooming.id)) return err(res, 409, 'Grooming is already running');
  if (grooming.status !== 'awaiting' || !grooming.questions.length) {
    return err(res, 409, 'Grooming is not waiting for answers');
  }
  if (!grooming.sessionId) return err(res, 409, 'Grooming session is no longer resumable — run it again');
  if (!Array.isArray(req.body.answers)) return err(res, 400, 'answers must be an array');
  if (atCapacity()) return err(res, 409, capacityError());

  const answers = grooming.questions.map((_, i) => String(req.body.answers[i] ?? '').trim());
  const resumePrompt = groomer.answersPrompt(grooming.questions, answers);
  try {
    res.json(runGrooming(grooming, resumePrompt));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

app.post('/api/groomings/:id/stop', (req: Request, res: Response) => {
  const grooming = getGrooming(req.params.id);
  if (!grooming) return err(res, 404, 'Grooming not found');
  if (!runner.stop(grooming.id)) return err(res, 409, 'Grooming is not running');
  res.json({ ok: true });
});

// Edit a draft's idea/config. Finished cards are immutable history; a running
// card belongs to its live session.
app.patch('/api/groomings/:id', (req: Request, res: Response) => {
  const grooming = getGrooming(req.params.id);
  if (!grooming) return err(res, 404, 'Grooming not found');
  if (runner.isRunning(grooming.id)) return err(res, 409, 'Grooming is running; stop it first');
  if (grooming.status === 'finished') return err(res, 409, 'Grooming already finished');

  if ('idea' in req.body) {
    const idea = String(req.body.idea || '').trim();
    if (!idea) return err(res, 400, 'idea cannot be empty');
    grooming.idea = idea;
    grooming.title = groomer.deriveTitle(idea);
  }
  if ('model' in req.body) grooming.model = String(req.body.model || 'default');
  if ('target' in req.body) grooming.target = sanitizeTarget(req.body.target);
  if ('branchName' in req.body) grooming.branchName = req.body.branchName ? String(req.body.branchName).trim() : null;
  grooming.updatedAt = now();
  save();
  broadcast({ type: 'grooming', grooming });
  res.json(grooming);
});

app.post('/api/groomings/:id/archive', (req: Request, res: Response) => {
  const grooming = getGrooming(req.params.id);
  if (!grooming) return err(res, 404, 'Grooming not found');
  if (runner.isRunning(grooming.id)) return err(res, 409, 'Stop the grooming before archiving');
  grooming.archived = true;
  grooming.updatedAt = now();
  save();
  broadcast({ type: 'grooming-removed', groomingId: grooming.id });
  res.json({ ok: true });
});

// Delete a grooming card outright (its session log goes too). Spawned tasks
// are independent once created — deleting the card never touches them.
app.delete('/api/groomings/:id', (req: Request, res: Response) => {
  const idx = db.groomings.findIndex((g) => g.id === req.params.id);
  if (idx === -1) return err(res, 404, 'Grooming not found');
  if (runner.isRunning(req.params.id)) return err(res, 409, 'Stop the grooming before deleting');
  db.groomings.splice(idx, 1);
  removeLog(req.params.id);
  save();
  broadcast({ type: 'grooming-removed', groomingId: req.params.id });
  res.json({ ok: true });
});

app.get('/api/groomings/:id/logs', (req: Request, res: Response) => {
  const grooming = getGrooming(req.params.id);
  if (!grooming) return err(res, 404, 'Grooming not found');
  res.json({ grooming, events: readLog(grooming.id) });
});

// ---------- orchestrations (goal orchestration) ----------

// Build an orchestration card (draft) for a goal. Mirrors createGrooming: the
// single source of truth for the record's shape, so every entry point (today
// just POST /api/orchestrations) produces an identical card.
function createOrchestration(repo: Repo, goal: string, body: Record<string, unknown>): Orchestration {
  const orchestration: Orchestration = {
    id: id(),
    title: orchestrator.deriveTitle(goal),
    goal,
    repoId: repo.id,
    repoName: repo.name,
    repoPath: repo.path,
    model: (body.model as string) || 'default',
    // Resolved for real at dispatch (see runOrchestration) — a session started
    // while Autonomous Mode owns this repo hands execution over to it.
    mode: 'manual',
    status: 'draft',
    sessionId: null,
    resolvedModel: null,
    costUsd: 0,
    numTurns: null,
    durationMs: null,
    runCount: 0,
    turnCount: 0,
    activeSubagents: 0,
    lastOutcome: null,
    lastError: null,
    note: null,
    watch: [],
    taskIds: [],
    archived: false,
    createdAt: now(),
    updatedAt: now(),
    startedAt: null,
    finishedAt: null,
  };
  db.orchestrations.push(orchestration);
  save();
  broadcast({ type: 'orchestration', orchestration });
  return orchestration;
}

// Kick off (or resume) the orchestrator session for an orchestration. On a launch
// failure the card rolls back to draft and the error is rethrown for the route
// to report — same contract as runGrooming.
function runOrchestration(orchestration: Orchestration, resumePrompt?: string): Orchestration {
  try {
    return runner.orchestrate(orchestration, { resumePrompt });
  } catch (e) {
    orchestration.status = 'draft';
    orchestration.lastOutcome = 'error';
    orchestration.lastError = (e as Error).message;
    orchestration.updatedAt = now();
    save();
    broadcast({ type: 'orchestration', orchestration });
    throw e;
  }
}

// Whether Autonomous Mode is currently driving this repo — which is exactly the
// question "does the orchestrator hand execution off, or dispatch tasks itself?".
function autonomousOwnsRepo(repoId: string): boolean {
  const status = autonomous.status();
  return !!status.active && status.repoId === repoId;
}

// Optionally start an Autonomous Mode session for the orchestration's repo
// before the orchestrator plans anything, so the orchestrator knows to create `ready` tasks
// and let the engine dispatch/review/merge them. Throws (with the same messages
// the /api/autonomous/start route uses) so the caller can surface a 4xx/409.
async function maybeStartAutonomous(orchestration: Orchestration, raw: unknown): Promise<void> {
  if (!raw || typeof raw !== 'object') return;
  if (!pluginInstalled('autonomous')) throw new Error('Install the Autonomous Mode plugin first');
  if (autonomous.isActive()) {
    // Already running: fine if it's this repo (that IS the hand-off), an error
    // otherwise — one session at a time, scoped to one repo.
    if (!autonomousOwnsRepo(orchestration.repoId)) throw new Error('Autonomous mode is already running for another workspace');
    return;
  }
  const opts = raw as { budgetUsd?: unknown; reviewMode?: unknown };
  const budgetUsd = Number(opts.budgetUsd);
  if (!Number.isFinite(budgetUsd) || budgetUsd <= 0) throw new Error('budgetUsd must be a positive number');
  await autonomous.start({ repoId: orchestration.repoId, budgetUsd, reviewMode: !!opts.reviewMode });
}

// "Orchestrate a Goal": create an orchestration card for a high-level goal. The
// card has its own lifecycle (draft → running → waiting/awaiting → finished or
// failed) and never becomes a task — its orchestrator session plans the goal and
// spawns worker tasks on the board. Pass `run: false` to keep it as a draft; by
// default the session starts right away. Gated on the Goal Orchestration plugin.
app.post('/api/orchestrations', async (req: Request, res: Response) => {
  if (!pluginInstalled('orchestration')) return err(res, 400, 'Install the Goal Orchestration plugin first');
  const goal = String(req.body.goal || '').trim();
  if (!goal) return err(res, 400, 'goal is required');
  const repo = getRepo(req.body.repoId);
  if (!repo) return err(res, 400, 'Unknown repo');
  const run = req.body.run !== false;
  if (run && atCapacity()) return err(res, 409, capacityError());

  const orchestration = createOrchestration(repo, goal, req.body);
  if (!run) return res.json(orchestration);
  try {
    await maybeStartAutonomous(orchestration, req.body.autonomous);
  } catch (e) {
    return err(res, 409, (e as Error).message);
  }
  try {
    orchestration.mode = autonomousOwnsRepo(orchestration.repoId) ? 'autonomous' : 'manual';
    res.json(runOrchestration(orchestration));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Start (or re-run) a draft/failed orchestration's orchestrator session. Optionally
// hands execution to Autonomous Mode first (`autonomous: { budgetUsd, reviewMode }`).
// Like a task dispatch, `running` is entered only through the runner, never via PATCH.
app.post('/api/orchestrations/:id/run', async (req: Request, res: Response) => {
  const orchestration = getOrchestration(req.params.id);
  if (!orchestration) return err(res, 404, 'Orchestration not found');
  if (runner.isRunning(orchestration.id)) return err(res, 409, 'Orchestration is already running');
  if (orchestration.status === 'finished') return err(res, 409, 'Orchestration already finished — start a new goal instead');
  if (atCapacity()) return err(res, 409, capacityError());
  try {
    await maybeStartAutonomous(orchestration, req.body && req.body.autonomous);
  } catch (e) {
    return err(res, 409, (e as Error).message);
  }
  try {
    // A re-run re-plans from scratch, so stop watching whatever the old session
    // was waiting on before the new one takes over.
    orchestratorEngine.forget(orchestration.id);
    orchestration.mode = autonomousOwnsRepo(orchestration.repoId) ? 'autonomous' : 'manual';
    res.json(runOrchestration(orchestration));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Answer the question a paused (awaiting) orchestration asked, and resume its
// session so it can keep coordinating. One free-text reply — deliberately
// simpler than grooming's structured questions.
app.post('/api/orchestrations/:id/reply', (req: Request, res: Response) => {
  const orchestration = getOrchestration(req.params.id);
  if (!orchestration) return err(res, 404, 'Orchestration not found');
  if (runner.isRunning(orchestration.id)) return err(res, 409, 'Orchestration is already running');
  if (orchestration.status !== 'awaiting') return err(res, 409, 'Orchestration is not waiting for an answer');
  if (!orchestration.sessionId) return err(res, 409, 'Orchestration session is no longer resumable — run it again');
  const reply = String((req.body && req.body.reply) || '').trim();
  if (!reply) return err(res, 400, 'reply is required');
  if (atCapacity()) return err(res, 409, capacityError());
  try {
    res.json(runOrchestration(orchestration, orchestrator.replyPrompt(orchestration.note, reply, orchestration.mode)));
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// Stop an orchestration: kill a live orchestrator turn, or — for one merely waiting on
// its workers — disarm the watchers and park the card. Either way it lands back
// in draft with the goal intact; the worker tasks it spawned keep running (they
// are independent) and a re-run re-plans from scratch.
app.post('/api/orchestrations/:id/stop', (req: Request, res: Response) => {
  const orchestration = getOrchestration(req.params.id);
  if (!orchestration) return err(res, 404, 'Orchestration not found');
  orchestratorEngine.forget(orchestration.id);
  // A live turn: the runner's exit path parks the card (see runner.orchestrate).
  if (runner.stop(orchestration.id)) return res.json({ ok: true });
  if (orchestration.status !== 'waiting' && orchestration.status !== 'awaiting') {
    return err(res, 409, 'Orchestration is not running');
  }
  orchestration.status = 'draft';
  orchestration.sessionId = null;
  orchestration.watch = [];
  orchestration.lastOutcome = 'stopped';
  orchestration.lastError = 'Orchestration stopped by user';
  orchestration.updatedAt = now();
  save();
  broadcast({ type: 'orchestration', orchestration });
  res.json({ ok: true });
});

// Edit a draft's goal/model. Finished cards are immutable history; a running one
// belongs to its live session.
app.patch('/api/orchestrations/:id', (req: Request, res: Response) => {
  const orchestration = getOrchestration(req.params.id);
  if (!orchestration) return err(res, 404, 'Orchestration not found');
  if (runner.isRunning(orchestration.id)) return err(res, 409, 'Orchestration is running; stop it first');
  if (orchestration.status === 'finished') return err(res, 409, 'Orchestration already finished');

  if ('goal' in req.body) {
    const goal = String(req.body.goal || '').trim();
    if (!goal) return err(res, 400, 'goal cannot be empty');
    orchestration.goal = goal;
    orchestration.title = orchestrator.deriveTitle(goal);
  }
  if ('model' in req.body) orchestration.model = String(req.body.model || 'default');
  orchestration.updatedAt = now();
  save();
  broadcast({ type: 'orchestration', orchestration });
  res.json(orchestration);
});

app.post('/api/orchestrations/:id/archive', (req: Request, res: Response) => {
  const orchestration = getOrchestration(req.params.id);
  if (!orchestration) return err(res, 404, 'Orchestration not found');
  if (runner.isRunning(orchestration.id)) return err(res, 409, 'Stop the orchestration before archiving');
  orchestration.archived = true;
  orchestration.updatedAt = now();
  orchestratorEngine.forget(orchestration.id);
  save();
  broadcast({ type: 'orchestration-removed', orchestrationId: orchestration.id });
  res.json({ ok: true });
});

// Delete an orchestration card outright (its session log goes too). The worker
// tasks it spawned are independent once created — deleting the card never
// touches them, exactly like a grooming.
app.delete('/api/orchestrations/:id', (req: Request, res: Response) => {
  const idx = db.orchestrations.findIndex((o) => o.id === req.params.id);
  if (idx === -1) return err(res, 404, 'Orchestration not found');
  if (runner.isRunning(req.params.id)) return err(res, 409, 'Stop the orchestration before deleting');
  db.orchestrations.splice(idx, 1);
  removeLog(req.params.id);
  orchestratorEngine.forget(req.params.id);
  save();
  broadcast({ type: 'orchestration-removed', orchestrationId: req.params.id });
  res.json({ ok: true });
});

app.get('/api/orchestrations/:id/logs', (req: Request, res: Response) => {
  const orchestration = getOrchestration(req.params.id);
  if (!orchestration) return err(res, 404, 'Orchestration not found');
  res.json({ orchestration, events: readLog(orchestration.id) });
});

// ---------- linear (import a Linear issue as a groomed task) ----------

// The current viewer's assigned issues, for the "browse my issues" list. Typed,
// non-throwing: a missing token / auth failure / network error maps to a 4xx/5xx
// the UI can show rather than crashing.
app.get('/api/linear/issues', async (req: Request, res: Response) => {
  const result = await linear.listMyIssues();
  if (!result.ok) return linearFail(res, result.reason);
  res.json({ issues: result.issues });
});

// Turn a Linear issue (by UUID or identifier like ABC-123) into a grooming
// card that starts right away. Fetches the issue server-side, composes an idea
// brief from it, and routes it through the same pipeline as POST /api/groomings
// (the import is part of the Linear plugin, so it works without the Idea
// Grooming plugin installed — its card still lives in the Grooming column).
app.post('/api/linear/briefs', async (req: Request, res: Response) => {
  const repo = getRepo(req.body.repoId);
  if (!repo) return err(res, 400, 'Unknown repo');
  const issueId = String(req.body.issueId || '').trim();
  if (!issueId) return err(res, 400, 'issueId is required');
  if (atCapacity()) return err(res, 409, capacityError());

  const result = await linear.getIssue(issueId);
  if (!result.ok) return linearFail(res, result.reason);

  const idea = linear.briefFromIssue(result.issue);
  // The branch is the one Linear suggests for the issue, so it follows the format
  // the team set there and Linear links the branch and its PR to the issue. An
  // explicit branchName from the caller still wins.
  const branchName = String(req.body.branchName || '').trim()
    || result.issue.branchName
    || slugify(result.issue.identifier);
  // "Groom & work" vs "Just groom": whether the tasks start on their own.
  const startTasks = req.body.startTasks === true;
  try {
    const grooming = createGrooming(repo, idea, { ...req.body, branchName, ...(startTasks ? { target: 'ready' } : {}) }, {
      title: groomer.deriveTitle(`${result.issue.identifier}: ${result.issue.title}`),
      startTasks,
      linearIssue: { identifier: result.issue.identifier, url: result.issue.url },
    });
    runGrooming(grooming);
    res.json(grooming);
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

// ---------- repo specs (import a spec file straight onto the board as a task) ----------

// The markdown spec files discovered under the repo's specs/ and .specs/
// directories, for the "From Specs" browse list.
app.get('/api/repos/:id/specs', (req: Request, res: Response) => {
  if (!pluginInstalled('repo-specs')) return err(res, 400, 'Install the Repository Specs plugin first');
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const config = repoSpecs.readSpecConfig(repo.path);
  res.json({
    specs: repoSpecs.discoverSpecs(repo.path),
    // The statuses the "From Specs" list defaults to showing — the repo's own
    // declared set, else the built-in default. (The UI also always shows specs
    // with no status.)
    actionableStatuses: config.actionableStatuses || repoSpecs.DEFAULT_ACTIONABLE_STATUSES,
  });
});

// Read-only preview of one spec file's content, keyed by the relative `path`
// discoverSpecs returned. `path` is client-supplied, so readSpec re-validates
// it against the repo's spec roots rather than trusting it.
app.get('/api/repos/:id/specs/preview', (req: Request, res: Response) => {
  if (!pluginInstalled('repo-specs')) return err(res, 400, 'Install the Repository Specs plugin first');
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');
  const result = repoSpecs.readSpec(repo.path, String(req.query.path || ''));
  if (!result.ok) {
    const map: Record<string, [number, string]> = {
      'not-found': [404, 'Spec file not found'],
      'invalid-path': [400, 'Invalid spec path'],
      error: [500, 'Could not read spec file'],
    };
    const [code, message] = map[result.reason];
    return err(res, code, message);
  }
  res.json({ content: result.content });
});

// Import one or more spec files straight onto the board as tasks (no grooming
// pass in between, unlike the Linear import: a spec file already reads like a
// self-contained instruction). Paths that fail to read are skipped rather than
// failing the whole request, so the UI can report "N imported, M skipped".
// Doesn't spawn a `claude` process, so (unlike dispatch/groom) there's no
// capacity check here.
//
// The spec already lives in the repo, so the task's prompt points the run at the
// file rather than pasting its text in — the run reads it fresh at dispatch (and
// re-reads while working) instead of implementing a copy frozen at import time.
// That only holds when the file is in the run's working directory, so a spec that
// git doesn't track falls back to inlining: `git worktree add` checks out tracked
// files only, and a git-ignored spec dir would leave the run pointed at nothing.
app.post('/api/repos/:id/specs/import', async (req: Request, res: Response) => {
  if (!pluginInstalled('repo-specs')) return err(res, 400, 'Install the Repository Specs plugin first');
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) return err(res, 404, 'Repo not found');

  const paths = Array.isArray(req.body.paths) ? req.body.paths.map((p: unknown) => String(p)) : [];
  const status = req.body.target === 'ready' ? 'ready' : 'backlog';
  const model = req.body.model ? String(req.body.model) : 'default';
  const useWorktree = req.body.useWorktree !== false;

  const tasks: Task[] = [];
  const skipped: string[] = [];
  for (const relPath of paths) {
    const result = repoSpecs.readSpec(repo.path, relPath);
    if (!result.ok) { skipped.push(relPath); continue; }
    // A run outside a worktree works in the repo itself, where the file is on
    // disk whether git tracks it or not.
    const readableAtRuntime = !useWorktree || (await git.isTracked(repo.path, relPath));
    const task: Task = {
      id: id(),
      title: repoSpecs.deriveTitle(relPath, result.content),
      prompt: readableAtRuntime
        ? repoSpecs.referencePrompt(relPath)
        : repoSpecs.inlinePrompt(relPath, result.content),
      specOrigin: { path: relPath },
      repoId: repo.id,
      repoName: repo.name,
      repoPath: repo.path,
      agent: 'claude', // spec imports run on Claude by default; switchable per task after import
      addons: [],
      prDraft: false,
      // Grading in Code Review is opt-in per task (an extra session); the user
      // turns it on when they want this one graded before Validation.
      autoCodeReview: false,
      personas: [],
      autoPersona: false,
      attachments: [],
      useWorktree,
      worktreePath: null,
      branchName: null,
      baseBranch: null,
      branch: null,
      model,
      permissionMode: 'acceptEdits',
      allowedTools: '',
      promptPermissions: true,
      status,
      sessionId: null,
      resolvedModel: null,
      costUsd: 0,
      numTurns: null,
      durationMs: null,
      modelUsage: {},
      runCount: 0,
      activeSubagents: 0,
      lastOutcome: null,
      lastError: null,
      resolvingConflicts: false,
      archived: false,
      createdAt: now(),
      updatedAt: now(),
      startedAt: null,
      finishedAt: null,
    };
    db.tasks.push(task);
    tasks.push(task);
    broadcast({ type: 'task', task });
  }
  save();
  res.json({ tasks, skipped });
});

app.patch('/api/tasks/:id', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (runner.isRunning(task.id)) return err(res, 409, 'Task is running; stop it first');

  // Moving a card into or out of a worktree workspace is allowed only until its
  // checkout exists (a shared card's path is set again on every dispatch).
  if ('worktreeId' in req.body) {
    const checkoutFixed = !!task.worktreePath && !worktrees.sharesWorktree(task);
    if (!checkoutFixed) {
      let wt;
      try { wt = worktrees.resolveInput(task.repoId, req.body.worktreeId, task.worktreeId); } catch (e) { return errFrom(res, e, 400); }
      if (worktrees.sharesWorktree(task)) task.worktreePath = null;
      task.worktreeId = wt ? wt.id : null;
    }
  }
  // Stack the card on another card of the same repo, or unstack it (null). Only
  // until its checkout exists: after that its branch is cut and baseBranch rules.
  if ('stackedOn' in req.body && !task.worktreePath) {
    const raw = req.body.stackedOn;
    if (raw === null || raw === '') {
      task.stackedOn = null;
    } else {
      const parent = getTask(String(raw));
      if (!parent || parent.repoId !== task.repoId) return err(res, 400, 'stackedOn must name a task of the same repo');
      // Walking up from the new parent must never reach this card.
      for (let t: Task | undefined = parent, hops = 0; t && hops < 1000; t = t.stackedOn ? getTask(t.stackedOn) : undefined, hops++) {
        if (t.id === task.id) return err(res, 400, 'A task cannot be stacked on itself or on a task stacked on it');
      }
      task.stackedOn = parent.id;
    }
  }
  const allowed = ['title', 'prompt', 'agent', 'model', 'permissionMode', 'allowedTools', 'promptPermissions', 'useWorktree', 'branchName', 'baseBranch', 'status', 'addons', 'prDraft', 'autoCodeReview', 'personas', 'autoPersona'] as const;
  for (const key of allowed) {
    if (key in req.body) {
      if (key === 'agent') {
        // Only the known backends; anything else stays whatever it was (default 'claude').
        if (taskService.isAgent(req.body.agent)) task.agent = req.body.agent;
      } else if (key === 'addons') {
        task.addons = addons.sanitize(req.body.addons);
      } else if (key === 'prDraft') {
        task.prDraft = !!req.body.prDraft;
      } else if (key === 'autoCodeReview') {
        task.autoCodeReview = !!req.body.autoCodeReview;
      } else if (key === 'allowedTools') {
        task.allowedTools = runner.normalizeAllowedTools(req.body.allowedTools);
      } else if (key === 'promptPermissions') {
        task.promptPermissions = !!req.body.promptPermissions;
      } else if (key === 'personas') {
        task.personas = personas.sanitize(req.body.personas);
      } else if (key === 'autoPersona') {
        task.autoPersona = !!req.body.autoPersona;
      } else if (key === 'status') {
        const target = req.body.status;
        // `running` and `code_review` are runner-owned: each is a live child
        // process, so only the endpoint that spawns it may set it.
        if (!['backlog', 'ready', 'validation', 'done', 'failed'].includes(target)) {
          const hint = target === 'code_review' ? '/code-review' : '/dispatch';
          return err(res, 400, `Cannot set status to "${target}" directly (use ${hint} to start that run)`);
        }
        // Moving the card by hand takes it back from auto start.
        if (target !== task.status) delete task.autoStart;
        task.status = target;
      } else if (key === 'useWorktree' && task.worktreePath && !worktrees.sharesWorktree(task)) {
        // worktree already materialized; ignore toggle
      } else if (key === 'branchName') {
        // Branch is fixed once the worktree is materialized; ignore edits after that.
        if (!task.worktreePath) task.branchName = req.body.branchName ? String(req.body.branchName).trim() : null;
      } else if (key === 'baseBranch') {
        // Base is only consulted at dispatch; fixed once the worktree exists.
        if (!task.worktreePath) task.baseBranch = req.body.baseBranch ? String(req.body.baseBranch).trim() : null;
      } else if (key === 'title') {
        // A blank edit is a no-op rather than clearing the label — the auto-derived
        // title (or the last real one) stays until the user types a replacement.
        const trimmed = String(req.body.title ?? '').trim();
        if (trimmed) task.title = trimmed;
      } else {
        (task as unknown as Record<string, unknown>)[key] = req.body[key];
      }
    }
  }
  // A card stacked in a workspace with no base of its own is cut from the
  // workspace branch, the same default POST /api/tasks applies.
  if (task.worktreeId && task.useWorktree && !task.worktreePath && !task.baseBranch) {
    task.baseBranch = worktrees.forTask(task)?.branch || null;
  }
  task.updatedAt = now();
  save();
  broadcast({ type: 'task', task });
  res.json(task);
});

// ---------- attachments ----------

// Upload one file for a task. The raw bytes are the request body (route-scoped
// express.raw, so the global JSON parser is untouched); the original filename
// rides in the X-Filename header and is sanitized to a safe basename before it
// touches disk. Blocked while the task is live, mirroring the PATCH guard.
app.post(
  '/api/tasks/:id/attachments',
  express.raw({ type: 'application/octet-stream', limit: '25mb' }),
  (req: Request, res: Response) => {
    const task = getTask(req.params.id);
    if (!task) return err(res, 404, 'Task not found');
    if (task.status === 'running' || task.status === 'code_review') {
      return err(res, 409, 'Task is running; stop it first');
    }
    const header = req.header('X-Filename');
    if (!header) return err(res, 400, 'X-Filename header is required');
    // The client percent-encodes the name so non-ASCII survives the header.
    let rawName = header;
    try { rawName = decodeURIComponent(header); } catch { /* keep the raw header */ }
    const bytes = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
    if (!bytes.length) return err(res, 400, 'Empty upload');

    const { name, size } = attachments.write(task.id, rawName, bytes);
    const entry: Attachment = { name, size, addedAt: now() };
    task.attachments = task.attachments || [];
    task.attachments.push(entry);
    task.updatedAt = now();
    save();
    broadcast({ type: 'task', task });
    res.json(task);
  },
);

// Image types the preview route will serve back. Deliberately an allow-list of
// raster formats: SVG (and anything else) is excluded because serving it from
// this origin would let an attached file run script in the board's context. The
// composer falls back to a file glyph for everything not listed here.
const PREVIEW_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
};

// Serve one attached image back to the board so the task composer can show a
// thumbnail of it. Read-only, image-only, and locked to files actually recorded
// on the task — the bytes never leave the machine, same as everything else.
app.get('/api/tasks/:id/attachments/:name/preview', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  const name = attachments.sanitizeName(req.params.name);
  if (!(task.attachments || []).some((a) => a.name === name)) {
    return err(res, 404, 'Attachment not found');
  }
  const type = PREVIEW_TYPES[path.extname(name).toLowerCase()];
  if (!type) return err(res, 404, 'No preview for this file type');
  const file = attachments.filePath(task.id, name);
  if (!fs.existsSync(file)) return err(res, 404, 'Attachment not found');
  res.type(type);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
  res.sendFile(file);
});

// Delete one of a task's attachments. The :name param is re-sanitized so it
// can't reach outside the task's attachment dir.
app.delete('/api/tasks/:id/attachments/:name', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (task.status === 'running' || task.status === 'code_review') {
    return err(res, 409, 'Task is running; stop it first');
  }
  const name = attachments.sanitizeName(req.params.name);
  attachments.remove(task.id, name);
  task.attachments = (task.attachments || []).filter((a) => a.name !== name);
  task.updatedAt = now();
  save();
  broadcast({ type: 'task', task });
  res.json(task);
});

app.post('/api/tasks/:id/dispatch', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (runner.isRunning(task.id)) return err(res, 409, 'Task is already running');
  if (atCapacity()) return err(res, 409, capacityError());

  try {
    await taskService.dispatchTask(task, req.body && req.body.message ? String(req.body.message) : null);
    res.json(task);
  } catch (e) {
    // A refusal (a busy shared worktree) leaves the card as it was.
    if (e instanceof worktrees.WorktreeError) return errFrom(res, e);
    task.status = 'failed';
    task.lastOutcome = 'error';
    task.lastError = (e as Error).message;
    task.updatedAt = now();
    save();
    broadcast({ type: 'task', task });
    err(res, 500, (e as Error).message);
  }
});

// Start the Code Review stage for a task by hand — the manual equivalent of the
// automatic flow a finished run takes (see runner.maybeCodeReview). A fresh
// read-only reviewer session grades the branch and comments on its pull request,
// so an open PR is a hard requirement; the run itself owns the `code_review`
// status (which is why PATCH refuses to set it).
app.post('/api/tasks/:id/code-review', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (runner.isRunning(task.id)) return err(res, 409, 'Task is already running');
  if (db.settings.codeReview.trigger === 'off') return err(res, 409, 'Code Review is turned off in Settings');
  if (worktrees.sharesWorktree(task)) return err(res, 409, SHARED_PR_MESSAGE);
  const { pr } = await github.prForTask(task);
  if (!pr || pr.state !== 'open') return err(res, 409, 'Code Review needs an open pull request');
  if (atCapacity()) return err(res, 409, capacityError());

  try {
    runner.codeReview(task, pr);
    res.json(task);
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

app.post('/api/tasks/:id/stop', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (!runner.stop(task.id)) return err(res, 409, 'Task is not running');
  res.json({ ok: true });
});

// ---------- interactive tool-permission prompts ----------

// Called by the permission-prompt MCP bridge (localhost only, see permission-mcp.js).
// Registers a pending approval and holds the response open until the user decides
// in the board, then replies with the CLI's { behavior, ... } decision contract.
// Never errors out: a not-running task or a dropped connection resolves to a deny.
app.post('/api/tasks/:id/permission', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task || !runner.isRunning(task.id)) {
    return res.json({ behavior: 'deny', message: 'Task is not running' });
  }
  const toolName = String((req.body && req.body.tool_name) || 'tool');
  const input = (req.body && req.body.input) || {};
  const { id: reqId, promise } = permissions.create(task.id, toolName, input);
  // If the bridge disconnects before we answer (the claude child died), settle it.
  // Guard on writableEnded: res 'close' also fires on a normal completed response,
  // and note req 'close' is unusable here — it fires as soon as the POST body is
  // read, long before any decision.
  res.on('close', () => { if (!res.writableEnded) permissions.abandon(task.id, reqId); });
  promise.then((decision) => { if (!res.writableEnded) res.json(decision); });
});

// The user's answer to a pending prompt, from the board UI. Resolves the request
// the bridge is waiting on. Idempotent: a stale/duplicate decision is a no-op.
app.post('/api/tasks/:id/permissions/:reqId', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  const behavior = req.body && req.body.behavior === 'allow' ? 'allow' : 'deny';
  const ok = permissions.decide(task.id, req.params.reqId, {
    behavior,
    message: req.body && req.body.message,
    updatedInput: req.body && req.body.updatedInput,
  });
  res.json({ ok });
});

// Toggle a running task's auto-approve ("AUTO MODE"): while on, every tool the run
// would otherwise prompt for is allowed at once, with no prompt. Process-local, but
// sticky per task — it survives this run ending and carries over to the next
// dispatch/resume of the same task, so stopping and redispatching (or a resume that
// needs another turn) doesn't re-prompt. Toggle it off explicitly to turn it back off.
app.post('/api/tasks/:id/auto-approve', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (!runner.isRunning(task.id)) return err(res, 409, 'Task is not running');
  const auto = permissions.setAutoApprove(task.id, !!(req.body && req.body.auto));
  res.json({ ok: true, auto });
});

app.post('/api/tasks/:id/archive', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (runner.isRunning(task.id)) return err(res, 409, 'Stop the task before archiving');
  task.archived = true;
  task.updatedAt = now();
  // The task is gone from the board; drop its uploaded files too. Absent dir is fine.
  attachments.removeDir(task.id);
  task.attachments = [];
  permissions.forgetTask(task.id);
  save();
  broadcast({ type: 'task-removed', taskId: task.id });
  res.json({ ok: true });
});

// Drop a task's worktree. Idempotent on purpose: a task whose worktree is
// already gone (removed from the Workspace list, by hand, or by a previous call
// that deregistered it while failing to delete every file — see
// git.removeWorktree) answers 200 with the path cleared rather than an error,
// so the Move-to-Done flow is never blocked by a wrap-up step that has in fact
// already happened. `leftover` says whether files survived on disk.
app.post('/api/tasks/:id/worktree/remove', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (runner.isRunning(task.id)) return err(res, 409, 'Stop the task first');
  // A shared card never owns its checkout: the workspace removes it, not a card.
  if (!task.worktreePath || worktrees.sharesWorktree(task)) return res.json({ ...task, leftover: false });
  try {
    const { leftover } = await git.removeWorktree(task.repoPath, task.worktreePath);
    task.worktreePath = null;
    task.updatedAt = now();
    save();
    broadcast({ type: 'task', task });
    res.json({ ...task, leftover });
  } catch (e) {
    err(res, 500, (e as Error).message);
  }
});

app.get('/api/tasks/:id/logs', (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  res.json({ task, events: readLog(task.id) });
});

// Read-only lookup of the GitHub PR for a task's branch, via the `gh` CLI.
// Never mutates task state or requires the task to be running; returns a typed
// { pr, reason } result so a missing/failed `gh` never crashes the endpoint.
app.get('/api/tasks/:id/pr', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  res.json(await github.prForTask(task));
});

// ---------- GitHub plugin: PR conversations ----------
// The drawer's "Pull request" section (public/features/pr-review.js). The PR is
// always resolved here from the task (prForTask), never taken from the client,
// and a thread is written only when a fresh read of *this* PR lists it — so a
// route can't be pointed at another PR's thread. Every write is a user's click;
// agents are never given these routes or `gh` rights to post.

type PrRoute = { task: Task; cwd: string; prNumber: number };

const GH_REASONS: Record<string, string> = {
  'gh-missing': 'GitHub CLI (gh) not found on PATH',
  'not-authed': 'Not logged in to GitHub. Run `gh auth login`',
  'not-github': "This checkout's remote isn't a GitHub repository",
};

// Common front half: plugin gate, task lookup, PR resolution. Answers the
// request itself (and returns null) when it can't go on.
async function prRoute(req: Request, res: Response): Promise<PrRoute | null> {
  if (!pluginInstalled('github')) { err(res, 400, 'Install the GitHub plugin first'); return null; }
  const task = getTask(req.params.id);
  if (!task) { err(res, 404, 'Task not found'); return null; }
  // A shared card's branch is its workspace's, so its "PR" is the workspace PR
  // every other shared card there also resolves to. Like the other PR routes,
  // leave that PR to the workspace rather than show it (and its writes) on
  // each card.
  if (worktrees.sharesWorktree(task)) {
    if (req.method === 'GET') res.json({ reason: 'shared' });
    else err(res, 409, SHARED_PR_MESSAGE);
    return null;
  }
  const { pr, reason } = await github.prForTask(task);
  if (!pr) {
    if (req.method === 'GET') res.json({ reason: reason || 'no-pr' });
    else if (!reason || reason === 'no-pr' || reason === 'no-branch') err(res, 409, 'This task has no pull request');
    else err(res, 502, GH_REASONS[reason] || 'Could not look up the pull request');
    return null;
  }
  const cwd = task.worktreePath || task.repoPath;
  return { task, cwd, prNumber: pr.number };
}

app.get('/api/tasks/:id/pr/conversation', async (req: Request, res: Response) => {
  const ctx = await prRoute(req, res);
  if (!ctx) return;
  const [conv, checks] = await Promise.all([
    githubReview.fetchConversation(ctx.cwd, ctx.prNumber),
    githubReview.fetchChecks(ctx.cwd, ctx.prNumber),
  ]);
  if (githubReview.isFailure(conv)) return res.json({ reason: conv.reason, message: conv.message });
  res.json({ ...githubReview.withPrompts(conv), checks });
});

// The writes, shared by the task routes and the repo-wide ones. `resolve` is the
// route's front half: it answers the request itself and returns null when it
// can't go on. `after` recounts the card's unresolved threads.
type PrTarget = { cwd: string; prNumber: number; after: () => Promise<unknown> };
type PrResolver = (req: Request, res: Response) => Promise<PrTarget | null>;

const taskPr: PrResolver = async (req, res) => {
  const ctx = await prRoute(req, res);
  return ctx && { cwd: ctx.cwd, prNumber: ctx.prNumber, after: () => prThreads.refreshNow(ctx.task, ctx.prNumber) };
};

// A thread write: validate the id, then check it against a fresh read of that
// PR before touching it.
async function threadRoute(
  req: Request, res: Response, resolve: PrResolver,
  write: (cwd: string, threadId: string) => Promise<githubReview.WriteResult>,
): Promise<void> {
  if (!pluginInstalled('github')) return err(res, 400, 'Install the GitHub plugin first');
  const threadId = req.params.threadId;
  if (!githubReview.validThreadId(threadId)) return err(res, 404, 'Thread not found');
  const ctx = await resolve(req, res);
  if (!ctx) return;
  const conv = await githubReview.fetchConversation(ctx.cwd, ctx.prNumber);
  if (githubReview.isFailure(conv)) {
    if (githubReview.isMissingPr(conv)) return err(res, 404, 'Pull request not found');
    return err(res, 502, conv.message || 'Could not read the pull request');
  }
  if (!conv.threads.some((t) => t.id === threadId)) return err(res, 404, 'Thread not found on this pull request');
  const result = await write(ctx.cwd, threadId);
  if (!result.ok) return err(res, 502, result.message || 'GitHub refused the change');
  await ctx.after();
  res.json({ ok: true });
}

function mountPrWrites(base: string, resolve: PrResolver): void {
  app.post(`${base}/threads/:threadId/reply`, async (req: Request, res: Response) => {
    if (!pluginInstalled('github')) return err(res, 400, 'Install the GitHub plugin first');
    const body = req.body && req.body.body;
    const bad = githubReview.bodyError(body);
    if (bad) return err(res, 400, bad);
    await threadRoute(req, res, resolve, (cwd, threadId) => githubReview.replyToThread(cwd, threadId, body));
  });

  app.post(`${base}/threads/:threadId/resolve`, async (req: Request, res: Response) => {
    await threadRoute(req, res, resolve, githubReview.resolveThread);
  });

  app.post(`${base}/threads/:threadId/unresolve`, async (req: Request, res: Response) => {
    await threadRoute(req, res, resolve, githubReview.unresolveThread);
  });

  app.post(`${base}/comments`, async (req: Request, res: Response) => {
    if (!pluginInstalled('github')) return err(res, 400, 'Install the GitHub plugin first');
    const body = req.body && req.body.body;
    const bad = githubReview.bodyError(body);
    if (bad) return err(res, 400, bad);
    const ctx = await resolve(req, res);
    if (!ctx) return;
    const result = await githubReview.commentOnPr(ctx.cwd, ctx.prNumber, body);
    if (!result.ok) return err(res, 502, result.message || 'Could not post the comment');
    res.json({ ok: true });
  });

  // Put one label on the PR or take it off. Only a label the repo already has:
  // GitHub would otherwise create whatever name it is sent.
  app.post(`${base}/labels`, async (req: Request, res: Response) => {
    if (!pluginInstalled('github')) return err(res, 400, 'Install the GitHub plugin first');
    const { name, on } = req.body || {};
    if (typeof name !== 'string' || !name || typeof on !== 'boolean') return err(res, 400, 'Name a label, and whether it is on');
    const ctx = await resolve(req, res);
    if (!ctx) return;
    const labels = await githubReview.listLabels(ctx.cwd);
    if (githubReview.isFailure(labels)) return err(res, 502, labels.message || 'Could not read the labels');
    if (!labels.some((l) => l.name === name)) return err(res, 404, 'This repository has no such label');
    const result = await githubReview.setLabel(ctx.cwd, ctx.prNumber, name, on);
    if (!result.ok) return err(res, 502, result.message || 'GitHub refused the change');
    res.json({ ok: true });
  });
}

mountPrWrites('/api/tasks/:id/pr', taskPr);

// ---------- GitHub plugin: every PR in a workspace ----------
// The pull request panel (public/features/pr-panel.js). Here the client names
// the PR, so its number is validated and looked up in the workspace's own repo
// before anything is read or written.

// Plugin gate, then the repo and its checkout.
async function repoCheckout(req: Request, res: Response): Promise<{ repo: Repo; cwd: string } | null> {
  if (!pluginInstalled('github')) { err(res, 400, 'Install the GitHub plugin first'); return null; }
  const repo = db.repos.find((r) => r.id === req.params.id);
  if (!repo) { err(res, 404, 'Repo not found'); return null; }
  const cwd = await resolveRepoTarget(repo, req.query.path);
  if (!cwd) { err(res, 404, 'Path not found'); return null; }
  return { repo, cwd };
}

function linkableTasks(repoId: string): (githubReview.LinkableTask & { task: Task })[] {
  return db.tasks
    .filter((t) => !t.archived && t.repoId === repoId && t.branch)
    .map((t) => ({ id: t.id, branch: t.branch, sessionId: t.sessionId, updatedAt: t.updatedAt, shared: worktrees.sharesWorktree(t), task: t }));
}

// Checkout plus a `:number` that is a PR of this repo. The GET and the thread
// writes look the PR up again in fetchConversation; `lookup` is for the routes
// that don't read it.
async function repoPrNumber(req: Request, res: Response): Promise<{ repo: Repo; cwd: string; prNumber: number } | null> {
  const ctx = await repoCheckout(req, res);
  if (!ctx) return null;
  const prNumber = githubReview.parsePrNumber(req.params.number);
  if (!prNumber) { err(res, 400, 'Invalid pull request number'); return null; }
  return { ...ctx, prNumber };
}

async function lookup(res: Response, cwd: string, prNumber: number): Promise<boolean> {
  const found = await githubReview.findPr(cwd, prNumber);
  if (!githubReview.isFailure(found)) return true;
  if (githubReview.isMissingPr(found)) err(res, 404, 'Pull request not found');
  else err(res, 502, GH_REASONS[found.reason] || found.message || 'Could not read the pull request');
  return false;
}

const repoPr: PrResolver = async (req, res) => {
  const ctx = await repoPrNumber(req, res);
  if (!ctx || !(await lookup(res, ctx.cwd, ctx.prNumber))) return null;
  return {
    cwd: ctx.cwd,
    prNumber: ctx.prNumber,
    // Recount for the card(s) on this PR's branch, so their badges follow.
    after: async () => {
      for (const { task } of linkableTasks(ctx.repo.id)) {
        if (task.status !== 'validation' || prThreads.get(task.id) === undefined) continue;
        const { pr } = await github.prForTask(task);
        if (pr && pr.number === ctx.prNumber) await prThreads.refreshNow(task, ctx.prNumber);
      }
    },
  };
};

app.get('/api/repos/:id/prs', async (req: Request, res: Response) => {
  const ctx = await repoCheckout(req, res);
  if (!ctx) return;
  const listState = githubReview.parseListState(req.query.state);
  if (!listState) return err(res, 400, 'state must be open or closed');
  const [prs, extras, viewer] = await Promise.all([
    githubReview.listPrs(ctx.cwd, listState),
    // Threads, checks and review requests only matter while a PR is open.
    listState === 'open' ? githubReview.openPrExtras(ctx.cwd) : new Map<number, githubReview.PrExtras>(),
    githubReview.viewerLogin(ctx.cwd),
  ]);
  if (githubReview.isFailure(prs)) return res.json({ reason: prs.reason, message: prs.message });
  res.json({
    viewer,
    prs: githubReview.linkPrTasks(prs, linkableTasks(ctx.repo.id)).map((pr) => {
      const more = extras.get(pr.number);
      // This read's count; the sweep's cached one when it has none.
      return { ...pr, ...more, unresolved: more?.unresolved ?? (pr.taskId ? prThreads.get(pr.taskId) : undefined) };
    }),
  });
});

// Every label the repo has, for the panel's label editor.
app.get('/api/repos/:id/labels', async (req: Request, res: Response) => {
  const ctx = await repoCheckout(req, res);
  if (!ctx) return;
  const labels = await githubReview.listLabels(ctx.cwd);
  if (githubReview.isFailure(labels)) return err(res, 502, GH_REASONS[labels.reason] || labels.message || 'Could not read the labels');
  res.json({ labels });
});

app.get('/api/repos/:id/prs/:number/conversation', async (req: Request, res: Response) => {
  const ctx = await repoPrNumber(req, res);
  if (!ctx) return;
  const [conv, checks] = await Promise.all([
    githubReview.fetchConversation(ctx.cwd, ctx.prNumber),
    githubReview.fetchChecks(ctx.cwd, ctx.prNumber),
  ]);
  if (githubReview.isFailure(conv)) {
    // Tell a number that isn't a PR here from a `gh` that can't answer.
    if (!(await lookup(res, ctx.cwd, ctx.prNumber))) return;
    return res.json({ reason: conv.reason, message: conv.message });
  }
  res.json({ ...githubReview.withPrompts(conv), checks });
});

// Before "Create card": fetch the PR's head branch so the new card can be based
// on it. The name comes from GitHub, never from the client.
app.post('/api/repos/:id/prs/:number/fetch-branch', async (req: Request, res: Response) => {
  const ctx = await repoPrNumber(req, res);
  if (!ctx) return;
  const conv = await githubReview.fetchConversation(ctx.cwd, ctx.prNumber);
  if (githubReview.isFailure(conv)) {
    if (githubReview.isMissingPr(conv)) return err(res, 404, 'Pull request not found');
    return err(res, 502, conv.message || 'Could not read the pull request');
  }
  const branch = conv.pr.headRefName;
  if (conv.pr.isCrossRepository || !githubReview.safeBranch(branch)) return res.json({ local: false, current: false });
  res.json(await git.fetchBranch(ctx.repo.path, branch));
});

mountPrWrites('/api/repos/:id/prs/:number', repoPr);

// Merge the task's open PR via `gh pr merge`. Used by the "Move to Done" flow so
// a task can be wrapped up — merge, then optionally drop its worktree — in one
// step. Non-throwing at the github layer; a failed merge maps to a 502 the board
// surfaces as a toast (an already-merged PR just succeeds).
app.post('/api/tasks/:id/pr/merge', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (worktrees.sharesWorktree(task)) return err(res, 409, SHARED_PR_MESSAGE);
  const result = await github.mergePrForTask(task, worktrees.mergeStrategyFor(task));
  if (!result.ok) return err(res, 502, result.message || 'Could not merge the pull request');
  res.json({ ok: true, alreadyMerged: !!result.alreadyMerged });
});

// Merge the task's branch straight into its base branch with a plain `git
// merge` — no PR, no `gh`. The fast local-merge counterpart to `/pr/merge`
// for repos where waiting on a pull request isn't worth it. Requires a
// resolved branch and a base to merge into (the task's own `baseBranch`,
// falling back to the repo's actual current branch).
app.post('/api/tasks/:id/merge', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task) return err(res, 404, 'Task not found');
  if (runner.isRunning(task.id)) return err(res, 409, 'Stop the task first');
  if (worktrees.sharesWorktree(task)) return err(res, 409, SHARED_PR_MESSAGE);
  if (!task.branch) return err(res, 400, 'Task has no branch to merge');
  const repo = getRepo(task.repoId);
  // repo.branch is only a snapshot from whenever the repo was registered (see
  // GET /api/repos/:id/branch above) and can be stale, so re-read the repo's
  // actual current branch rather than trusting the cached value.
  const base = task.baseBranch || (repo ? await git.currentBranch(repo.path) : null);
  if (!base) return err(res, 400, 'No base branch to merge into');
  try {
    await git.mergeBranch(task.repoPath, base, task.branch);
    res.json({ ok: true, base });
  } catch (e) {
    err(res, 502, (e as Error).message);
  }
});

app.get('/api/tasks/:id/worktree/status', async (req: Request, res: Response) => {
  const task = getTask(req.params.id);
  if (!task || !task.worktreePath) return err(res, 404, 'No worktree');
  res.json((await git.worktreeStatus(task.worktreePath)) || {});
});

// Repos added before "org/repo" naming existed only have a bare directory name
// (no "/"). Best-effort upgrade them from their `origin` remote on boot so
// older db.json files pick up the new label without a manual re-add.
async function backfillRepoNames(): Promise<void> {
  let changed = false;
  for (const repo of db.repos) {
    if (repo.name.includes('/')) continue;
    const name = await git.displayName(repo.path);
    if (name !== repo.name) {
      repo.name = name;
      changed = true;
    }
  }
  if (changed) {
    save();
    broadcast({ type: 'repos', repos: db.repos });
  }
}

// ---------- boot ----------

let httpServer: Server | null = null;

// The interface to bind: 0.0.0.0 (reachable from the LAN) only when remote
// access is on — and the token gate above is then always active. Otherwise
// 127.0.0.1, so localhost stays the security boundary (invariant #1).
function bindHost(): string {
  return db.settings.remoteAccess ? '0.0.0.0' : '127.0.0.1';
}

// Re-bind the live server to match the current remoteAccess setting, on the SAME
// port, without restarting the process (so db/session state survives). We must
// close the old listener before re-listening on a different host; long-lived SSE
// connections would keep it open forever, so force them closed — the board's
// EventSource auto-reconnects. Bind errors are logged, never thrown, so toggling
// remote access can't crash the app.
function rebind(): void {
  const server = httpServer;
  if (!server) return;
  const host = bindHost();
  const port = listenPort;
  server.once('close', () => {
    server.listen(port, host, () => {
      // The permission bridge always talks to us over localhost (see below), so
      // its base URL is unchanged — nothing to re-point here.
      console.log(`[remote-access] re-bound to ${host}:${port}`);
    });
    server.once('error', (e) => console.error('[remote-access] rebind failed:', (e as Error).message));
  });
  server.close();
  // closeAllConnections lands in Node 18.2+; force-drop live sockets so the
  // 'close' event fires promptly instead of waiting on open SSE streams.
  const s = server as Server & { closeAllConnections?: () => void };
  if (typeof s.closeAllConnections === 'function') s.closeAllConnections();
}

/**
 * Start the HTTP server. Binds 127.0.0.1 by default, or 0.0.0.0 when remote
 * access is enabled in settings (see bindHost).
 * @param port - desired port; pass 0 for an OS-assigned free port.
 */
async function start(port: string | number = process.env.PORT || 7777): Promise<{ server: Server; port: number; url: string }> {
  // Pick up the detached task runs a previous server left behind (see
  // runner.reattachAll) before listening, so a permission bridge retrying
  // through the restart finds its task live, and the first board sees the truth.
  if (!runsReattached) {
    runsReattached = true;
    try {
      const { reattached, finished } = runner.reattachAll();
      if (reattached.length || finished.length) {
        console.log(`[runner] detached runs: ${reattached.length} reattached, ${finished.length} finished while down`);
      }
    } catch (e) {
      console.error('[runner] reattach failed:', (e as Error).message);
    }
  }
  // Restore the shell sessions before listening, so the first board to connect
  // already sees them; otherwise its saved tabs would be pruned as dead.
  if (!terminalsRestored) {
    terminalsRestored = true;
    // A restored shell's PLOYD_URL is read now, before we listen; when the port
    // is already known, point it at the real one rather than the default.
    if (Number(port) > 0) runner.setBaseUrl(`http://127.0.0.1:${Number(port)}`);
    try {
      await restoreTerminalSessions();
    } catch (e) {
      console.error('[terminal] restore failed:', (e as Error).message);
    }
  }
  return new Promise((resolve, reject) => {
    const server = app.listen(Number(port), bindHost(), () => {
      httpServer = server;
      listenPort = (server.address() as AddressInfo).port;
      // The local URL is always localhost: the Electron window loads it and the
      // permission bridge POSTs approvals to it. Even with remote access on, the
      // MCP bridge runs on this same machine and must never call across the LAN.
      const url = `http://127.0.0.1:${listenPort}`;
      runner.setBaseUrl(url);
      // Periodic sweep for the opt-in "auto-resolve conflicts" setting (see
      // server/conflicts.ts) — checks review-column tasks' PRs on an interval.
      conflicts.start();
      // Periodic background refresh of review-column tasks' PR status (see
      // server/pr-refresh.ts) — always on, so a PR merged/closed outside
      // Ployd is reflected on the board without opening the task first.
      prRefresh.start();
      // Goal Orchestration engine: subscribes to the bus and re-arms the
      // watchers of any orchestration left `waiting` before a restart (see
      // server/orchestrator-engine.ts). A no-op until an orchestration actually exists.
      orchestratorEngine.start();
      // Session notices: a task created from a terminal session reports back to
      // it when it lands (see server/sessionNotify.ts).
      sessionNotify.start();
      // Picks up "Groom & work" tasks that were still waiting for a slot.
      autoStart.start();
      // Notices a worktree workspace whose checkout was deleted outside Ployd,
      // so the board marks it and nothing is started in it (server/worktrees.ts).
      worktrees.startMissingSweep();
      resolve({ server, port: listenPort, url });
      backfillRepoNames();
    });
    server.on('error', reject);
  });
}

export { app, start, runner, terminal };
// Test-only exports for the remote-access gate (see tests/smoke.test.ts).
export { authorizeRemote as _authorizeRemote, parseCookies as _parseCookies, lanAddresses as _lanAddresses };
export { isHostAllowed as _isHostAllowed, strippedTokenUrl as _strippedTokenUrl };
export { restoreTerminalSessions as _restoreTerminalSessions };
export { spawnGroomedTasks as _spawnGroomedTasks };

// When run directly (`node server/index.js` / `tsx server/index.ts`), boot as a
// standalone server.
if (require.main === module) {
  start().then(({ port }) => {
    console.log(`\n  Ployd is watching over your tasks at http://localhost:${port}\n`);
  });

  process.on('SIGINT', () => {
    // Stops every attached run; with Settings.detachedRuns on, leaves the
    // detached ones running for the next boot to reattach.
    runner.shutdown();
    // Saves the open shell sessions before killing them, so the next boot
    // restores them (see server/terminal.ts).
    terminal.closeAll();
    process.exit(0);
  });
}
