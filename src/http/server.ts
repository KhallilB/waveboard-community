import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createBoardService } from '../board/board.js';
import { configsDirectory } from '../board/projects.js';
import { allowsMutationOrigin, allowsScopedOrigin, isReadMethod } from './request-guards.js';
import { createWaveboardRoutes, JSON_CONTENT_TYPE, type JsonFields, type ServerConfig, type ServerOptions } from './routes.js';

type Observers = Parameters<typeof createBoardService>[1];
const CLOSE_TIMEOUT_MS = 1000;
const MAX_JSON_BODY_BYTES = 1024 * 1024;

function loopbackOrigin(req: IncomingMessage) {
  const port = req.socket.localPort;
  const host = req.headers.host;
  if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress || '')) return null;
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return null;
  return `http://${host}`;
}

function refuseUnsafeRequest(req: IncomingMessage, pathname: string) {
  const origin = loopbackOrigin(req);
  if (!origin) return { status: 403, code: 'FORBIDDEN_ORIGIN', error: 'Open Waveboard from its local address.' };
  if (isReadMethod(req.method)) {
    if (pathname.startsWith('/api/') && !allowsScopedOrigin(req, origin)) {
      return { status: 403, code: 'FORBIDDEN_ORIGIN', error: 'Open Waveboard from its local address.' };
    }
    return null;
  }
  if (!allowsMutationOrigin(req.headers, origin)) {
    return { status: 403, code: 'FORBIDDEN_ORIGIN', error: 'Send board changes from this board.' };
  }
  if (!JSON_CONTENT_TYPE.test(req.headers['content-type'] || '')) {
    return { status: 415, code: 'UNSUPPORTED_MEDIA_TYPE', error: 'Send a JSON request.' };
  }
  return null;
}

function readJsonBody(req: IncomingMessage): Promise<JsonFields> {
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
      if (bytes > MAX_JSON_BODY_BYTES) {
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

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(JSON.stringify(body));
}

export function createWaveboardServer(
  config: ServerConfig,
  observers?: Observers,
  { configsDir = configsDirectory, projectSlug, configPath, startedBy, uiHtml }: ServerOptions = {},
) {
  const service = createBoardService(config, observers);
  const { respond, stop: stopRoutes } = createWaveboardRoutes(service, {
    configsDir,
    projectSlug,
    configPath,
    startedBy,
    uiHtml,
    loopbackOrigin,
    readJsonBody,
    sendJson,
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const refusal = refuseUnsafeRequest(req, url.pathname);
    if (refusal) {
      req.resume();
      return sendJson(res, refusal.status, { error: refusal.error, code: refusal.code });
    }

    const expectedProject = url.searchParams.get('project');
    const expectedSlug = url.searchParams.getAll('projectSlug');
    const qualified = expectedSlug.length > 0;
    const clientSlug = req.headers['x-waveboard-project-slug'];
    const effectiveSlug = projectSlug ?? service.config.projectSlug;
    if (
      url.pathname.startsWith('/api/') &&
      ((qualified && (expectedSlug.length !== 1 || !effectiveSlug || expectedSlug[0] !== effectiveSlug)) ||
        (effectiveSlug && clientSlug !== undefined && clientSlug !== effectiveSlug))
    ) {
      return sendJson(res, 409, { error: 'Project mismatch.', code: 'PROJECT_MISMATCH' });
    }
    if (
      url.pathname.startsWith('/api/') &&
      expectedProject &&
      expectedProject.toLowerCase() !== String(service.config.project || '').toLowerCase()
    ) {
      return sendJson(res, 409, { ok: false, error: 'Project mismatch', code: 'PROJECT_MISMATCH', project: service.config.project || '' });
    }

    return respond(req, res, url);
  });

  service.startWatching();
  let closePromise: Promise<void> | null = null;

  return {
    service,
    listen(port = 4317) {
      // Always bind loopback 127.0.0.1 so local board state is never exposed to LAN.
      return new Promise<AddressInfo>((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address() as AddressInfo)));
    },
    address() {
      return server.address();
    },
    close() {
      if (closePromise) return closePromise;
      closePromise = new Promise<void>((resolve) => {
        let settled = false;
        let forceTimer: NodeJS.Timeout | undefined;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(forceTimer);
          resolve();
        };
        // Stop listening before ending SSE responses so keep-alive sockets do not linger.
        server.close(done);
        stopRoutes();
        service.stop();
        server.closeIdleConnections();
        if (!settled) {
          forceTimer = setTimeout(() => {
            server.closeAllConnections();
          }, CLOSE_TIMEOUT_MS);
          forceTimer.unref?.();
        }
      });
      return closePromise;
    },
  };
}
