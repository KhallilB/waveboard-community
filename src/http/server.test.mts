import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { renderStaticHtml } from './export.js';
import { allowsScopedOrigin } from './request-guards.js';
import { createWaveboardServer } from './server.js';

const FIXTURE_DIR = path.resolve(process.cwd(), 'test/fixtures/lantern-catalog');
const TEST_UI_HTML = '<!doctype html><html><head><title>Waveboard</title><script type="module">console.log(1)</script><style>body{}</style></head><body><div id="root"></div></body></html>';

function copyFixture(t: { after(fn: () => void): void }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-http-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.cpSync(FIXTURE_DIR, tmp, { recursive: true });
  return tmp;
}

function rawRequest(
  port: number,
  reqPath: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
) {
  return new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: reqPath,
        method: opts.method || 'GET',
        headers: opts.headers,
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode || 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

async function startTestServer(t: { after(fn: () => void | Promise<void>): void }) {
  const repo = copyFixture(t);
  const server = createWaveboardServer(
    {
      project: 'Lantern Catalog',
      repo,
      watch: false,
      fetchRemote: false,
      observePrs: false,
      notesFile: path.join(repo, '.tmp-notes.json'),
    },
    undefined,
    { uiHtml: TEST_UI_HTML },
  );
  const addr = await server.listen(0);
  t.after(() => server.close());
  return { repo, port: addr.port, origin: `http://127.0.0.1:${addr.port}`, server };
}

test('HTTP server rejects non-loopback Host, cross-origin mutations, and non-JSON writes', async (t) => {
  const { port, origin } = await startTestServer(t);

  // Non-loopback Host header is rejected with 403 FORBIDDEN_ORIGIN.
  const badHost = await rawRequest(port, '/api/snapshot', {
    headers: { Host: `evil.example:${port}` },
  });
  assert.equal(badHost.status, 403);
  assert.equal(JSON.parse(badHost.body).code, 'FORBIDDEN_ORIGIN');

  // Cross-origin mutation is rejected with 403 FORBIDDEN_ORIGIN.
  const badOrigin = await rawRequest(port, '/api/notes/LANTERN-001', {
    method: 'PUT',
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: 'https://evil.example',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ note: 'blocked' }),
  });
  assert.equal(badOrigin.status, 403);
  assert.equal(JSON.parse(badOrigin.body).code, 'FORBIDDEN_ORIGIN');

  // Cross-site Sec-Fetch-Site is rejected even with matching Origin.
  const crossSite = await rawRequest(port, '/api/notes/LANTERN-001', {
    method: 'PUT',
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: origin,
      'Sec-Fetch-Site': 'cross-site',
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ note: 'blocked' }),
  });
  assert.equal(crossSite.status, 403);
  assert.equal(JSON.parse(crossSite.body).code, 'FORBIDDEN_ORIGIN');

  // Missing application/json Content-Type on write is rejected with 415 UNSUPPORTED_MEDIA_TYPE.
  const badContentType = await rawRequest(port, '/api/notes/LANTERN-001', {
    method: 'PUT',
    headers: {
      Host: `127.0.0.1:${port}`,
      Origin: origin,
      'Sec-Fetch-Site': 'same-origin',
      'Content-Type': 'text/plain',
    },
    body: 'plain text',
  });
  assert.equal(badContentType.status, 415);
  assert.equal(JSON.parse(badContentType.body).code, 'UNSUPPORTED_MEDIA_TYPE');
});

