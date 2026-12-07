// Open Core HTTP router wiring the live UI, SSE events, snapshots, dependencies, notes, tasks, and docs.
import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { BoardConfig, BoardService } from '../board/board.js';
import {
  PROJECTS_HEALTH_TIMEOUT_MS,
  configsDirectory,
  createHealthProbeCache,
  discoverProjects,
  loadProjectConfigs,
  localBoardUrl,
} from '../board/projects.js';
import { createDependencyTrace } from '../domain/dependency-trace.mjs';
import { sendLiveBoardDocument } from './board-document.js';
import { createDocsHttp } from './docs-routes.js';
import { readUiHtml as defaultReadUiHtml } from './export.js';
import { createTaskHttp } from './task-routes.js';

export const JSON_CONTENT_TYPE = /^application\/json(?:\s*;|$)/i;

export type ServerConfig = BoardConfig;
export type JsonFields = Record<string, unknown>;

export interface ServerOptions {
  configsDir?: string;
  projectSlug?: string;
  configPath?: string;
  startedBy?: string;
  uiHtml?: string;
}

export interface RouteOptions extends ServerOptions {
  loopbackOrigin?: (req: IncomingMessage) => string | null;
  readJsonBody?: (req: IncomingMessage) => Promise<JsonFields>;
  sendJson?: (res: ServerResponse, status: number, body: unknown) => void;
  readUiHtml?: () => string;
}

const SSE_KEEPALIVE_MS = 25_000;

function defaultLoopbackOrigin(req: IncomingMessage) {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) return null;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return null;
  return `http://${host}`;
}

