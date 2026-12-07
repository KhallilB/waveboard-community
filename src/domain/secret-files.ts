// Canonical secret-file denylist shared across context collectors and staging checks.

export const BLOCKED_SECRET_BASENAME_RE =
  /^(?:\.env.*|id_(?:rsa|ed25519|ecdsa|dsa).*|.*\.(?:pem|key|p12|pfx|jks)|credentials\.json|secrets?\..*)$/i;

export function isBlockedSecretPath(relPath: unknown): boolean {
  return String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .some((segment) => BLOCKED_SECRET_BASENAME_RE.test(segment));
}
