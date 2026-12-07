import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { MCP_PROFILES, RAW_TOOL_DEFINITIONS, toolsForProfile } from './definitions.js';
import { createWaveboardMcpServer } from './server.js';

const EXPECTED_FULL_TOOLS = [
  'list_projects',
  'get_board_summary',
  'list_tasks',
  'trace_dependencies',
  'recommend_next',
  'audit_graph',
  'refresh_board',
  'export_board_markdown',
  'create_task',
  'update_task',
  'relink_deps',
  'split_task',
  'toggle_check',
  'set_task_note',
  'scaffold_docs',
  'create_doc',
  'check_docs',
  'sync_docs',
] as const;

const EXPECTED_WORKER_TOOLS = [
  'list_projects',
  'get_board_summary',
  'list_tasks',
  'trace_dependencies',
  'recommend_next',
  'refresh_board',
  'toggle_check',
  'set_task_note',
] as const;

const EXPECTED_PLANNER_TOOLS = [
  'list_projects',
  'get_board_summary',
  'list_tasks',
  'trace_dependencies',
  'recommend_next',
  'audit_graph',
  'create_task',
  'update_task',
  'relink_deps',
  'split_task',
  'check_docs',
  'sync_docs',
] as const;

function findFixtureDir() {
  let dir = path.dirname(fileURLToPath(import.meta.url));
  for (let i = 0; i < 8; i += 1) {
    const candidate = path.join(dir, 'test', 'fixtures', 'lantern-catalog');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const cwdCandidate = path.resolve('test', 'fixtures', 'lantern-catalog');
  if (fs.existsSync(cwdCandidate)) return cwdCandidate;
  throw new Error('Could not locate test/fixtures/lantern-catalog');
}

function makeTempDir(prefix: string) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function assertResult(resp: unknown): Record<string, unknown> {
  assert.ok(resp && typeof resp === 'object' && 'result' in resp, 'Expected JSON-RPC result response');
  return (resp as { result: Record<string, unknown> }).result;
}

test('initialize and tools/list expose exact 18 Open Core tools and profiles', async (t) => {
  const fixtureDir = findFixtureDir();
  const notesDir = makeTempDir('wb-mcp-notes-');
  t.after(() => fs.rmSync(notesDir, { recursive: true, force: true }));

  assert.deepEqual([...MCP_PROFILES], ['worker', 'planner', 'full']);
  assert.equal(RAW_TOOL_DEFINITIONS.length, 18);
  assert.deepEqual(
    toolsForProfile('worker').map((tool) => tool.name),
    [...EXPECTED_WORKER_TOOLS],
  );
  assert.deepEqual(
    toolsForProfile('planner').map((tool) => tool.name),
    [...EXPECTED_PLANNER_TOOLS],
  );

  const server = createWaveboardMcpServer({
    repoDir: fixtureDir,
    notesDir,
    httpBaseUrl: '',
  });
  t.after(() => server.stop());

  const init = assertResult(
    await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } }),
  );
  const serverInfo = init.serverInfo as { name: string; version: string };
  assert.equal(serverInfo.name, 'waveboard-community');
  assert.ok(typeof serverInfo.version === 'string' && serverInfo.version.length > 0);

  const listed = assertResult(await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  const tools = listed.tools as { name: string }[];
  assert.equal(tools.length, 18);
  assert.deepEqual(
    tools.map((tool) => tool.name),
    [...EXPECTED_FULL_TOOLS],
  );
});

