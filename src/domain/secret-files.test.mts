import assert from 'node:assert/strict';
import test from 'node:test';
import { isBlockedSecretPath } from './secret-files.js';

test('isBlockedSecretPath blocks env, keystore, SSH private keys, certs, and secret files', () => {
  const blocked = [
    '.env',
    '.env.local',
    '.env.production',
    '.envrc',
    'config/.envrc',
    'certs/app.p12',
    'certs/client.pfx',
    'certs/truststore.jks',
    'keys/id_rsa',
    'keys/id_ed25519',
    'keys/id_ecdsa',
    'keys/id_dsa',
    'tls/server.pem',
    'tls/private.key',
    'credentials.json',
    'nested/credentials.json',
    'secret.yaml',
    'secrets.json',
    'win\\path\\.envrc',
  ];
  for (const file of blocked) {
    assert.equal(isBlockedSecretPath(file), true, `expected blocked: ${file}`);
  }
});

test('isBlockedSecretPath allows normal repository source files', () => {
  for (const file of ['src/env.ts', 'src/key.ts', 'src/app.ts', 'docs/security.md', 'package.json']) {
    assert.equal(isBlockedSecretPath(file), false, `expected allowed: ${file}`);
  }
});
