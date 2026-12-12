import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const topFiles = [
  '.agents/plugins/marketplace.json', '.codex-plugin/plugin.json', '.mcp.json',
  'LICENSE', 'README.md', 'README.zh-CN.md', 'mcp.json', 'package.json', 'plugin.json',
  'docs/images/how-it-works.en.svg', 'docs/images/how-it-works.zh-CN.svg',
];

/** Runtime-only allowlist: developer tools and local data never enter the ZIP. */
export function releaseFiles(root = projectRoot) {
  const modules = readdirSync(join(root, 'src'));
  if (!modules.length || modules.some(name => !/^[a-z][a-z0-9-]*\.mjs$/.test(name))) {
    throw new Error('src must contain only runtime .mjs modules');
  }
  const files = [...topFiles, ...modules.map(name => `src/${name}`)].sort();
  for (const name of files) {
    const file = join(root, name);
    const stat = lstatSync(file);
    const rel = relative(realpathSync(root), realpathSync(file));
    if (stat.isSymbolicLink() || !stat.isFile() || isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) {
      throw new Error(`Release must contain only local regular files: ${name}`);
    }
  }
  return files;
}

export function inspectRelease(root = projectRoot) {
  const files = releaseFiles(root);
  const privateData = /(?:[a-z]:[\\/]+Users[\\/]+(?!<|%|\$|USER\b|YOUR_USER\b)[a-z0-9_.-]+[\\/]|codex:\/\/threads\/|sk-(?:proj-)?[A-Za-z0-9_-]{32,}|gh[pousr]_[A-Za-z0-9]{30,}|-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----)/i;
  let bytes = 0;
  for (const name of files) {
    const data = readFileSync(join(root, name));
    const text = data.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(data)) throw new Error(`Non-UTF-8 release file: ${name}`);
    if (privateData.test(text)) throw new Error(`Possible private data in release: ${name}`);
    bytes += data.length;
  }
  const json = name => JSON.parse(readFileSync(join(root, name), 'utf8'));
  const pkg = json('package.json');
  if (!/^\d+\.\d+\.\d+$/.test(pkg.version)) throw new Error('Expected a stable package version');
  for (const name of ['plugin.json', '.codex-plugin/plugin.json']) {
    const manifest = json(name);
    if (manifest.name !== pkg.name || manifest.version !== pkg.version) throw new Error(`Plugin identity mismatch: ${name}`);
  }
  if (Object.keys(pkg.dependencies ?? {}).length) throw new Error('The runtime must have no npm dependencies');
  for (const name of ['mcp.json', '.mcp.json']) {
    const server = json(name).mcpServers?.['iwu-image-window'];
    if (server?.command !== 'node' || !server.args?.some(arg => arg.endsWith('/src/mcp-server.mjs'))) {
      throw new Error(`Missing portable MCP entrypoint: ${name}`);
    }
  }
  const entry = json('.agents/plugins/marketplace.json').plugins?.find(plugin => plugin.name === pkg.name);
  if (entry?.source?.source !== 'local' || entry.source.path !== './') throw new Error('Marketplace must install the extracted plugin root');
  return { version: pkg.version, files, count: files.length, bytes };
}