test('resources/list and resources/read expose only the 6 public read-only resources', async (t) => {
  const fixtureDir = findFixtureDir();
  const notesDir = makeTempDir('wb-mcp-res-');
  t.after(() => fs.rmSync(notesDir, { recursive: true, force: true }));

  const server = createWaveboardMcpServer({
    repoDir: fixtureDir,
    notesDir,
    httpBaseUrl: '',
  });
  t.after(() => server.stop());

  const listed = assertResult(await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'resources/list' }));
  const resources = listed.resources as { uri: string }[];
  assert.deepEqual(
    resources.map((r) => r.uri),
    [
      'waveboard://quickstart',
      'waveboard://projects',
      'waveboard://project/lantern-catalog/summary',
      'waveboard://project/lantern-catalog/manifest',
      'waveboard://project/lantern-catalog/task/{id}',
      'waveboard://project/lantern-catalog/traceability',
    ],
  );

  const quickstart = assertResult(
    await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'waveboard://quickstart' } }),
  );
  const quickstartContents = quickstart.contents as { uri: string; mimeType: string; text: string }[];
  assert.equal(quickstartContents[0].mimeType, 'text/markdown');
  assert.match(quickstartContents[0].text, /Waveboard Community MCP Quickstart/);

  const projects = assertResult(
    await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'waveboard://projects' } }),
  );
  const projectsContents = projects.contents as { text: string }[];
  const parsedProjects = JSON.parse(projectsContents[0].text) as { projects: { slug: string }[] };
  assert.deepEqual(
    parsedProjects.projects.map((p) => p.slug),
    ['lantern-catalog'],
  );

  const taskRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 4,
      method: 'resources/read',
      params: { uri: 'waveboard://project/lantern-catalog/task/LANTERN-001' },
    }),
  );
  const taskPayload = JSON.parse((taskRes.contents as { text: string }[])[0].text) as { task: { id: string } };
  assert.equal(taskPayload.task.id, 'LANTERN-001');

  const manifestRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 5,
      method: 'resources/read',
      params: { uri: 'waveboard://project/lantern-catalog/manifest' },
    }),
  );
  const manifestPayload = JSON.parse((manifestRes.contents as { text: string }[])[0].text) as {
    project: string;
    tickets: { idPrefix: string };
  };
  assert.equal(manifestPayload.project, 'Lantern Catalog');
  assert.equal(manifestPayload.tickets.idPrefix, 'LANTERN');
});

test('recommend_next, trace_dependencies, and audit_graph work against lantern-catalog in compact and json formats', async (t) => {
  const fixtureDir = findFixtureDir();
  const notesDir = makeTempDir('wb-mcp-tools-');
  t.after(() => fs.rmSync(notesDir, { recursive: true, force: true }));

  const server = createWaveboardMcpServer({
    repoDir: fixtureDir,
    notesDir,
    httpBaseUrl: '',
  });
  t.after(() => server.stop());

  const recJsonRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'recommend_next', arguments: { project: 'lantern-catalog', slots: 3, format: 'json' } },
    }),
  );
  assert.equal(recJsonRes.isError, false);
  const recJsonText = (recJsonRes.content as { text: string }[])[0].text;
  const recJson = JSON.parse(recJsonText) as { picks: { id: string }[] };
  assert.deepEqual(
    recJson.picks.map((p) => p.id),
    ['LANTERN-001', 'LANTERN-003', 'LANTERN-004'],
  );

  const recCompactRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'recommend_next', arguments: { project: 'lantern-catalog', slots: 3, format: 'compact' } },
    }),
  );
  assert.equal(recCompactRes.isError, false);
  const recCompactText = (recCompactRes.content as { text: string }[])[0].text;
  const compactIds = [...recCompactText.matchAll(/^\d+\.\s+(LANTERN-\d+)/gm)].map((m) => m[1]);
  assert.deepEqual(compactIds, ['LANTERN-001', 'LANTERN-003', 'LANTERN-004']);
  assert.ok(
    recCompactText.length < recJsonText.length,
    `Expected compact output (${recCompactText.length} chars) to be smaller than JSON (${recJsonText.length} chars)`,
  );

  const traceJsonRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'trace_dependencies', arguments: { project: 'lantern-catalog', taskId: 'LANTERN-002', format: 'json' } },
    }),
  );
  assert.equal(traceJsonRes.isError, false);
  const trace = JSON.parse((traceJsonRes.content as { text: string }[])[0].text) as {
    blockerIds: string[];
    pickupPath: { taskIds: string[] } | null;
  };
  assert.deepEqual(trace.blockerIds, ['LANTERN-001']);
  assert.deepEqual(trace.pickupPath?.taskIds, ['LANTERN-001', 'LANTERN-002']);

  const auditJsonRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'audit_graph', arguments: { project: 'lantern-catalog', format: 'json' } },
    }),
  );
  assert.equal(auditJsonRes.isError, false);
  const audit = JSON.parse((auditJsonRes.content as { text: string }[])[0].text) as {
    cycles: string[];
    stageAudit: { backwards: unknown[] };
  };
  assert.deepEqual(audit.cycles, []);
  assert.deepEqual(audit.stageAudit.backwards, []);

  const auditCompactRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'audit_graph', arguments: { project: 'lantern-catalog', format: 'compact' } },
    }),
  );
  assert.equal(auditCompactRes.isError, false);
  assert.match((auditCompactRes.content as { text: string }[])[0].text, /^AUDIT Lantern Catalog/);

  const noteRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 15,
      method: 'tools/call',
      params: { name: 'set_task_note', arguments: { project: 'lantern-catalog', taskId: 'LANTERN-001', note: 'Ready for review' } },
    }),
  );
  assert.equal(noteRes.isError, false);
  assert.equal((noteRes.content as { text: string }[])[0].text, 'NOTE LANTERN-001: Ready for review');

  const mdRes = assertResult(
    await server.handleMessage({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'export_board_markdown', arguments: { project: 'lantern-catalog', group_by: 'wave' } },
    }),
  );
  assert.equal(mdRes.isError, false);
  const mdText = (mdRes.content as { text: string }[])[0].text;
  assert.match(mdText, /LANTERN-001/);
  assert.match(mdText, /Ready for review/);
});

