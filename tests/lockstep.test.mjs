import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import { disagreeing, MANIFESTS, setVersion, versions } from '../scripts/lockstep.mjs';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

function copyOfManifests() {
  const base = mkdtempSync(join(tmpdir(), 'lockstep-'));
  for (const { path } of MANIFESTS) {
    mkdirSync(join(base, dirname(path)), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), join(base, path));
  }
  return base;
}

test('every manifest in the repo carries one version', () => {
  const { want, wrong } = disagreeing(REPO_ROOT);
  assert.deepEqual(wrong, [], `expected every manifest at ${want}`);
});

test('set writes one version everywhere, is idempotent, and a dry run writes nothing', () => {
  const base = copyOfManifests();
  try {
    const before = readFileSync(join(base, 'package.json'), 'utf8');
    assert.equal(setVersion('9.8.7-alpha3', { base, dryRun: true }).length, MANIFESTS.length);
    assert.equal(readFileSync(join(base, 'package.json'), 'utf8'), before);

    assert.equal(setVersion('9.8.7-alpha3', { base }).length, MANIFESTS.length);
    assert.ok(versions(base).every((entry) => entry.version === '9.8.7-alpha3'));
    assert.deepEqual(setVersion('9.8.7-alpha3', { base }), []);
    assert.deepEqual(disagreeing(base, '9.8.7-alpha3').wrong, []);
    assert.equal(disagreeing(base, '9.8.7').wrong.length, MANIFESTS.length);
    assert.throws(() => setVersion('9.8.7.alpha3', { base }), /not a version/);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
