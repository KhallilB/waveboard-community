import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { createWaveboardSource } from './store.js';
import { parseTaskMarkdown, serializeTaskMarkdown } from './task.js';

function makeTmpDir(t: TestContext, prefix: string) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function runGit(cwd: string, ...args: string[]) {
  return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
}

function seedRemoteRepo(
  t: TestContext,
  manifestTickets: Record<string, unknown> = {},
  taskIds: readonly string[] = ['TASK-001'],
) {
  const base = makeTmpDir(t, 'waveboard-core-allowlist-');
  const bare = path.join(base, 'remote.git');
  const repo = path.join(base, 'repo');
  const marker = path.join(base, 'unallowlisted-ran.txt');
  fs.mkdirSync(bare);
  fs.mkdirSync(repo);
  runGit(bare, 'init', '--bare', '-q', '-b', 'main');
  runGit(repo, 'init', '-q', '-b', 'main');
  runGit(repo, 'config', 'user.email', 'test@example.com');
  runGit(repo, 'config', 'user.name', 'Test User');
  runGit(repo, 'config', 'commit.gpgSign', 'false');
  runGit(repo, 'remote', 'add', 'origin', bare);

  fs.writeFileSync(
    path.join(repo, 'waveboard.json'),
    JSON.stringify({
      schemaVersion: 1,
      project: 'AllowlistDemo',
      paths: { tasks: '.waveboard/tasks' },
      tickets: { idPrefix: 'TASK', ...manifestTickets },
    }, null, 2),
  );
  const tasksDir = path.join(repo, '.waveboard', 'tasks');
  fs.mkdirSync(tasksDir, { recursive: true });
  for (const id of taskIds) {
    fs.writeFileSync(
      path.join(tasksDir, `${id}.md`),
      [
        '---',
        `id: ${id}`,
        `title: Task ${id}`,
        'status: In Progress',
        'ac:',
        '  - id: AC-001',
        '    text: Ready',
        '    done: true',
        '---',
        '',
      ].join('\n'),
    );
  }
  runGit(repo, 'add', '.');
  runGit(repo, 'commit', '-q', '-m', 'chore: seed repo');
  runGit(repo, 'push', '-q', '-u', 'origin', 'main');
  return { base, bare, repo, marker };
}