test('board summary, list_tasks, refresh_board, task CRUD, and docs tools work end-to-end', async (t) => {
  const repoDir = makeTempDir('wb-mcp-crud-');
  const notesDir = makeTempDir('wb-mcp-crud-notes-');
  t.after(() => fs.rmSync(repoDir, { recursive: true, force: true }));
  t.after(() => fs.rmSync(notesDir, { recursive: true, force: true }));

  fs.writeFileSync(
    path.join(repoDir, 'waveboard.json'),
    JSON.stringify({ schemaVersion: 1, project: 'Sandbox', tickets: { idPrefix: 'DEMO' } }, null, 2),
  );

  const server = createWaveboardMcpServer({
    repoDir,
    notesDir,
    httpBaseUrl: '',
  });
  t.after(() => server.stop());

  const call = async (id: number, name: string, args: Record<string, unknown> = {}) => {
    const res = assertResult(
      await server.handleMessage({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }),
    );
    assert.equal(res.isError, false, `Expected ${name} to succeed, got: ${(res.content as { text: string }[])[0].text}`);
    return (res.content as { text: string }[])[0].text;
  };

  const created1 = JSON.parse(
    await call(1, 'create_task', {
      title: 'Define schema',
      status: 'To Do',
      ac: [{ id: 'AC-001', text: 'Schema validates' }],
      format: 'json',
    }),
  ) as { task: { id: string }; revision: string };
  assert.equal(created1.task.id, 'DEMO-001');

  const created2 = JSON.parse(
    await call(2, 'create_task', {
      title: 'Wire endpoint',
      status: 'To Do',
      deps: ['DEMO-001'],
      format: 'json',
    }),
  ) as { task: { id: string } };
  assert.equal(created2.task.id, 'DEMO-002');

  const updated = await call(3, 'update_task', {
    taskId: 'DEMO-001',
    priority: 'high',
    expectedRevision: created1.revision,
  });
  assert.match(updated, /^TASK UPDATED DEMO-001/);

  const toggled = await call(4, 'toggle_check', {
    taskId: 'DEMO-001',
    acId: 'AC-001',
    done: true,
    proof: { class: 'manual', target: 'verified-in-test' },
  });
  assert.match(toggled, /^AC DEMO-001 AC-001=DONE/);

  const relinkPreview = await call(5, 'relink_deps', {
    changes: [{ taskId: 'DEMO-002', add: [{ id: 'DEMO-001', kind: 'contract' }] }],
    apply: false,
  });
  assert.match(relinkPreview, /^RELINK DRY_RUN \(1\)/);

  const splitPreview = await call(6, 'split_task', {
    taskId: 'DEMO-002',
    slices: [{ title: 'Wire endpoint base' }, { title: 'Add endpoint validation' }],
    apply: false,
  });
  assert.match(splitPreview, /^SPLIT DRY_RUN DEMO-002 -> \+1 slice/);

  const summary = await call(7, 'get_board_summary', { view: 'standard' });
  assert.match(summary, /PROJECT Sandbox/);

  const list = await call(8, 'list_tasks', { ready_only: true });
  assert.match(list, /DEMO-001/);
  assert.doesNotMatch(list, /DEMO-002/);

  const refreshed = await call(9, 'refresh_board', {});
  assert.match(refreshed, /^REFRESHED Sandbox/);

  const scaffolded = await call(10, 'scaffold_docs', {
    areas: ['core'],
    verticals: ['catalog'],
    force: true,
    apply: true,
  });
  assert.match(scaffolded, /^DOCS_SCAFFOLD \(APPLIED/);

  const createdDoc = await call(11, 'create_doc', {
    kind: 'guide',
    area: 'core',
    id: 'GUIDE-getting-started',
    title: 'Getting Started',
  });
  assert.match(createdDoc, /^DOC CREATED GUIDE-getting-started/);

  const checkedDocs = await call(12, 'check_docs', {});
  assert.match(checkedDocs, /^DOCS_AUDIT Sandbox/);

  const syncedDocs = await call(13, 'sync_docs', { apply: true });
  assert.match(syncedDocs, /^DOCS_SYNC \(APPLIED/);
});

