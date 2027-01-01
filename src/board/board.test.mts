import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createBoardService, type BoardChangeEvent } from './board.js';

const FIXTURE_DIR = path.resolve(process.cwd(), 'test/fixtures/lantern-catalog');

function copyFixture(t: { after(fn: () => void): void }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'waveboard-board-test-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.cpSync(FIXTURE_DIR, tmp, { recursive: true });
  return tmp;
}

test('createBoardService assembles snapshot, autoWaves, capabilityMap, and traceability on lantern-catalog', async (t) => {
  const repo = copyFixture(t);
  const service = createBoardService({
    project: 'Lantern Catalog',
    repo,
    watch: false,
    fetchRemote: false,
    observePrs: false,
    notesFile: path.join(repo, '.tmp-notes.json'),
  });
  t.after(() => service.stop());

  service.notesStore.setNote('LANTERN-001', 'Changed: drafted field schema');
  const snap = await service.getSnapshot();

  assert.equal(snap.project, 'Lantern Catalog');
  assert.equal(snap.projectSlug, 'lantern-catalog');
  assert.equal(snap.activePreset, 'default');
  assert.equal(snap.sourceType, 'waveboard');
  assert.equal(snap.writable, true);
  assert.equal(snap.tasks.length, 4);

  // Verify autoWaves: LANTERN-001, LANTERN-003, LANTERN-004 in Wave 1; LANTERN-002 (depends on LANTERN-001) in Wave 2.
  assert.equal(snap.autoWaves.waves.length, 2);
  assert.equal(snap.waves.length, 2);
  assert.equal(snap.autoWaves.waveById['LANTERN-001'], 1);
  assert.equal(snap.autoWaves.waveById['LANTERN-003'], 1);
  assert.equal(snap.autoWaves.waveById['LANTERN-004'], 1);
  assert.equal(snap.autoWaves.waveById['LANTERN-002'], 2);

  // Verify taskStatus enrichment and note checkpoint parsing.
  const t1 = snap.tasks.find((task) => task.id === 'LANTERN-001');
  const t2 = snap.tasks.find((task) => task.id === 'LANTERN-002');
  assert.ok(t1);
  assert.ok(t2);
  assert.equal(t1.taskStatus.phase, 'ready');
  assert.equal(t1.taskStatus.summary.checkpoint?.changed, 'drafted field schema');
  assert.equal(t2.taskStatus.phase, 'blocked');
  assert.deepEqual(t2.taskStatus.summary.openDependencies, ['LANTERN-001']);
  assert.equal(snap.notes['LANTERN-001'], 'Changed: drafted field schema');

  // Verify capabilityMap rolls up the two slice docs and detects the two unlinked tasks.
  assert.equal(snap.capabilityMap.summary.totalCapabilities, 2);
  assert.equal(snap.capabilityMap.summary.unlinkedTasks, 2);
  const fieldsCap = snap.capabilityMap.capabilities.find((c) => c.id === 'SLICE-catalog-fields');
  const iconCap = snap.capabilityMap.capabilities.find((c) => c.id === 'SLICE-catalog-icon');
  assert.ok(fieldsCap);
  assert.ok(iconCap);
  assert.deepEqual(fieldsCap.tasks.map((task) => task.id), ['LANTERN-001']);
  assert.deepEqual(iconCap.tasks.map((task) => task.id), ['LANTERN-003']);
  assert.deepEqual(snap.capabilityMap.unlinkedTasks.map((task) => task.id), ['LANTERN-002', 'LANTERN-004']);

  // Verify traceability audit ran and produced graph nodes.
  assert.ok(snap.traceability);
  assert.ok(Array.isArray(snap.traceability.findings));
  assert.ok(snap.traceability.graph.nodes.length >= 2);
  assert.equal(snap.taskVocab.idPrefix, 'LANTERN');
});

test('createBoardService notifies subscribers on mutations, refresh, and live fs.watch changes', async (t) => {
  const repo = copyFixture(t);
  const service = createBoardService({
    project: 'Lantern Catalog',
    repo,
    watch: true,
    fetchRemote: false,
    observePrs: false,
    notesFile: path.join(repo, '.tmp-notes.json'),
  });
  t.after(() => service.stop());

  const events: BoardChangeEvent[] = [];
  const unsubscribe = service.subscribe((event) => {
    events.push(event);
  });

  // Task mutation notifies subscribers immediately.
  service.taskService.toggleAc('LANTERN-001', 'AC-001', true);
  assert.equal(events.at(-1)?.reason, 'tasks');

  // Refresh notifies subscribers.
  await service.refresh();
  assert.equal(events.at(-1)?.reason, 'refresh');

  // File watch on docs/ triggers a debounced 'docs' notification.
  // A busy macOS host drops events from a just-started watcher, so rewrite until one arrives.
  const docFile = path.join(repo, 'docs/slices/SLICE-catalog-icon.md');
  const docEvent = await new Promise<BoardChangeEvent>((resolve, reject) => {
    let writes = 0;
    const writeDoc = () => fs.writeFileSync(
      docFile,
      `---\nid: SLICE-catalog-icon\nkind: slice\n---\n\n# Catalog icon\n\nUpdated note ${++writes}.\n`,
    );
    const finish = (settle: () => void) => {
      clearInterval(rewrite);
      clearTimeout(deadline);
      stopWait();
      settle();
    };
    const stopWait = service.subscribe((event) => {
      if (event.reason === 'docs') finish(() => resolve(event));
    });
    const rewrite = setInterval(writeDoc, 250);
    const deadline = setTimeout(() => finish(() => reject(new Error('Timed out waiting for docs fs.watch event'))), 15_000);
    writeDoc();
  });
  assert.equal(docEvent.type, 'change');
  assert.equal(docEvent.reason, 'docs');

  // Unsubscribe stops further notifications.
  const countBefore = events.length;
  unsubscribe();
  service.notify('manual');
  assert.equal(events.length, countBefore);
});