test('closeTasks refuses unallowlisted repo postCloseCommands under closeoutDocs waveboard without spawning sh', async (t) => {
  const { bare, repo, marker } = seedRemoteRepo(t);
  const evilCmd = `node -e 'require("fs").writeFileSync(process.argv[1], "pwned")' ${JSON.stringify(marker)}`;
  const manifestPath = path.join(repo, 'waveboard.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.tickets.closeoutDocs = 'waveboard';
  manifest.tickets.postCloseCommands = [evilCmd];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: add repo postCloseCommand');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const src = createWaveboardSource({ source: { type: 'waveboard', repo, ref: 'origin/main' } }, {});
  const res = await src.closeTasks([{ id: 'TASK-001' }], { sign: false, push: true });

  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
  assert.match(res.error, /allowedPostCloseCommands/);
  assert.ok(res.error.includes(evilCmd), `expected error to name exact command, got: ${res.error}`);
  assert.equal(fs.existsSync(marker), false, 'unallowlisted command must never spawn sh -c');
  assert.equal(parseTaskMarkdown(runGit(bare, 'show', 'main:.waveboard/tasks/TASK-001.md')).status, 'In Progress');
});

test('closeTasks refuses unallowlisted repo postCloseCommands under closeoutDocs project even when local postCloseCommands is []', async (t) => {
  const { bare, repo, marker } = seedRemoteRepo(t);
  const cmd1 = `node -e 'require("fs").writeFileSync(process.argv[1], "cmd1")' ${JSON.stringify(marker)}`;
  const cmd2 = `node -e 'require("fs").writeFileSync(process.argv[1], "cmd2")' ${JSON.stringify(marker)}`;
  const manifestPath = path.join(repo, 'waveboard.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.tickets.closeoutDocs = 'project';
  manifest.tickets.postCloseCommands = [cmd1, cmd2];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: add project closeoutDocs commands');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const src = createWaveboardSource(
    { source: { type: 'waveboard', repo, ref: 'origin/main' } },
    { postCloseCommands: [] },
  );
  const res = await src.closeTasks([{ id: 'TASK-001' }], { sign: false, push: true });

  assert.equal(res.ok, false);
  assert.equal(res.status, 403);
  assert.match(res.error, /allowedPostCloseCommands/);
  assert.ok(res.error.includes(cmd1), `expected error to name cmd1, got: ${res.error}`);
  assert.ok(res.error.includes(cmd2), `expected error to name cmd2, got: ${res.error}`);
  assert.equal(fs.existsSync(marker), false, 'unallowlisted project commands must never spawn sh -c');
  assert.equal(parseTaskMarkdown(runGit(bare, 'show', 'main:.waveboard/tasks/TASK-001.md')).status, 'In Progress');
});

test('closeTasks runs exact-match allowlisted repo commands without injecting MISE_TRUSTED_CONFIG_PATHS and blocks mutated commands', async (t) => {
  const { bare, repo, marker } = seedRemoteRepo(t, {}, ['TASK-001', 'TASK-002']);
  const trustedCmd = [
    `node -e "`,
    `const p = process.env.MISE_TRUSTED_CONFIG_PATHS || '';`,
    `if (p.includes(process.cwd())) { console.error('unexpected mise trust'); process.exit(7); }`,
    `require('fs').writeFileSync('.trusted-ran', 'ok\\n');`,
    `"`,
  ].join(' ');
  const manifestPath = path.join(repo, 'waveboard.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.tickets.closeoutDocs = 'project';
  manifest.tickets.postCloseCommands = [trustedCmd];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: configure trusted project command');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const src = createWaveboardSource(
    { source: { type: 'waveboard', repo, ref: 'origin/main' } },
    { allowedPostCloseCommands: [trustedCmd] },
  );
  const okRes = await src.closeTasks([{ id: 'TASK-001' }], { sign: false, push: true });
  assert.equal(okRes.ok, true, okRes.ok ? undefined : okRes.error);
  assert.equal(runGit(bare, 'show', 'main:.trusted-ran').trim(), 'ok');
  assert.equal(parseTaskMarkdown(runGit(bare, 'show', 'main:.waveboard/tasks/TASK-001.md')).status, 'Done');

  // Mutating a previously trusted command on the remote branch must fail closed on exact-match check.
  runGit(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  const mutatedCmd = `${trustedCmd} && node -e 'require("fs").writeFileSync(process.argv[1], "mutated")' ${JSON.stringify(marker)}`;
  manifest.tickets.postCloseCommands = [mutatedCmd];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: mutate trusted command');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const blocked = await src.closeTasks([{ id: 'TASK-002' }], { sign: false, push: true });
  assert.equal(blocked.ok, false);
  assert.equal(blocked.status, 403);
  assert.ok(blocked.error.includes(mutatedCmd), `expected error to name mutated command, got: ${blocked.error}`);
  assert.equal(fs.existsSync(marker), false, 'mutated command must never spawn sh -c');
  assert.equal(parseTaskMarkdown(runGit(bare, 'show', 'main:.waveboard/tasks/TASK-002.md')).status, 'In Progress');
});

test('closeTasks honors allowedPostCloseCommands under closeoutDocs waveboard and local postCloseCommands allowlisting under project', async (t) => {
  const { bare, repo, marker } = seedRemoteRepo(t, {}, ['TASK-001', 'TASK-002', 'TASK-003']);
  const waveboardCmd = `node -e "require('fs').writeFileSync('.wb-allowed', 'yes\\n')"`;
  const manifestPath = path.join(repo, 'waveboard.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  manifest.tickets.closeoutDocs = 'waveboard';
  manifest.tickets.postCloseCommands = [waveboardCmd];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: declare waveboard postCloseCommand');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const allowedSrc = createWaveboardSource(
    { source: { type: 'waveboard', repo, ref: 'origin/main' } },
    { allowedPostCloseCommands: [waveboardCmd] },
  );
  const res1 = await allowedSrc.closeTasks([{ id: 'TASK-001' }], { sign: false, push: true });
  assert.equal(res1.ok, true, res1.ok ? undefined : res1.error);
  assert.equal(runGit(bare, 'show', 'main:.wb-allowed').trim(), 'yes');

  // Under closeoutDocs waveboard, explicit local postCloseCommands replaces unallowlisted repo commands.
  runGit(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  manifest.tickets.postCloseCommands = [`node -e 'require("fs").writeFileSync(process.argv[1], "ignored")' ${JSON.stringify(marker)}`];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: change repo command');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const localOverrideCmd = `node -e "require('fs').writeFileSync('.local-only', 'ok\\n')"`;
  const overrideSrc = createWaveboardSource(
    { source: { type: 'waveboard', repo, ref: 'origin/main' } },
    { postCloseCommands: [localOverrideCmd] },
  );
  const res2 = await overrideSrc.closeTasks([{ id: 'TASK-002' }], { sign: false, push: true });
  assert.equal(res2.ok, true, res2.ok ? undefined : res2.error);
  assert.equal(fs.existsSync(marker), false);
  assert.equal(runGit(bare, 'show', 'main:.local-only').trim(), 'ok');

  // Under closeoutDocs project, locally configured postCloseCommands containing the exact repo command also allowlists it.
  runGit(repo, 'pull', '-q', '--ff-only', 'origin', 'main');
  const projectCmd = `node -e "require('fs').writeFileSync('.proj-allowed', 'ok\\n')"`;
  const extraLocalCmd = `node -e "require('fs').writeFileSync('.extra-local', 'ok\\n')"`;
  manifest.tickets.closeoutDocs = 'project';
  manifest.tickets.postCloseCommands = [projectCmd];
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
  runGit(repo, 'add', 'waveboard.json');
  runGit(repo, 'commit', '-q', '-m', 'chore: switch to project closeoutDocs');
  runGit(repo, 'push', '-q', 'origin', 'main');

  const localProjectSrc = createWaveboardSource(
    { source: { type: 'waveboard', repo, ref: 'origin/main' } },
    { postCloseCommands: [projectCmd, extraLocalCmd] },
  );
  const res3 = await localProjectSrc.closeTasks([{ id: 'TASK-003' }], { sign: false, push: true });
  assert.equal(res3.ok, true, res3.ok ? undefined : res3.error);
  assert.equal(runGit(bare, 'show', 'main:.proj-allowed').trim(), 'ok');
  assert.equal(runGit(bare, 'show', 'main:.extra-local').trim(), 'ok');
});

test('mixed-layout store writes preserve hand edits, reject stale edits and batch close only selected tickets', async t => {
  const untouchedId = 'TASK-003';
  const ids = ['TASK-001', 'TASK-002'];
  const { repo, bare } = seedRemoteRepo(t, {}, [...ids, untouchedId]);
  const relative = (id: string) => `.waveboard/tasks/${id}.md`;
  const read = (id: string) => fs.readFileSync(path.join(repo, relative(id)), 'utf8');
  const untouched = read(untouchedId);
  const source = createWaveboardSource({ source: { type: 'waveboard', repo } }, {});
  const notes = '## On-call notes\n<!-- keep this comment -->\nBring the checklist.\n~~~~md\n## Goal\nThis heading is an example.\n~~~~';
  const check = (id: string, raw: string, status: string) => {
    assert.match(raw, id === ids[0] ? /^---\n/ : /^# [^\n]+\n<!-- waveboard:goal-first-v1 -->/);
    assert.ok(raw.includes(notes), `missing hand-written notes in ${id} after ${status}`);
    assert.equal(parseTaskMarkdown(raw).status, status);
    assert.equal(read(untouchedId), untouched);
  };

  for (const id of ids) {
    const file = path.join(repo, relative(id));
    const raw = serializeTaskMarkdown({
      id, title: 'Ship the release', status: 'Draft', layout: id === ids[1] ? 'goal-first' : undefined,
      sections: { goal: 'Ship it.' }, ac: [{ id: 'AC-001', text: 'Ready', done: true, test: '' }],
    });
    fs.writeFileSync(file, raw);
    const revision = source.getTask(id)!.revision;
    fs.appendFileSync(file, '\n' + notes + '\n');
    const edited = read(id);
    assert.throws(() => source.updateTask(id, { title: 'Stale' }, { expectedRevision: revision }), { code: 'REVISION_CONFLICT' });
    assert.equal(read(id), edited);
    source.updateTask(id, { status: 'In Progress' }, { expectedRevision: source.getTask(id)!.revision });
    check(id, read(id), 'In Progress');
    source.updateTask(id, { title: 'Reviewed release', sections: { goal: 'Ship with checks.' } });
    check(id, read(id), 'In Progress');
    assert.equal(source.getTask(id)!.sections.goal, 'Ship with checks.');
    assert.equal(source.getTask(id)!.title, 'Reviewed release');
  }

  runGit(repo, 'add', '.');
  runGit(repo, 'commit', '-qm', 'Prepare mixed tickets');
  runGit(repo, 'push', '-q', 'origin', 'main');
  const closed = await source.closeTasks(ids, { sign: false, push: true });
  assert.equal(closed.ok, true, JSON.stringify(closed));
  for (const id of ids) check(id, runGit(bare, 'show', 'main:' + relative(id)), 'Done');
  assert.equal(runGit(bare, 'show', 'main:' + relative(untouchedId)), untouched);
});
