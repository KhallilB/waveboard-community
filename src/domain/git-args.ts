// Pure validators rejecting option-injection and control characters in git arguments.

const CONTROL_OR_SPACE_RE = /[\u0000-\u001f\u007f\s]/;
const UNSAFE_BRANCH_CHARS_RE = /[~^:?*[\]\\]/;

function safeToken(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('-') || CONTROL_OR_SPACE_RE.test(trimmed)) return null;
  return trimmed;
}

export function isSafeGitRemote(value: unknown): value is string {
  return safeToken(value) !== null;
}

export function isSafeGitRef(value: unknown): value is string {
  const token = safeToken(value);
  return token !== null && !token.includes('..') && !token.includes('@{');
}

export function isSafeGitBranch(value: unknown): value is string {
  if (!isSafeGitRef(value)) return false;
  const token = value.trim();
  return (
    !UNSAFE_BRANCH_CHARS_RE.test(token) &&
    !token.startsWith('/') &&
    !token.endsWith('/') &&
    !token.endsWith('.') &&
    !token.endsWith('.lock') &&
    !token.includes('//')
  );
}
