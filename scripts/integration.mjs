// Run against an immutable upstream export. Never patch the supplied checkout or a live installation.
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { applyImageWindowPatch } from '../bundle/image-window-patch.ts';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const UPSTREAM_COMMIT = 'de620b2f3a751ea0259aff064884e9305790ec94';
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== '--upstream') {
  console.error('Usage: npm run test:integration -- --upstream <Context-Attachment-Manager-git-checkout>');
  process.exit(1);
}
const upstream = realpathSync(resolve(args[1]));
execFileSync('git', ['-C', upstream, 'cat-file', '-e', `${UPSTREAM_COMMIT}^{commit}`], { stdio: 'pipe', windowsHide: true });
const scratch = mkdtempSync(join(tmpdir(), 'codex-image-window-integration-'));
let failed = true;
try {
  const archive = join(scratch, 'upstream.tar');
  const checkout = join(scratch, 'upstream');
  const bundle = join(scratch, 'bundle');
  mkdirSync(checkout);
  mkdirSync(bundle);
  execFileSync('git', ['-C', upstream, 'archive', '--format=tar', '--output', archive, UPSTREAM_COMMIT, 'plugin', 'spike', 'hooks', '.claude-plugin', 'LICENSE'], { stdio: 'pipe', windowsHide: true });
  execFileSync('tar', ['-xf', archive, '-C', checkout], { stdio: 'pipe', windowsHide: true });
  for (const name of readdirSync(join(root, 'bundle')).filter(name => name.endsWith('.ts'))) copyFileSync(join(root, 'bundle', name), join(bundle, name));
  applyImageWindowPatch(join(checkout, 'plugin'), bundle);
  mkdirSync(join(checkout, 'scripts'), { recursive: true });
  copyFileSync(join(bundle, 'image-window-patch.ts'), join(checkout, 'scripts', 'image-window-patch.ts'));
  for (const name of readdirSync(join(root, 'tests', 'integration')).filter(name => name.endsWith('.test.ts'))) {
    copyFileSync(join(root, 'tests', 'integration', name), join(checkout, 'spike', 'src', name));
  }
  const testData = join(scratch, 'data');
  const testCodex = join(scratch, 'codex');
  mkdirSync(testData);
  mkdirSync(testCodex);
  const result = spawnSync(process.execPath, ['--test'], {
    cwd: join(checkout, 'spike'), stdio: 'inherit', windowsHide: true,
    env: { ...process.env, CAM_DATA_DIR: testData, CODEX_HOME: testCodex, CAM_AUTO_UPDATE: '0' },
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
  failed = process.exitCode !== 0;
  if (!failed) console.log(`Integration passed against CAM 0.14.0 (${UPSTREAM_COMMIT}).`);
} finally {
  const rel = relative(realpathSync(tmpdir()), realpathSync(scratch));
  if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || !rel.startsWith('codex-image-window-integration-')) throw new Error('Unexpected temporary integration path; cleanup refused');
  rmSync(scratch, { recursive: true, force: true });
  if (failed) console.error('Integration failed; the input checkout and production configuration were not modified.');
}
