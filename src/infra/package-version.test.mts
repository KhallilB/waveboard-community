import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { readBuildRevision, readPackageVersion } from './package-version.mjs';

const packageVersion = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;

test('readPackageVersion resolves package.json from nested directories and rejects invalid versions', (t) => {
  assert.equal(readPackageVersion(), packageVersion);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-pkg-ver-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const nested = path.join(dir, 'a', 'b');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '2.3.4' }));
  assert.equal(readPackageVersion(nested), '2.3.4');

  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '  ' }));
  assert.throws(() => readPackageVersion(nested), /Invalid package\.json version/);
});

test('readBuildRevision reads valid build-info.json beside owning package.json and stops at package boundary', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-build-rev-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const parentRev = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  fs.writeFileSync(path.join(dir, 'build-info.json'), JSON.stringify({ revision: parentRev }));

  const pkgDir = path.join(dir, 'pkg');
  const nested = path.join(pkgDir, 'src', 'cli');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ version: '1.0.0' }));

  // Must stop at pkgDir/package.json rather than leaking parentRev.
  assert.equal(readBuildRevision(nested), null);

  const sha = '61A20E47747BCF89BCC76152B78782602B7A42B8';
  fs.writeFileSync(path.join(pkgDir, 'build-info.json'), JSON.stringify({ revision: sha }));
  assert.equal(readBuildRevision(nested), sha.toLowerCase());

  fs.writeFileSync(path.join(pkgDir, 'build-info.json'), JSON.stringify({ revision: 'not-a-sha' }));
  assert.equal(readBuildRevision(nested), null);

  fs.writeFileSync(path.join(pkgDir, 'build-info.json'), '{broken json');
  assert.equal(readBuildRevision(nested), null);
});
