// Loopback-protected HTTP endpoints for Open Core task CRUD, acceptance criteria, relink, and split.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { RelinkChange, SplitSpec, createTaskService } from '../tasks/service.js';
import type { DependencyInput, TaskEvidence, TaskPatch } from '../tasks/task.js';
import { allowsScopedOrigin } from './request-guards.js';

type TaskService = ReturnType<typeof createTaskService>;
type JsonBody = Record<string, unknown>;
type RequestError = JsonBody & { status?: number; message?: string; code?: string };

export type TaskHttpHandlers = {
  loopbackOrigin(req: IncomingMessage): string | null;
  readJsonBody(req: IncomingMessage): Promise<unknown>;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
};

const JSON_CT_RE = /^application\/json(?:\s*;|$)/i;
const ERROR_DETAIL_KEYS = ['errors', 'missingDeps', 'cycles', 'taskId', 'wave', 'currentRevision', 'task', 'details'];
const TRANSPORT_KEYS = new Set(['preset', 'presetId', 'worktreePath', 'apply', 'expectedRevision']);

const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

function decodeSegment(raw: string) {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw fail(400, 'INVALID_TASK_ID', 'Malformed task ID encoding.');
  }
}

function stripTransportKeys(body: JsonBody) {
  const out: JsonBody = {};
  for (const [k, v] of Object.entries(body)) {
    if (!TRANSPORT_KEYS.has(k)) out[k] = v;
  }
  return out;
}

function extractOpts(url: URL, body: JsonBody | null = null) {
  const opts: Record<string, unknown> = {};
  const presetId = body?.preset || body?.presetId || url.searchParams.get('preset') || undefined;
  const worktreePath = body?.worktreePath || url.searchParams.get('worktreePath') || undefined;
  if (typeof presetId === 'string' && presetId) opts.presetId = presetId;
  if (typeof worktreePath === 'string' && worktreePath) opts.worktreePath = worktreePath;
  if (body && body.apply !== undefined) {
    if (typeof body.apply !== 'boolean') throw fail(400, 'INVALID_APPLY', 'apply must be a boolean.');
    opts.apply = body.apply;
  }
  if (body && body.expectedRevision !== undefined) opts.expectedRevision = body.expectedRevision;
  if (body && body.now !== undefined) opts.now = body.now;
  return opts;
}

function normalizeRelinkChanges(raw: unknown, fallbackTaskId?: string, expectedRevision?: unknown): RelinkChange[] {
  if (!Array.isArray(raw)) throw fail(400, 'INVALID_CHANGES', 'changes must be a non-empty array.');
  return raw.map((item) => {
    const rec = item && typeof item === 'object' && !Array.isArray(item) ? (item as JsonBody) : {};
    const taskId = typeof rec.taskId === 'string' && rec.taskId.trim() ? rec.taskId.trim() : (fallbackTaskId || '');
    const add = (rec.add ?? rec.addDeps) as readonly DependencyInput[] | null | undefined;
    const remove = (rec.remove ?? rec.removeDeps) as readonly DependencyInput[] | null | undefined;
    const set = (rec.set ?? rec.deps) as readonly DependencyInput[] | null | undefined;
    const rev = (rec.expectedRevision ?? expectedRevision) as string | null | undefined;
    return {
      taskId,
      ...(add !== undefined ? { add } : {}),
      ...(remove !== undefined ? { remove } : {}),
      ...(set !== undefined ? { set } : {}),
      ...(rev !== undefined ? { expectedRevision: rev } : {}),
    };
  });
}

