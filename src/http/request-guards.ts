import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

export function isReadMethod(method: string | undefined) {
  return method === 'GET' || method === 'HEAD';
}

export function allowsMutationOrigin(headers: IncomingHttpHeaders, origin: string | null) {
  const site = headers['sec-fetch-site'];
  return origin !== null && headers.origin === origin && (site === undefined || site === 'same-origin');
}

export function allowsScopedOrigin(req: Pick<IncomingMessage, 'method' | 'headers'>, origin: string | null) {
  if (!isReadMethod(req.method)) return allowsMutationOrigin(req.headers, origin);
  const { origin: requestOrigin, 'sec-fetch-site': site } = req.headers;
  return (
    origin !== null &&
    (requestOrigin === undefined || requestOrigin === origin) &&
    (site === undefined || site === 'same-origin')
  );
}
