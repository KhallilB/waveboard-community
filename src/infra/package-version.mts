import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DEFAULT_START_DIR = path.dirname(fileURLToPath(import.meta.url));
const BUILD_REVISION_RE = /^[0-9a-f]{7,40}$/i;
let cachedDefaultVersion: string | null = null;
let cachedDefaultRevision: string | null | undefined;

function findPackageDir(origin: string): string {
  for (let dir = origin; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
    if (path.dirname(dir) === dir) {
      throw new Error(`Cannot find package.json from ${origin}`);
    }
  }
}

// Resolves package.json from the owning source tree or built runtime generation.
export function readPackageVersion(startDir?: string): string {
  if (!startDir && cachedDefaultVersion) return cachedDefaultVersion;
  const origin = startDir ? path.resolve(startDir) : DEFAULT_START_DIR;
  const manifestPath = path.join(findPackageDir(origin), 'package.json');
  const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as { version?: unknown };
  if (typeof parsed.version !== 'string' || !parsed.version.trim()) {
    throw new Error(`Invalid package.json version at ${manifestPath}`);
  }
  const version = parsed.version.trim();
  if (!startDir) cachedDefaultVersion = version;
  return version;
}

// Reads build-info.json beside the owning package.json without crossing package boundaries.
export function readBuildRevision(startDir?: string): string | null {
  if (!startDir && cachedDefaultRevision !== undefined) return cachedDefaultRevision;
  let revision: string | null = null;
  try {
    const origin = startDir ? path.resolve(startDir) : DEFAULT_START_DIR;
    const infoPath = path.join(findPackageDir(origin), 'build-info.json');
    if (fs.existsSync(infoPath)) {
      const parsed = JSON.parse(fs.readFileSync(infoPath, 'utf8')) as { revision?: unknown };
      if (typeof parsed.revision === 'string' && BUILD_REVISION_RE.test(parsed.revision.trim())) {
        revision = parsed.revision.trim().toLowerCase();
      }
    }
  } catch {
    revision = null;
  }
  if (!startDir) cachedDefaultRevision = revision;
  return revision;
}