function normalizeSplitSpec(body: JsonBody): SplitSpec {
  if (Array.isArray(body.slices)) return body as unknown as SplitSpec;
  if (Array.isArray(body.children)) {
    const slices = body.children.map((child) => {
      const rec = child && typeof child === 'object' && !Array.isArray(child) ? (child as JsonBody) : {};
      return {
        ...(typeof rec.id === 'string' ? { id: rec.id } : {}),
        title: typeof rec.title === 'string' ? rec.title : '',
        ...(typeof rec.goal === 'string' ? { goal: rec.goal } : {}),
        ...(Array.isArray(rec.ac) ? { ac: rec.ac as string[] } : {}),
        ...(Array.isArray(rec.deps) ? { deps: rec.deps as DependencyInput[] } : {}),
        ...(typeof rec.seam === 'string' ? { seam: rec.seam } : {}),
      };
    });
    return {
      slices,
      ...(typeof body.chain === 'boolean' ? { chain: body.chain } : {}),
      ...(Array.isArray(body.rewireDependents) ? { rewireDependents: body.rewireDependents as SplitSpec['rewireDependents'] } : {}),
    };
  }
  return body as unknown as SplitSpec;
}

export function createTaskHttp(taskService: TaskService, { loopbackOrigin, readJsonBody, sendJson }: TaskHttpHandlers) {
  function sendError(res: ServerResponse, cause: unknown) {
    const err = cause as RequestError | null | undefined;
    const status =
      typeof err?.status === 'number' && Number.isInteger(err.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    const payload: JsonBody = {
      error: status < 500 ? (err?.message || 'Task request failed.') : 'Task operation failed.',
      code: status < 500 ? (err?.code || 'TASK_ERROR') : 'INTERNAL_ERROR',
    };
    if (status < 500) {
      for (const key of ERROR_DETAIL_KEYS) {
        if (err?.[key] !== undefined) payload[key] = err[key];
      }
    }
    sendJson(res, status, payload);
  }

  async function readWriteBody(req: IncomingMessage): Promise<JsonBody> {
    if (!JSON_CT_RE.test(req.headers['content-type'] || '')) {
      throw fail(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.');
    }
    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      if (err instanceof Error && err.message === 'Body too large') throw fail(413, 'BODY_TOO_LARGE', 'Request body too large.');
      throw fail(400, 'INVALID_JSON', 'Invalid JSON body.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw fail(400, 'INVALID_BODY', 'Request body must be a JSON object.');
    }
    return body as JsonBody;
  }

  async function respond(req: IncomingMessage, res: ServerResponse, url: URL) {
    const { pathname } = url;
    if (pathname !== '/api/tasks' && !pathname.startsWith('/api/tasks/')) return false;

    if (!allowsScopedOrigin(req, loopbackOrigin(req))) {
      sendJson(res, 403, { error: 'Tasks API requires a local loopback origin.', code: 'FORBIDDEN_ORIGIN' });
      return true;
    }

    try {
      if (pathname === '/api/tasks') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const body = await readWriteBody(req);
        const result = taskService.createTask(stripTransportKeys(body), extractOpts(url, body));
        sendJson(res, result.applied ? 201 : 200, result);
        return true;
      }

      if (pathname === '/api/tasks/readiness') {
        if (req.method !== 'GET') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const opts = extractOpts(url);
        const taskId = url.searchParams.get('taskId') || undefined;
        const rawAll = url.searchParams.get('all');
        const all = rawAll === 'true' || rawAll === '1';
        sendJson(res, 200, taskService.checkReadiness({ taskId, all }, opts));
        return true;
      }

      if (pathname === '/api/tasks/stack-plan') {
        if (req.method !== 'GET') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const opts = extractOpts(url);
        const rawCeiling = url.searchParams.get('reviewSizeCeilingLines');
        if (rawCeiling !== null && rawCeiling !== '') {
          const n = Number(rawCeiling);
          if (!Number.isInteger(n) || n <= 0) throw fail(400, 'INVALID_CEILING', 'reviewSizeCeilingLines must be a positive integer.');
          opts.reviewSizeCeilingLines = n;
        }
        const target = url.searchParams.get('target') || undefined;
        sendJson(res, 200, taskService.planStack(target, opts));
        return true;
      }

      if (pathname === '/api/tasks/relink') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const body = await readWriteBody(req);
        const changes = normalizeRelinkChanges(body.changes, undefined, body.expectedRevision);
        sendJson(res, 200, taskService.relinkDeps(changes, extractOpts(url, body)));
        return true;
      }

      if (pathname === '/api/tasks/split') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const body = await readWriteBody(req);
        const taskId = typeof body.taskId === 'string' ? body.taskId : '';
        sendJson(res, 200, taskService.splitTask(taskId, normalizeSplitSpec(body), extractOpts(url, body)));
        return true;
      }

      const segs = pathname.slice('/api/tasks/'.length).split('/');

      if (segs.length === 3 && segs[0] && segs[1] === 'ac' && segs[2]) {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const id = decodeSegment(segs[0]);
        const acId = decodeSegment(segs[2]);
        const body = await readWriteBody(req);
        if (typeof body.done !== 'boolean') {
          throw fail(400, 'INVALID_ARGUMENTS', 'done must be a boolean.');
        }
        const proof = (body.proof ?? null) as TaskEvidence | null;
        sendJson(res, 200, taskService.toggleAc(id, acId, body.done, proof, extractOpts(url, body)));
        return true;
      }

      if (segs.length === 2 && segs[0] && segs[1] === 'ac') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const id = decodeSegment(segs[0]);
        const body = await readWriteBody(req);
        const hasChecks = body.checks !== undefined;
        const hasSingle = body.acId !== undefined || body.done !== undefined || body.proof !== undefined;
        if (hasChecks && hasSingle) throw fail(400, 'INVALID_ARGUMENTS', 'Pass either checks or acId/done, not both.');
        if (hasChecks) {
          sendJson(res, 200, taskService.toggleAcs(id, body.checks as Parameters<TaskService['toggleAcs']>[1], extractOpts(url, body)));
          return true;
        }
        if (typeof body.acId !== 'string' || !body.acId.trim() || typeof body.done !== 'boolean') {
          throw fail(400, 'INVALID_ARGUMENTS', 'Pass checks (non-empty array) or both acId (string) and done (boolean).');
        }
        sendJson(res, 200, taskService.toggleAc(id, body.acId, body.done, (body.proof ?? null) as TaskEvidence | null, extractOpts(url, body)));
        return true;
      }

      if (segs.length === 2 && segs[0] && segs[1] === 'relink') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const id = decodeSegment(segs[0]);
        const body = await readWriteBody(req);
        const rawChanges = body.changes !== undefined ? body.changes : [{ ...body, taskId: id }];
        const changes = normalizeRelinkChanges(rawChanges, id, body.expectedRevision);
        sendJson(res, 200, taskService.relinkDeps(changes, extractOpts(url, body)));
        return true;
      }

      if (segs.length === 2 && segs[0] && segs[1] === 'split') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const id = decodeSegment(segs[0]);
        const body = await readWriteBody(req);
        sendJson(res, 200, taskService.splitTask(id, normalizeSplitSpec(body), extractOpts(url, body)));
        return true;
      }

      if (segs.length === 1 && segs[0]) {
        const id = decodeSegment(segs[0]);
        if (req.method === 'GET') {
          sendJson(res, 200, taskService.getTask(id, extractOpts(url)));
          return true;
        }
        if (req.method === 'PATCH') {
          const body = await readWriteBody(req);
          if (body.patch !== undefined && (!body.patch || typeof body.patch !== 'object' || Array.isArray(body.patch))) {
            throw fail(400, 'INVALID_PATCH', 'patch must be a JSON object.');
          }
          const patch = (body.patch ? body.patch : stripTransportKeys(body)) as TaskPatch;
          sendJson(res, 200, taskService.updateTask(id, patch, extractOpts(url, body)));
          return true;
        }
        throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
      }

      throw fail(404, 'NOT_FOUND', 'Task route not found.');
    } catch (err) {
      if (!res.destroyed) sendError(res, err);
      return true;
    }
  }

  return { respond };
}
