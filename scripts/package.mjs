// Reproducible runtime ZIP. Uses only Node built-ins and the reviewed allowlist.
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateRawSync } from 'node:zlib';
import { inspectRelease, projectRoot } from './release-files.mjs';

export function buildArchive(root = projectRoot) {
  const release = inspectRelease(root);
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const file of release.files) {
    const name = Buffer.from(`codex-image-window/${file}`, 'utf8');
    const bytes = readFileSync(join(root, file));
    const compressed = deflateRawSync(bytes, { level: 9 });
    const checksum = crc32(bytes);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(0x21, 12); // Fixed 1980-01-01 DOS timestamp.
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(bytes.length, 22);
    local.writeUInt16LE(name.length, 26);
    const header = Buffer.alloc(46);
    header.writeUInt32LE(0x02014b50, 0);
    header.writeUInt16LE(0x0314, 4);
    header.writeUInt16LE(20, 6);
    header.writeUInt16LE(0x800, 8);
    header.writeUInt16LE(8, 10);
    header.writeUInt16LE(0x21, 14);
    header.writeUInt32LE(checksum, 16);
    header.writeUInt32LE(compressed.length, 20);
    header.writeUInt32LE(bytes.length, 24);
    header.writeUInt16LE(name.length, 28);
    header.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    header.writeUInt32LE(offset, 42);
    chunks.push(local, name, compressed);
    central.push(header, name);
    offset += local.length + name.length + compressed.length;
  }
  const directory = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(release.count, 8);
  end.writeUInt16LE(release.count, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  const archive = Buffer.concat([...chunks, directory, end]);
  return { archive, release, sha256: createHash('sha256').update(archive).digest('hex') };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { archive, release, sha256 } = buildArchive();
  const dist = join(projectRoot, 'dist');
  mkdirSync(dist, { recursive: true });
  const name = `codex-image-window-${release.version}.zip`;
  writeFileSync(join(dist, name), archive);
  writeFileSync(join(dist, `${name}.sha256`), `${sha256}  ${name}\n`, 'utf8');
  console.log(JSON.stringify({ archive: join(dist, name), files: release.count, bytes: archive.length, sha256 }, null, 2));
}
