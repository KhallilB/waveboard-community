// Loopback-protected HTTP endpoints for docs check, scaffold, creation, and traceability sync.

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { createDocsService } from '../docs/service.js';
import { allowsScopedOrigin } from './request-guards.js';

type DocsService = ReturnType<typeof createDocsService>;
type DocsTarget =
  | DocsService
  | { getDocsService(presetId: unknown, opts?: { worktreePath?: unknown }): DocsService }
  | { docsService: DocsService }
  | ((presetId: unknown, opts?: { worktreePath?: unknown }) => DocsService);
type JsonBody = Record<string, unknown>;
type RequestError = { status?: number; message?: string; code?: string; details?: unknown };
type DocsHttpHandlers = {
  loopbackOrigin(req: IncomingMessage): string | null;
  readJsonBody(req: IncomingMessage): Promise<unknown>;
  sendJson(res: ServerResponse, status: number, body: unknown): void;
};

const JSON_CT_RE = /^application\/json(?:\s*;|$)/i;
const TRANSPORT_KEYS = new Set(['preset', 'presetId', 'worktreePath', 'apply', 'emitGraph']);

const fail = (status: number, code: string, message: string) => Object.assign(new Error(message), { status, code });

function stripTransportKeys(body: JsonBody) {
  const out: JsonBody = {};
  for (const [k, v] of Object.entries(body)) {
    if (!TRANSPORT_KEYS.has(k)) out[k] = v;
  }
  return out;
}

function assertOptionalBool(value: unknown, name: string, code: string) {
  if (value !== undefined && typeof value !== 'boolean') {
    throw fail(400, code, `${name} must be a boolean.`);
  }
}

export function createDocsHttp(docsTarget: DocsTarget, { loopbackOrigin, readJsonBody, sendJson }: DocsHttpHandlers) {
  function resolveService(presetId: unknown, worktreePath?: unknown): DocsService {
    const opts = worktreePath !== undefined ? { worktreePath } : undefined;
    if (typeof docsTarget === 'function') return docsTarget(presetId, opts);
    if ('getDocsService' in docsTarget && typeof docsTarget.getDocsService === 'function') {
      return docsTarget.getDocsService(presetId, opts);
    }
    if ('docsService' in docsTarget && docsTarget.docsService) return docsTarget.docsService;
    return docsTarget as DocsService;
  }

  function extractWorktreePath(url: URL, body: JsonBody | null = null): unknown {
    if (body && body.worktreePath !== undefined) return body.worktreePath;
    const param = url.searchParams.get('worktreePath');
    return param !== null ? param : undefined;
  }

  function sendError(res: ServerResponse, error: unknown) {
    const err = error as RequestError | null | undefined;
    const status =
      typeof err?.status === 'number' && Number.isInteger(err.status) && err.status >= 400 && err.status < 600
        ? err.status
        : 500;
    const payload: { error: string; code: string; details?: unknown } = {
      error: status < 500 ? (err?.message || 'Docs request failed.') : 'Docs operation failed.',
      code: status < 500 ? (err?.code || 'DOCS_ERROR') : 'INTERNAL_ERROR',
    };
    if (status < 500 && err?.details !== undefined) payload.details = err.details;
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
    if (pathname !== '/api/docs' && !pathname.startsWith('/api/docs/')) return false;

    if (!allowsScopedOrigin(req, loopbackOrigin(req))) {
      sendJson(res, 403, { error: 'Docs API requires a local loopback origin.', code: 'FORBIDDEN_ORIGIN' });
      return true;
    }

    try {
      if (pathname === '/api/docs/check' || pathname === '/api/docs/audit') {
        if (req.method !== 'GET') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const presetId = url.searchParams.get('preset') || undefined;
        sendJson(res, 200, resolveService(presetId, extractWorktreePath(url)).auditDocs());
        return true;
      }

      if (pathname === '/api/docs/scaffold') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const body = await readWriteBody(req);
        assertOptionalBool(body.apply, 'apply', 'INVALID_APPLY');
        assertOptionalBool(body.emitGraph, 'emitGraph', 'INVALID_EMIT_GRAPH');
        const presetId = body.preset || body.presetId || url.searchParams.get('preset') || undefined;
        const result = resolveService(presetId).scaffoldDocs(stripTransportKeys(body), {
          apply: body.apply === true,
          emitGraph: body.emitGraph === true,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (pathname === '/api/docs/create') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const body = await readWriteBody(req);
        assertOptionalBool(body.apply, 'apply', 'INVALID_APPLY');
        const presetId = body.preset || body.presetId || url.searchParams.get('preset') || undefined;
        const result = resolveService(presetId, extractWorktreePath(url, body)).createDoc(stripTransportKeys(body), {
          apply: body.apply !== false,
        });
        sendJson(res, result.applied ? 201 : 200, result);
        return true;
      }

      if (pathname === '/api/docs/sync') {
        if (req.method !== 'POST') throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.');
        const body = await readWriteBody(req);
        assertOptionalBool(body.apply, 'apply', 'INVALID_APPLY');
        assertOptionalBool(body.emitGraph, 'emitGraph', 'INVALID_EMIT_GRAPH');
        const presetId = body.preset || body.presetId || url.searchParams.get('preset') || undefined;
        const result = resolveService(presetId, extractWorktreePath(url, body)).syncTraceability({
          apply: body.apply === true,
          emitGraph: body.emitGraph !== false,
        });
        sendJson(res, 200, result);
        return true;
      }

      throw fail(404, 'NOT_FOUND', 'Docs route not found.');
    } catch (err) {
      sendError(res, err);
      return true;
    }
  }

  return { respond };
}
