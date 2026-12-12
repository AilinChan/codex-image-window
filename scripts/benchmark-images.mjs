// Local, reproducible payload measurements; never calls a model provider.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, request } from 'node:http';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { crc32, deflateSync, inflateSync } from 'node:zlib';
import { closeProxyServer, createProxyServer } from '../src/proxy.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const options = process.argv.slice(2);
assert.ok(!options.length || (options.length === 2 && options[0] === '--output'), 'Usage: node scripts/benchmark-images.mjs [--output FILE]');
const totalImages = 20;
const keepLatest = 5;
const completed = 'data: {"type":"response.completed","response":{"status":"completed"}}\n\n';
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const reduction = (before, after) => Number(((1 - after / before) * 100).toFixed(4));

function png(index) {
  const width = 128;
  const height = 128;
  const pixels = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = y * (1 + width * 4) + 1 + x * 4;
      pixels.set([(x * 7 + index * 11) & 255, (y * 5 + index * 17) & 255, (x + y + index * 23) & 255, 255], offset);
    }
  }
  const chunk = (type, bytes) => {
    const data = Buffer.concat([Buffer.from(type), bytes]);
    const header = Buffer.alloc(4);
    const checksum = Buffer.alloc(4);
    header.writeUInt32BE(bytes.length);
    checksum.writeUInt32BE(crc32(data));
    return Buffer.concat([header, data, checksum]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6; // RGBA; filter 0 on every row.
  const compressed = deflateSync(pixels, { level: 0 });
  assert.deepEqual(inflateSync(compressed), pixels);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', compressed), chunk('IEND', Buffer.alloc(0))]);
}

function listen(server) {
  return new Promise((resolvePort, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolvePort(server.address().port));
  });
}

function post(port, body) {
  return new Promise((done, reject) => {
    const outgoing = request({
      host: '127.0.0.1', port, path: '/v1/responses', method: 'POST', agent: false,
      headers: {
        'content-type': 'application/json', 'content-length': body.length,
        'x-codex-turn-metadata': JSON.stringify({ thread_id: 'benchmark-chat', turn_id: 'benchmark-turn' }),
        'x-iwu-proxy-token': 'local-benchmark-only-token',
      },
    }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.once('error', reject);
      response.once('end', () => {
        try {
          assert.equal(response.statusCode, 200);
          assert.equal(Buffer.concat(chunks).toString(), completed);
          done();
        } catch (error) { reject(error); }
      });
    });
    outgoing.setTimeout(30_000, () => outgoing.destroy(new Error('Local benchmark request timed out')));
    outgoing.once('error', reject);
    outgoing.end(body);
  });
}

