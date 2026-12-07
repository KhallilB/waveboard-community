import { randomBytes } from 'node:crypto';
import type { ServerResponse } from 'node:http';
import { embedBoardData } from './export.js';

const LOOPBACK_ORIGIN = /^http:\/\/(127\.0\.0\.1|localhost):\d+$/;

function frameAncestorsDirective(): string {
  const parent = process.env.WAVEBOARD_PREVIEW_PARENT?.trim();
  return parent && LOOPBACK_ORIGIN.test(parent) ? `frame-ancestors ${parent}` : "frame-ancestors 'none'";
}

export function sendLiveBoardDocument(res: ServerResponse, template: string, scripts?: Record<string, unknown>) {
  const nonce = randomBytes(16).toString('base64');
  const policy = [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    "worker-src 'self'",
    "connect-src 'self'",
    "img-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    frameAncestorsDirective(),
  ].join('; ');
  // Match the module and stylesheet emitted by the Vite inliner.
  const html = template
    .replace('<script type="module">', `<script type="module" nonce="${nonce}">`)
    .replace(/(<\/script>\s*<style)>/, `$1 nonce="${nonce}">`);
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Security-Policy': policy,
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(scripts ? embedBoardData(html, scripts, nonce) : html);
}