function defaultReadJsonBody(req: IncomingMessage): Promise<JsonFields> {
  return new Promise((resolve, reject) => {
    let body = '';
    let bytes = 0;
    let settled = false;
    const failRead = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      bytes += Buffer.isBuffer(chunk) ? chunk.length : Buffer.byteLength(chunk);
      if (bytes > 1024 * 1024) {
        req.destroy();
        failRead(new Error('Body too large'));
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      try {
        resolve(body ? (JSON.parse(body) as JsonFields) : {});
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', (err) => failRead(err instanceof Error ? err : new Error(String(err))));
  });
}

function defaultSendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

function normalizeError(err: unknown) {
  const rec = err as { status?: unknown; code?: unknown; message?: unknown } | null;
  const status =
    typeof rec?.status === 'number' && Number.isInteger(rec.status) && rec.status >= 400 && rec.status < 600
      ? rec.status
      : 500;
  const code = status < 500 && typeof rec?.code === 'string' ? rec.code : 'INTERNAL_ERROR';
  const error = status < 500 && typeof rec?.message === 'string' ? rec.message : 'Request failed.';
  return { status, code, error };
}

export function createWaveboardRoutes(service: BoardService, opts: RouteOptions = {}) {
  const configsDir = opts.configsDir ?? configsDirectory;
  const projectSlug = opts.projectSlug ?? service.config.projectSlug;
  const configPath = opts.configPath ? (() => { try { return fs.realpathSync(opts.configPath); } catch { return opts.configPath; } })() : undefined;
  const startedBy = opts.startedBy;
  const loopbackOrigin = opts.loopbackOrigin ?? defaultLoopbackOrigin;
  const readJsonBody = opts.readJsonBody ?? defaultReadJsonBody;
  const sendJson = opts.sendJson ?? defaultSendJson;
  const uiHtml = opts.uiHtml;
  const loadUiHtml = opts.readUiHtml ?? (uiHtml !== undefined ? () => uiHtml : defaultReadUiHtml);

  const probeCache = createHealthProbeCache();
  const sseClients = new Set<{ res: ServerResponse; unsub: () => void; keepalive: ReturnType<typeof setInterval> }>();

  const taskHttp = createTaskHttp(service.taskService, { loopbackOrigin, readJsonBody, sendJson });
  const docsHttp = createDocsHttp(service, { loopbackOrigin, readJsonBody, sendJson });

  function handleSse(req: IncomingMessage, res: ServerResponse) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
    });
    res.write(`data: ${JSON.stringify({ type: 'connected', at: new Date().toISOString() })}\n\n`);

    const unsub = service.subscribe((event) => {
      if (!res.writableEnded && !res.destroyed) {
        res.write(`data: ${JSON.stringify(event)}\n\n`);
      }
    });
    const keepalive = setInterval(() => {
      if (!res.writableEnded && !res.destroyed) res.write(': keepalive\n\n');
    }, SSE_KEEPALIVE_MS);
    keepalive.unref?.();

    const entry = { res, unsub, keepalive };
    sseClients.add(entry);
    const cleanup = () => {
      if (!sseClients.delete(entry)) return;
      clearInterval(keepalive);
      unsub();
    };
    req.once('close', cleanup);
    res.once('close', cleanup);
  }

  async function respond(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { pathname } = url;
    const method = req.method || 'GET';

    try {
      if (pathname === '/' || pathname === '/index.html') {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        }
        const html = loadUiHtml();
        let bootstrap: Record<string, unknown> | undefined;
        try {
          const snap = await service.getSnapshot(url.searchParams.get('preset') || undefined);
          bootstrap = { 'waveboard-live-bootstrap': snap };
        } catch {
          // Serve shell even if initial snapshot fails so the UI can display the error cleanly.
        }
        return sendLiveBoardDocument(res, html, bootstrap);
      }

      if (pathname === '/api/health' || pathname === '/api/board/health') {
        if (method !== 'GET' && method !== 'HEAD') {
          return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        }
        const presets = (service.config.presets || []).map((p) => p.id);
        return sendJson(res, 200, {
          ok: true,
          status: 'ok',
          project: service.config.project || '',
          ...(projectSlug ? { projectSlug } : {}),
          presets,
          pid: process.pid,
          ...(configPath ? { configPath } : {}),
          ...(startedBy ? { startedBy } : {}),
        });
      }

      if (pathname === '/api/snapshot' || pathname === '/api/board/snapshot') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        const presetId = url.searchParams.get('preset') || undefined;
        const snapshot = await service.getSnapshot(presetId);
        return sendJson(res, 200, { ...snapshot, ...(projectSlug ? { projectSlug } : {}) });
      }

      if (pathname === '/api/events') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        return handleSse(req, res);
      }

      if (pathname === '/api/projects') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        const entries = loadProjectConfigs(configsDir);
        const defaultUrl = loopbackOrigin(req) || localBoardUrl;
        const discovered = await discoverProjects(entries, {
          defaultUrl,
          timeoutMs: PROJECTS_HEALTH_TIMEOUT_MS,
          probeHealth: (base, timeoutMs) => probeCache.probe(base, timeoutMs),
        });
        return sendJson(res, 200, discovered);
      }

      if (pathname === '/api/board/refresh') {
        if (method !== 'POST') return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        let body: JsonFields = {};
        try {
          body = await readJsonBody(req);
        } catch {
          return sendJson(res, 400, { error: 'Invalid JSON body.', code: 'INVALID_JSON' });
        }
        const presetId =
          (typeof body.preset === 'string' && body.preset) ||
          url.searchParams.get('preset') ||
          undefined;
        const snapshot = await service.refresh(presetId);
        return sendJson(res, 200, { ok: true, snapshot: { ...snapshot, ...(projectSlug ? { projectSlug } : {}) } });
      }

      if (pathname === '/api/dependencies') {
        if (method !== 'GET') return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        const taskId = url.searchParams.get('taskId')?.trim() || '';
        if (!taskId) return sendJson(res, 400, { error: 'taskId query parameter is required.', code: 'MISSING_TASK_ID' });
        const presetId = url.searchParams.get('preset') || undefined;
        const snap = await service.getSnapshot(presetId);
        const byId = new Map(snap.tasks.map((t) => [t.id, t]));
        const task = byId.get(taskId);
        if (!task) return sendJson(res, 404, { error: `Task "${taskId}" not found.`, code: 'TASK_NOT_FOUND' });
        const trace = createDependencyTrace(byId, snap.plan.waveById);
        const blockers = trace.pending(task);
        const dependents = snap.plan.directUnblocks[task.id] || [];
        const pickup = trace.pickupPath(task.id);
        return sendJson(res, 200, {
          taskId: task.id,
          blockers,
          dependents,
          pickupPath: pickup ? pickup.map((t) => t.id) : [],
        });
      }

      if (pathname.startsWith('/api/notes/')) {
        if (method !== 'PUT') return sendJson(res, 405, { error: 'Method not allowed.', code: 'METHOD_NOT_ALLOWED' });
        const rawId = pathname.slice('/api/notes/'.length);
        if (!rawId || rawId.includes('/')) {
          return sendJson(res, 400, { error: 'Invalid task ID.', code: 'INVALID_TASK_ID' });
        }
        let taskId: string;
        try {
          taskId = decodeURIComponent(rawId);
        } catch {
          return sendJson(res, 400, { error: 'Malformed task ID encoding.', code: 'INVALID_TASK_ID' });
        }
        let body: JsonFields;
        try {
          body = await readJsonBody(req);
        } catch (err) {
          const isLarge = err instanceof Error && err.message === 'Body too large';
          return sendJson(res, isLarge ? 413 : 400, {
            error: isLarge ? 'Request body too large.' : 'Invalid JSON body.',
            code: isLarge ? 'BODY_TOO_LARGE' : 'INVALID_JSON',
          });
        }
        if (body.note !== undefined && typeof body.note !== 'string') {
          return sendJson(res, 400, { error: 'note must be a string.', code: 'INVALID_NOTE' });
        }
        const saved = service.notesStore.setNote(taskId, body.note ?? '', { append: body.append === true });
        service.notify('notes');
        return sendJson(res, 200, { ok: true, taskId: saved.taskId, note: String(saved.note || ''), notes: service.notesStore.read() });
      }

      if (await taskHttp.respond(req, res, url)) return;
      if (await docsHttp.respond(req, res, url)) return;

      return sendJson(res, 404, { error: 'Not found.', code: 'NOT_FOUND' });
    } catch (err) {
      if (!res.destroyed) {
        const { status, code, error } = normalizeError(err);
        sendJson(res, status, { error, code });
      }
    }
  }

  function stop() {
    probeCache.clear();
    for (const client of [...sseClients]) {
      sseClients.delete(client);
      clearInterval(client.keepalive);
      client.unsub();
      if (!client.res.writableEnded && !client.res.destroyed) client.res.end();
    }
  }

  return { respond, stop };
}