test('GET / serves strict nonce CSP and public API endpoints work end-to-end', async (t) => {
  const { port, origin } = await startTestServer(t);

  // Strict CSP on GET /.
  const docRes = await rawRequest(port, '/', { headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(docRes.status, 200);
  const csp = String(docRes.headers['content-security-policy'] || '');
  assert.match(csp, /default-src 'none'/);
  const nonceMatch = csp.match(/script-src 'nonce-([^']+)'/);
  assert.ok(nonceMatch, 'CSP must include a script nonce');
  assert.ok(csp.includes(`style-src 'nonce-${nonceMatch[1]}'`));
  assert.ok(csp.includes("frame-ancestors 'none'"));
  assert.ok(docRes.body.includes(`nonce="${nonceMatch[1]}"`));
  assert.ok(docRes.body.includes('id="waveboard-live-bootstrap"'));

  // GET /api/snapshot returns tasks, autoWaves, capabilityMap, and traceability.
  const snapRes = await rawRequest(port, '/api/snapshot', { headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(snapRes.status, 200);
  const snap = JSON.parse(snapRes.body);
  assert.equal(snap.project, 'Lantern Catalog');
  assert.equal(snap.tasks.length, 4);
  assert.equal(snap.autoWaves.waves.length, 2);
  assert.equal(snap.capabilityMap.summary.totalCapabilities, 2);

  // GET /api/dependencies returns blockers, dependents, and pickupPath.
  const depRes = await rawRequest(port, '/api/dependencies?taskId=LANTERN-002', {
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(depRes.status, 200);
  const dep = JSON.parse(depRes.body);
  assert.equal(dep.taskId, 'LANTERN-002');
  assert.deepEqual(dep.blockers, ['LANTERN-001']);
  assert.deepEqual(dep.dependents, []);
  assert.deepEqual(dep.pickupPath, ['LANTERN-001', 'LANTERN-002']);

  const rootDepRes = await rawRequest(port, '/api/dependencies?taskId=LANTERN-001', {
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(rootDepRes.status, 200);
  assert.deepEqual(JSON.parse(rootDepRes.body).dependents, ['LANTERN-002']);

  // PUT /api/notes/:id saves and appends notes.
  const writeHeaders = {
    Host: `127.0.0.1:${port}`,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    'Content-Type': 'application/json',
  };
  const noteRes = await rawRequest(port, '/api/notes/LANTERN-001', {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ note: 'First note' }),
  });
  assert.equal(noteRes.status, 200);
  assert.equal(JSON.parse(noteRes.body).note, 'First note');

  const appendRes = await rawRequest(port, '/api/notes/LANTERN-001', {
    method: 'PUT',
    headers: writeHeaders,
    body: JSON.stringify({ note: 'Second note', append: true }),
  });
  assert.equal(appendRes.status, 200);
  assert.equal(JSON.parse(appendRes.body).note, 'First note · Second note');

  // POST /api/tasks/:id/ac/:acId toggles acceptance criterion.
  const acRes = await rawRequest(port, '/api/tasks/LANTERN-001/ac/AC-001', {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ done: true }),
  });
  assert.equal(acRes.status, 200);
  const acBody = JSON.parse(acRes.body);
  assert.equal(acBody.ok, true);
  assert.equal(acBody.task.ac.find((item: { id: string }) => item.id === 'AC-001')?.done, true);

  // GET /api/docs/check returns traceability audit.
  const docsRes = await rawRequest(port, '/api/docs/check', { headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(docsRes.status, 200);
  assert.ok(Array.isArray(JSON.parse(docsRes.body).findings));

  // Private routes are absent and return 404.
  for (const privatePath of ['/api/ai/stats', '/api/sessions', '/api/retro', '/api/plan/list']) {
    const res = await rawRequest(port, privatePath, { headers: { Host: `127.0.0.1:${port}` } });
    assert.equal(res.status, 404, `${privatePath} must not exist in Open Core`);
  }
});

test('renderStaticHtml produces standalone offline snapshot without private fields', async (t) => {
  const repo = copyFixture(t);
  const html = await renderStaticHtml(
    {
      project: 'Lantern Catalog',
      repo,
      fetchRemote: false,
      observePrs: false,
      notesFile: path.join(repo, '.tmp-notes.json'),
    },
    undefined,
    { isolated: true, uiHtml: TEST_UI_HTML },
  );

  const match = html.match(/<script id="waveboard-bootstrap" type="application\/json">([\s\S]*?)<\/script>/);
  assert.ok(match, 'Static export must embed waveboard-bootstrap JSON');
  const snap = JSON.parse(match[1]);
  assert.equal(snap.project, 'Lantern Catalog');
  assert.equal(snap.tasks.length, 4);
  assert.equal(snap.autoWaves.waves.length, 2);
  assert.deepEqual(snap.notes, {});
  assert.equal('sessions' in snap, false);
  assert.equal('retro' in snap, false);
  assert.equal(html.includes('waveboard-task-review'), false);
});

test('AC-001: task and docs HTTP endpoints reject unrelated worktreePath with zero disk reads or writes', async (t) => {
  const repo = copyFixture(t);
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', repo, ...args], {
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
    });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.test');
  git('config', 'commit.gpgSign', 'false');
  git('add', '.');
  git('commit', '-q', '-m', 'seed');

  const linkedWt = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-linked-wt-'));
  fs.rmSync(linkedWt, { recursive: true, force: true });
  t.after(() => fs.rmSync(linkedWt, { recursive: true, force: true }));
  git('worktree', 'add', '-q', '-b', 'feat/linked-wt', linkedWt, 'main');

  const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-outside-wt-'));
  t.after(() => fs.rmSync(outsideDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(outsideDir, '.waveboard/tasks'), { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'waveboard.json'), '{ invalid json should never be read');
  fs.writeFileSync(path.join(outsideDir, '.waveboard/tasks/LANTERN-999.md'), '---\nid: LANTERN-999\ntitle: Outside\nstatus: Draft\n---\n');
  const outsideBefore = fs.readdirSync(path.join(outsideDir, '.waveboard/tasks'));

  const server = createWaveboardServer(
    {
      project: 'Lantern Catalog',
      projectSlug: 'lantern-catalog',
      repo,
      watch: false,
      fetchRemote: false,
      observePrs: false,
      notesFile: path.join(repo, '.tmp-notes.json'),
    },
    undefined,
    { uiHtml: TEST_UI_HTML },
  );
  const addr = await server.listen(0);
  t.after(() => server.close());
  const port = addr.port;
  const origin = `http://127.0.0.1:${port}`;
  const writeHeaders = {
    Host: `127.0.0.1:${port}`,
    Origin: origin,
    'Sec-Fetch-Site': 'same-origin',
    'Content-Type': 'application/json',
  };

  // Unrelated temp directory is rejected on task GET, task POST, docs GET, docs POST without reading/writing disk.
  const badTaskGet = await rawRequest(port, `/api/tasks/LANTERN-999?worktreePath=${encodeURIComponent(outsideDir)}`, {
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(badTaskGet.status, 403);
  assert.equal(JSON.parse(badTaskGet.body).code, 'INVALID_WORKTREE_PATH');

  const badTaskPost = await rawRequest(port, '/api/tasks', {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ title: 'Should not write', worktreePath: outsideDir, apply: true }),
  });
  assert.equal(badTaskPost.status, 403);
  assert.equal(JSON.parse(badTaskPost.body).code, 'INVALID_WORKTREE_PATH');

  const badDocsGet = await rawRequest(port, `/api/docs/check?worktreePath=${encodeURIComponent(outsideDir)}`, {
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(badDocsGet.status, 403);
  assert.equal(JSON.parse(badDocsGet.body).code, 'INVALID_WORKTREE_PATH');

  const badDocsPost = await rawRequest(port, '/api/docs/create', {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({ kind: 'adr', id: 'ADR-0099-evil', title: 'Evil', worktreePath: outsideDir, apply: true }),
  });
  assert.equal(badDocsPost.status, 403);
  assert.equal(JSON.parse(badDocsPost.body).code, 'INVALID_WORKTREE_PATH');

  assert.deepEqual(fs.readdirSync(path.join(outsideDir, '.waveboard/tasks')), outsideBefore);
  assert.equal(fs.existsSync(path.join(outsideDir, 'docs')), false);

  // Linked --git-common-dir worktree is accepted.
  const okTaskGet = await rawRequest(port, `/api/tasks/LANTERN-001?worktreePath=${encodeURIComponent(linkedWt)}`, {
    headers: { Host: `127.0.0.1:${port}` },
  });
  assert.equal(okTaskGet.status, 200);
});

test('AC-004 & AC-005: same-site GET 403, effectiveSlug 409, nosniff headers, and >1 MiB body abort', async (t) => {
  const origin = 'http://127.0.0.1:4317';
  assert.equal(allowsScopedOrigin({ method: 'GET', headers: {} }, origin), true);
  assert.equal(allowsScopedOrigin({ method: 'GET', headers: { 'sec-fetch-site': 'same-origin' } }, origin), true);
  assert.equal(allowsScopedOrigin({ method: 'GET', headers: { 'sec-fetch-site': 'same-site' } }, origin), false);
  assert.equal(allowsScopedOrigin({ method: 'GET', headers: { 'sec-fetch-site': 'cross-site' } }, origin), false);
  assert.equal(allowsScopedOrigin({ method: 'GET', headers: { 'sec-fetch-site': 'none' } }, origin), false);

  const repo = copyFixture(t);
  const server = createWaveboardServer(
    {
      project: 'Lantern Catalog',
      projectSlug: 'lantern-catalog',
      repo,
      watch: false,
      fetchRemote: false,
      observePrs: false,
      notesFile: path.join(repo, '.tmp-notes.json'),
    },
    undefined,
    { uiHtml: TEST_UI_HTML },
  );
  const addr = await server.listen(0);
  t.after(() => server.close());
  const port = addr.port;
  const serverOrigin = `http://127.0.0.1:${port}`;

  // Sec-Fetch-Site: same-site is rejected on /api/* reads.
  for (const apiPath of ['/api/snapshot', '/api/tasks/LANTERN-001', '/api/docs/check']) {
    const res = await rawRequest(port, apiPath, {
      headers: { Host: `127.0.0.1:${port}`, 'Sec-Fetch-Site': 'same-site' },
    });
    assert.equal(res.status, 403, `expected 403 on ${apiPath}`);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
  }

  // nosniff is present on HTML and JSON responses.
  const htmlRes = await rawRequest(port, '/', { headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(htmlRes.status, 200);
  assert.equal(htmlRes.headers['x-content-type-options'], 'nosniff');
  const snapRes = await rawRequest(port, '/api/snapshot', { headers: { Host: `127.0.0.1:${port}` } });
  assert.equal(snapRes.status, 200);
  assert.equal(snapRes.headers['x-content-type-options'], 'nosniff');

  // effectiveSlug from config.projectSlug rejects mismatched x-waveboard-project-slug with 409.
  const slugMismatch = await rawRequest(port, '/api/snapshot', {
    headers: { Host: `127.0.0.1:${port}`, 'x-waveboard-project-slug': 'wrong-project' },
  });
  assert.equal(slugMismatch.status, 409);
  assert.equal(JSON.parse(slugMismatch.body).code, 'PROJECT_MISMATCH');

  // >1 MiB body aborts the incoming request stream via req.destroy() before client finishes streaming.
  const aborted = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { req.destroy(); resolve(false); }, 1500);
    const done = (val: boolean) => { clearTimeout(timer); resolve(val); };
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/api/notes/LANTERN-001',
        method: 'PUT',
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: serverOrigin,
          'Sec-Fetch-Site': 'same-origin',
          'Content-Type': 'application/json',
          'Transfer-Encoding': 'chunked',
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => done(false));
      },
    );
    req.on('error', () => done(true));
    req.on('close', () => done(true));
    // Write >1 MiB without ending the request: only req.destroy() tears down the stream mid-upload.
    req.write(`{"note":"${'x'.repeat(1024 * 1024 + 4096)}`);
  });
  assert.equal(aborted, true, 'server must destroy the incoming stream once body exceeds 1 MiB');
});
