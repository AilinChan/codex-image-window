import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
export const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const topFiles = ['package.json', 'package-lock.json', 'README.md', 'README.zh-CN.md', 'LICENSE', 'NOTICE.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', '.gitignore', '.gitattributes'];
const directories = ['bin', 'lib', 'bundle', 'scripts', 'tests', 'docs', '.github'];
export function releaseFiles(root = projectRoot) {
  const files = [];
  const visit = name => {
    const file = join(root, name);
    const stat = lstatSync(file);
    if (stat.isSymbolicLink()) throw new Error(`Release must not contain links: ${name}`);
    const rel = relative(realpathSync(root), realpathSync(file));
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new Error(`Release path escapes project: ${name}`);
    if (stat.isDirectory()) {
      for (const child of readdirSync(file).sort()) visit(`${name}/${child}`);
    } else if (stat.isFile()) {
      if (!/\.(?:md|mjs|ts|json|ya?ml)$/.test(name) && !topFiles.includes(name)) throw new Error(`Unexpected release file type: ${name}`);
      files.push(name.replaceAll('\\', '/'));
    } else throw new Error(`Unexpected release file: ${name}`);
  };
  for (const name of [...topFiles, ...directories]) visit(name);
  return files.sort();
}
export function inspectRelease(root = projectRoot) {
  const files = releaseFiles(root);
  const forbiddenNames = /(?:^|\/)(?:auth\.json|config\.toml|\.env(?:\..*)?|verification\.json|image-window-package\.json|image-window-patch-status\.json|codex-image-window-install\.json|state|sessions|archived_sessions|image-window-backups|installer-backups|node_modules|\.git)(?:\/|$)/i;
  const privatePath = /(?:[a-z]:[\\/]+Users[\\/]+(?!<|%|\$|USER\b|YOUR_USER\b)[a-z0-9_.-]+[\\/]|[a-z]:[\\/]+Program Files[\\/]+(?:Context Attachment Manager|Issue|XIN|Downloads)(?:[\\/]|\b))/i;
  const threadLink = /codex:\/\/threads\//;
  const literalUuid = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
  const credential = /(?:sk-(?:proj-)?[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/;
  let bytes = 0;
  for (const name of files) {
    if (forbiddenNames.test(name)) throw new Error(`Private runtime file in release: ${name}`);
    const buffer = readFileSync(join(root, name));
    const text = buffer.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(buffer)) throw new Error(`Non-UTF-8 text in release: ${name}`);
    const unexpectedUuid = [...text.matchAll(literalUuid)].some(match => !match[0].toLowerCase().startsWith('01a00000-'));
    if (privatePath.test(text) || threadLink.test(text) || unexpectedUuid || credential.test(text)) throw new Error(`Possible private data in release: ${name}`);
    bytes += buffer.length;
  }
  return { files, count: files.length, bytes };
}
