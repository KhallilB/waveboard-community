import path from 'node:path';

export type DocsSourceRole = 'architecture' | 'product' | 'reference';

export interface DocsSourceDecl {
  id: string;
  path?: string;
  role?: DocsSourceRole;
  required?: boolean;
}

export interface DocsSourceBinding {
  localPath?: string;
  remote?: string;
  ref?: string;
}

export interface ParsedDocAnchor {
  sourceId: string;
  relPath: string;
  heading?: string;
}

export const DEFAULT_DOCS_SOURCE_ID = 'repo';

const SOURCE_ID_RE = /^[a-z][a-z0-9-]*$/;
const ALLOWED_ROLES = new Set<DocsSourceRole>(['architecture', 'product', 'reference']);
const ALLOWED_DECL_KEYS = new Set(['id', 'path', 'role', 'required']);
const FORBIDDEN_DECL_KEYS = new Set(['remote', 'url', 'localPath', 'ref']);

const fail = (message: string, code: string) => Object.assign(new Error(message), { status: 400, code });

function assertRelativeDocPath(value: string, field: string): string {
  if (!value || value.includes('\0') || /[\x00-\x1f\x7f]/.test(value)) {
    throw fail(`${field} must be a non-empty relative path`, 'PATH_TRAVERSAL');
  }
  if (
    value.includes('://') ||
    path.posix.isAbsolute(value) ||
    /^[a-zA-Z]:|^\\\\|^\//.test(value) ||
    value.split(/[/\\]+/).includes('..')
  ) {
    throw fail(`${field} must stay inside its docs root`, 'PATH_TRAVERSAL');
  }
  const normalized = path.posix.normalize(value.replace(/\\/g, '/')).replace(/\/+$/, '');
  if (!normalized || normalized === '.' || !path.posix.resolve('/root', normalized).startsWith('/root/')) {
    throw fail(`${field} must stay inside its docs root`, 'PATH_TRAVERSAL');
  }
  return normalized;
}

/** Parses `product:path#heading`, `repo:path#heading`, or legacy `docs/path#heading` anchors. */
export function parseDocAnchor(raw: string): ParsedDocAnchor {
  if (typeof raw !== 'string' || !raw.trim() || raw.includes('\0') || /[\x00-\x1f\x7f]/.test(raw)) {
    throw fail('Doc anchor must be a non-empty relative path', 'PATH_TRAVERSAL');
  }
  const trimmed = raw.trim();
  const hashIdx = trimmed.indexOf('#');
  const pathPart = hashIdx < 0 ? trimmed : trimmed.slice(0, hashIdx);
  const heading = hashIdx < 0 ? '' : trimmed.slice(hashIdx + 1).trim();

  if (!pathPart || pathPart.includes('://') || /^[a-zA-Z]:[/\\]/.test(pathPart)) {
    throw fail(`Invalid doc anchor "${raw}"`, 'PATH_TRAVERSAL');
  }

  let sourceId = DEFAULT_DOCS_SOURCE_ID;
  let rawRel = pathPart;
  const colonIdx = pathPart.indexOf(':');
  if (colonIdx >= 0) {
    const prefix = pathPart.slice(0, colonIdx);
    const rest = pathPart.slice(colonIdx + 1);
    if (!SOURCE_ID_RE.test(prefix) || !rest) {
      throw fail(`Invalid docs source prefix in "${raw}"`, 'PATH_TRAVERSAL');
    }
    sourceId = prefix;
    rawRel = rest;
  }

  const relPath = assertRelativeDocPath(rawRel, `Doc anchor "${raw}"`);
  return heading ? { sourceId, relPath, heading } : { sourceId, relPath };
}

/** Validates logical `docsSources` entries in committed waveboard.json (never allows remotes or escaping paths). */
export function validateDocsSourceDecls(raw: unknown): DocsSourceDecl[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw fail('docsSources must be an array', 'INVALID_MANIFEST');
  const seen = new Set<string>();
  return raw.map((entry, i) => {
    const field = `docsSources[${i}]`;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw fail(`${field} must be an object`, 'INVALID_MANIFEST');
    }
    const obj = entry as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      if (FORBIDDEN_DECL_KEYS.has(key)) {
        throw fail(`${field}.${key} is not allowed in committed waveboard.json; bind it in local config`, 'INVALID_MANIFEST');
      }
      if (!ALLOWED_DECL_KEYS.has(key)) {
        throw fail(`Unknown manifest field "${field}.${key}"`, 'INVALID_MANIFEST');
      }
    }
    if (typeof obj.id !== 'string' || !SOURCE_ID_RE.test(obj.id)) {
      throw fail(`${field}.id must be a lowercase slug`, 'INVALID_MANIFEST');
    }
    if (seen.has(obj.id)) throw fail(`${field}.id "${obj.id}" is declared twice`, 'INVALID_MANIFEST');
    seen.add(obj.id);

    const decl: DocsSourceDecl = { id: obj.id };
    if (obj.path !== undefined) {
      if (typeof obj.path !== 'string') throw fail(`${field}.path must be a relative path string`, 'PATH_TRAVERSAL');
      decl.path = assertRelativeDocPath(obj.path.trim(), `${field}.path`);
    }
    if (obj.role !== undefined) {
      if (typeof obj.role !== 'string' || !ALLOWED_ROLES.has(obj.role as DocsSourceRole)) {
        throw fail(`${field}.role must be "architecture", "product", or "reference"`, 'INVALID_MANIFEST');
      }
      decl.role = obj.role as DocsSourceRole;
    }
    if (obj.required !== undefined) {
      if (typeof obj.required !== 'boolean') throw fail(`${field}.required must be a boolean`, 'INVALID_MANIFEST');
      decl.required = obj.required;
    }
    return decl;
  });
}