const temporaryParent = realpathSync(tmpdir());
const temporary = mkdtempSync(join(temporaryParent, 'iwu-benchmark-'));
let received;
const upstream = createServer((incoming, response) => {
  const chunks = [];
  incoming.on('data', chunk => chunks.push(chunk));
  incoming.on('end', () => {
    received = Buffer.concat(chunks);
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.end(completed);
  });
});
let proxy;
let report;
try {
  const upstreamPort = await listen(upstream);
  proxy = createProxyServer({
    port: 0, keepLatest, dataDir: join(temporary, 'data'),
    upstreamBaseUrl: `http://127.0.0.1:${upstreamPort}/v1`,
    proxyToken: 'local-benchmark-only-token', upstreamTimeoutMs: 30_000,
  });
  const proxyPort = await listen(proxy);
  const images = Array.from({ length: totalImages }, (_, index) => png(index));
  assert.equal(new Set(images.map(sha256)).size, totalImages);
  const body = {
    model: 'local-synthetic-benchmark', stream: true,
    input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Inspect the synthetic images in this single turn.' }] }],
  };
  const rows = [];
  let finalOutputs;
  for (let index = 0; index < totalImages; index++) {
    const callId = `view-${String(index + 1).padStart(2, '0')}`;
    body.input.push(
      { type: 'function_call', name: 'view_image', call_id: callId, arguments: JSON.stringify({ path: `synthetic-${index + 1}.png` }) },
      { type: 'function_call_output', call_id: callId, output: [{ type: 'input_image', image_url: `data:image/png;base64,${images[index].toString('base64')}` }] },
    );
    const original = Buffer.from(JSON.stringify(body));
    await post(upstreamPort, original);
    assert.deepEqual(received, original);
    const baselineBytes = received.length;
    const baselineImages = JSON.parse(received).input.filter(item => item.type === 'function_call_output').length;
    await post(proxyPort, original);
    const rewritten = JSON.parse(received);
    finalOutputs = rewritten.input.filter(item => item.type === 'function_call_output');
    const retained = finalOutputs.filter(item => item.output[0].type === 'input_image');
    const omitted = finalOutputs.filter(item => item.output[0].type === 'input_text');
    assert.equal(retained.length, Math.min(index + 1, keepLatest));
    assert.equal(omitted.length, Math.max(0, index + 1 - keepLatest));
    assert.deepEqual(finalOutputs.at(-1), body.input.at(-1), 'Every new image must be sent in full');
    for (const output of retained) {
      assert.deepEqual(output, body.input.find(item => item.type === 'function_call_output' && item.call_id === output.call_id));
    }
    rows.push({ request: index + 1, baselineBytes, pluginBytes: received.length, baselineImages, pluginImages: retained.length, placeholders: omitted.length, newImagePreserved: true });
  }

  const omitted = finalOutputs.filter(item => item.output[0].type === 'input_text');
  const initialize = { jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-11-25', clientInfo: { name: 'benchmark', version: '1' }, capabilities: {} } };
  const calls = omitted.map((item, index) => ({
    jsonrpc: '2.0', id: index + 1, method: 'tools/call',
    params: { name: 'iwu_view_image', arguments: { id: item.output[0].text.match(/IWU-[a-f0-9]{64}/)[0] } },
  }));
  const environment = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('IWU_')));
  environment.CODEX_HOME = join(temporary, 'codex');
  environment.IWU_DATA_DIR = join(temporary, 'data');
  const mcp = spawnSync(process.execPath, [join(root, 'src/mcp-server.mjs')], {
    env: environment, encoding: 'utf8', timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
    input: [initialize, ...calls].map(item => JSON.stringify(item) + '\n').join(''),
  });
  assert.ifError(mcp.error);
  assert.equal(mcp.status, 0, mcp.stderr);
  const replies = mcp.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(replies.length, calls.length + 1);
  for (let index = 0; index < calls.length; index++) {
    const result = replies[index + 1].result;
    assert.equal(result.isError, false);
    const recovered = result.content.find(item => item.type === 'image');
    assert.equal(recovered.mimeType, 'image/png');
    assert.equal(sha256(Buffer.from(recovered.data, 'base64')), sha256(images[index]));
  }
  const sum = field => rows.reduce((total, row) => total + row[field], 0);
  const last = rows.at(-1);
  const source = readdirSync(join(root, 'src')).sort().map(name => Buffer.concat([Buffer.from(name + '\0'), readFileSync(join(root, 'src', name))]));
  report = {
    schemaVersion: 1, measuredAt: new Date().toISOString(),
    runtime: { version: JSON.parse(readFileSync(join(root, 'package.json'))).version, sourceSha256: sha256(Buffer.concat(source)), node: process.version, platform: process.platform, arch: process.arch },
    scenario: { requests: totalImages, images: totalImages, imagesAddedPerRequest: 1, explicitUserTurns: 1, keepLatest, imageFormat: 'PNG RGBA8 128x128; PNG deflate level 0', imageBytes: images[0].length, imageSetSha256: sha256(Buffer.concat(images)), completion: 'HTTP 200 + complete response.completed SSE consumed after every request' },
    cumulative: { baselineBytes: sum('baselineBytes'), pluginBytes: sum('pluginBytes'), bytesReductionPercent: reduction(sum('baselineBytes'), sum('pluginBytes')), baselineImageTransmissions: sum('baselineImages'), pluginImageTransmissions: sum('pluginImages'), imageTransmissionsReductionPercent: reduction(sum('baselineImages'), sum('pluginImages')), placeholders: sum('placeholders') },
    finalRequest: { baselineBytes: last.baselineBytes, pluginBytes: last.pluginBytes, bytesReductionPercent: reduction(last.baselineBytes, last.pluginBytes), baselineImages: last.baselineImages, pluginImages: last.pluginImages, placeholders: last.placeholders },
    verified: { newImagesSentInFull: totalImages, retainedImagesUnmodified: true, originalsRetrievedOverMcpStdio: calls.length, allRetrievedSha256Matched: true },
    scope: 'Synthetic local HTTP payload test of the actual proxy and MCP server. Counts JSON request-body bytes received by the mock upstream, excluding HTTP headers, response bytes, and the separate retrieval check. Measures neither provider token usage, prompt-cache hits, billing, model quality, nor latency. No external API or user configuration is used.',
    requests: rows,
  };
} finally {
  if (proxy) await closeProxyServer(proxy, { graceMs: 1000 });
  upstream.closeAllConnections();
  if (upstream.listening) await new Promise(done => upstream.close(done));
  const resolved = realpathSync(temporary);
  assert.equal(dirname(resolved), temporaryParent);
  assert.ok(basename(resolved).startsWith('iwu-benchmark-'));
  rmSync(resolved, { recursive: true, force: true });
}
const serialized = JSON.stringify(report, null, 2) + '\n';
if (options.length) {
  const output = resolve(options[1]);
  mkdirSync(dirname(output), { recursive: true });
  writeFileSync(output, serialized, 'utf8');
}
process.stdout.write(serialized);
