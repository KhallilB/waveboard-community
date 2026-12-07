// Atomic JSON file store for per-project task notes shared between MCP and HTTP API.

import fs from 'node:fs';
import path from 'node:path';

type Notes = Record<string, unknown>;

export function createNotesStore(filePath: string) {
  function read(): Notes {
    if (!fs.existsSync(filePath)) return {};
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Notes : {};
    } catch {
      return {};
    }
  }

  function write(map: Notes) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(map, null, 2) + '\n');
    fs.renameSync(tmp, filePath);
  }

  function setNote(taskId: unknown, note: unknown, opts: { append?: boolean } = {}) {
    const id = String(taskId || '').trim();
    if (!id) throw new Error('taskId is required');
    const map = read();
    const clean = String(note || '').trim();
    if (opts.append && clean) {
      const existing = String(map[id] || '').trim();
      if (!existing) map[id] = clean;
      else if (existing.includes(clean)) map[id] = existing;
      else map[id] = `${existing} · ${clean}`;
    } else if (clean) {
      map[id] = clean;
    } else {
      delete map[id];
    }
    write(map);
    return { taskId: id, note: map[id] || '' };
  }

  return { filePath, read, setNote };
}
