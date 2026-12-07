import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { renderStaticHtml } from './export.js';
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
