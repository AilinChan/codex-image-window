import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import test from 'node:test';
import { buildArchive } from '../scripts/package.mjs';
import { inspectRelease, projectRoot, releaseFiles } from '../scripts/release-files.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'iwu-release-'));
  t.after(() => {
    const rel = relative(tmpdir(), root);
    assert.ok(!isAbsolute(rel) && rel.startsWith('iwu-release-') && !rel.startsWith(`..${sep}`));
    rmSync(root, { recursive: true, force: true });
  });
  for (const name of releaseFiles()) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    copyFileSync(join(projectRoot, name), join(root, name));
  }
  return root;
}

test('release contains portable runtime and hidden plugin files, excluding developer and private files', t => {
  const root = fixture(t);
  for (const name of ['tests', 'tmp', '.git', 'scripts']) {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'private.txt'), 'excluded');
  }
  writeFileSync(join(root, 'auth.json'), 'excluded');
  const result = inspectRelease(root);
  assert.ok(result.files.includes('src/mcp-server.mjs'));
  assert.ok(result.files.includes('.agents/plugins/marketplace.json'));
  assert.ok(result.files.includes('.codex-plugin/plugin.json'));
  assert.ok(result.files.includes('.mcp.json'));
  assert.ok(!result.files.some(name => /^(tests|tmp|\.git|scripts)\//.test(name) || name === 'auth.json'));
});

test('release inspection rejects private data, invalid UTF-8, and unexpected runtime files', t => {
  const root = fixture(t);
  const file = join(root, 'README.md');
  const original = readFileSync(file);
  writeFileSync(file, 'sk-' + 'z'.repeat(40));
  assert.throws(() => inspectRelease(root), /Possible private data/);
  writeFileSync(file, Buffer.from([0xc3, 0x28]));
  assert.throws(() => inspectRelease(root), /Non-UTF-8/);
  writeFileSync(file, original);
  writeFileSync(join(root, 'src', 'config.toml'), 'private');
  assert.throws(() => inspectRelease(root), /only runtime/);
});

test('release inspection rejects mismatched plugin versions', t => {
  const root = fixture(t);
  const file = join(root, 'plugin.json');
  const manifest = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...manifest, version: '0.0.0' }));
  assert.throws(() => inspectRelease(root), /identity mismatch/);
});

test('runtime ZIP is reproducible across clean copies of the source', t => {
  const original = buildArchive();
  const copied = buildArchive(fixture(t));
  assert.deepEqual(copied.archive, original.archive);
  assert.equal(copied.sha256, original.sha256);
  assert.ok(original.archive.length < original.release.bytes);
});
