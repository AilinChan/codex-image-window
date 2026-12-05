import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import { inspectRelease, projectRoot, releaseFiles } from '../scripts/release-files.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'codex-image-window-release-'));
  t.after(() => {
    const rel = relative(tmpdir(), root);
    assert.ok(!isAbsolute(rel) && rel.startsWith('codex-image-window-release-') && !rel.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  for (const name of releaseFiles()) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    copyFileSync(join(projectRoot, name), join(root, name));
  }
  return root;
}

test('the public release includes source and CI but never local validation or Git internals', t => {
  const root = fixture(t);
  mkdirSync(join(root, '.local'));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.local', 'private.json'), 'private test data');
  writeFileSync(join(root, '.git', 'config'), 'test repository metadata');
  const result = inspectRelease(root);
  assert.ok(result.files.includes('bundle/image-window.ts'));
  assert.ok(result.files.includes('.github/workflows/ci.yml'));
  assert.ok(!result.files.some(name => name.startsWith('.local/') || name.startsWith('.git/')));
});

test('release inspection rejects accidentally included runtime configuration', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'bundle', 'image-window-package.json'), '{}');
  assert.throws(() => inspectRelease(root), /Private runtime file/);
});

test('release inspection rejects credentials and private chat links embedded in text', t => {
  const root = fixture(t);
  const file = join(root, 'README.md');
  const original = readFileSync(file, 'utf8');
  for (const secret of ['sk-' + 'z'.repeat(40), ['codex:', '', 'threads', 'private-id'].join('/')]) {
    writeFileSync(file, original + '\n' + secret);
    assert.throws(() => inspectRelease(root), /Possible private data/);
  }
});

test('release inspection rejects non-UTF-8 text', t => {
  const root = fixture(t);
  writeFileSync(join(root, 'docs', 'broken.md'), Buffer.from([0xc3, 0x28]));
  assert.throws(() => inspectRelease(root), /Non-UTF-8/);
});
