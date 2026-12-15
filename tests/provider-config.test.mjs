import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createProviderConfigFollower } from "../src/provider-config.mjs";

function fixture(t, text, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "iwu-provider-config-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configPath = join(root, "config.toml");
  const routesPath = join(root, "routes.json");
  writeFileSync(configPath, text);
  const installed = [];
  const follower = createProviderConfigFollower({ configPath, routesPath, onRoutes: (routes) => installed.push(routes), ...options });
  t.after(() => follower.close());
  return { root, configPath, routesPath, installed, follower, text: () => readFileSync(configPath, "utf8") };
}

test("provider following retains credentials and formatting while routing each Responses API separately", (t) => {
  const credentials = 'experimental_bearer_token = "synthetic-$`{}\\\\token"\r\nhttp_headers = { "authorization" = "synthetic-value" }\r\n';
  const original = '\uFEFFopenai_base_url = \'http://127.0.0.1:3425/other-api\' # root\r\n'
    + '[model_providers."one.with.dot"]\r\nbase_url  =  "https://one.example/v1" # one\r\nwire_api = "responses"\r\n' + credentials
    + '[profiles.work.model_providers.two]\r\nwire_api = \'responses\'\r\nbase_url = \'https://two.example/api\'\r\n'
    + '[model_providers.chat]\r\nbase_url = "https://chat.example/v1"\r\nwire_api = "chat"\r\n';
  const f = fixture(t, original);
  const result = f.follower.sync();
  assert.equal(result.changed, 2);
  assert.equal(result.routes.length, 2);
  assert.deepEqual(result.routes.map((route) => route.upstreamBaseUrl), ["https://one.example/v1", "https://two.example/api"]);
  assert.equal(new Set(result.routes.map((route) => route.localBasePath)).size, 2);
  assert.equal(f.text().includes(credentials), true);
  assert.equal(f.text().includes("openai_base_url = 'http://127.0.0.1:3425/other-api' # root\r\n"), true);
  assert.equal(f.text().includes('base_url  =  "http://127.0.0.1:17893/__iwu/providers/'), true);
  assert.equal(f.text().includes('" # one\r\n'), true);
  assert.equal(f.text().includes('base_url = "https://chat.example/v1"'), true);
  assert.equal(readFileSync(result.backupPath, "utf8"), original);
  assert.equal(f.text().startsWith("\uFEFF"), true);
  assert.equal(readFileSync(f.routesPath, "utf8").includes("synthetic"), false);
  const after = f.text();
  const expected = original
    .replace('"https://one.example/v1"', JSON.stringify(`http://127.0.0.1:17893${result.routes[0].localBasePath}`))
    .replace("'https://two.example/api'", JSON.stringify(`http://127.0.0.1:17893${result.routes[1].localBasePath}`));
  assert.equal(after, expected);
  assert.equal(f.follower.sync().changed, 0);
  assert.equal(f.text(), after);
  assert.equal(f.installed.length, 1);
  assert.equal(readdirSync(f.root).filter((name) => name.includes(".iwu-backup-")).length, 1);
});

test("root loopback Codex gateways are routed once, including a restored legacy route on restart", (t) => {
  for (const host of ["127.0.0.1", "localhost", "[::1]"]) {
    const base = `http://${host}:3425/backend-api/codex`;
    const original = `openai_base_url = '${base}${host === 'localhost' ? '/' : ''}' # desktop\r\nmodel = 'unchanged'\r\n`;
    const f = fixture(t, original);
    const first = f.follower.sync();
    assert.equal(first.changed, 1);
    assert.equal(first.skipped, 0);
    assert.equal(first.routes.length, 1);
    assert.equal(first.routes[0].upstreamBaseUrl, base);
    const local = `http://127.0.0.1:17893${first.routes[0].localBasePath}`;
    const routed = `openai_base_url = "${local}" # desktop\r\nmodel = 'unchanged'\r\n`;
    assert.equal(f.text(), routed);
    assert.equal(readFileSync(first.backupPath, 'utf8'), original);
    assert.equal(f.follower.sync().changed, 0);
    writeFileSync(f.configPath, original);
    const next = createProviderConfigFollower({ configPath: f.configPath, routesPath: f.routesPath,
      onRoutes: routes => assert.deepEqual(routes, first.routes) });
    t.after(() => next.close());
    assert.equal(next.sync().changed, 1);
    assert.equal(next.sync().changed, 0);
    assert.equal(f.text(), routed);
  }
});

test("root openai_base_url skips unrelated or remote gateways and restores only its known owned local route", (t) => {
  for (const url of ['http://127.0.0.1:3425/backend-api/codex/other', 'https://example.com/backend-api/codex',
    'http://localhost.example:3425/backend-api/codex', 'http://127.0.0.1:3425/backend-api/codex?format=other']) {
    const original = `openai_base_url = "${url}"\n`;
    const f = fixture(t, original);
    assert.deepEqual(f.follower.sync().routes, []);
    assert.equal(f.text(), original);
  }
  const upstreamBaseUrl = "http://127.0.0.1:3425/other-api";

  const privateConfig = `openai_base_url = ${JSON.stringify(upstreamBaseUrl)}\n`;
  const privateFixture = fixture(t, privateConfig);
  const first = privateFixture.follower.sync();
  assert.equal(first.changed, 0);
  assert.equal(first.skipped, 1);
  assert.equal(privateFixture.text(), privateConfig);
  assert.deepEqual(first.routes, []);

  const routedFixture = fixture(t, "openai_base_url = \"placeholder\"\n");
  const routedId = createHash("sha256")
    .update(`${routedFixture.configPath}\0[]\0${upstreamBaseUrl}`).digest("hex").slice(0, 32);
  const routedPath = `/__iwu/providers/${routedId}`;
  writeFileSync(routedFixture.configPath, `openai_base_url = ${JSON.stringify(`http://127.0.0.1:17893${routedPath}`)}\n`);
  writeFileSync(routedFixture.routesPath, JSON.stringify({ version: 1, routes: [{ id: routedId, localBasePath: routedPath, upstreamBaseUrl }] }));
  const restored = routedFixture.follower.sync();
  assert.equal(restored.changed, 1);
  assert.equal(routedFixture.text(), `openai_base_url = ${JSON.stringify(upstreamBaseUrl)}\n`);
  assert.equal(restored.routes[0].upstreamBaseUrl, upstreamBaseUrl);
});

test("external provider switches and new profiles retain old upstream routes without crossing providers", (t) => {
  const f = fixture(t, '[model_providers.one]\nwire_api = "responses"\nbase_url = "https://first.example/v1"\n');
  const first = f.follower.sync();
  writeFileSync(f.configPath, '[model_providers.one]\nwire_api = "responses"\nbase_url = "https://changed.example/v1"\n'
    + '[model_providers.two]\nbase_url = "https://second.example/endpoint"\nwire_api = "responses"\n');
  const next = f.follower.sync();
  assert.equal(next.changed, 2);
  assert.equal(next.routes.length, 3);
  assert.equal(next.routes.find((route) => route.id === first.routes[0].id).upstreamBaseUrl, "https://first.example/v1");
  assert.equal(new Set(next.routes.map((route) => route.id)).size, 3);
  assert.equal(f.installed.length, 2);
  assert.equal(f.follower.sync().changed, 0);
});

test("unknown local proxy routes are preserved without inventing upstreams or self loops", (t) => {
  const original = 'openai_base_url = "http://localhost:17893/__iwu/providers/unknown"\n'
    + '[model_providers.local]\nbase_url = "http://[::1]:17893/v1"\nwire_api = "responses"\n';
  const f = fixture(t, original);
  const result = f.follower.sync();
  assert.equal(result.changed, 0);
  assert.equal(result.skipped, 2);
  assert.deepEqual(result.routes, []);
  assert.equal(f.text(), original);
  assert.equal(f.installed.length, 0);
});

test("configuration changes observed during route installation cannot be overwritten", (t) => {
  let f;
  const changed = 'openai_base_url = "https://external-change.example/v1"\n# preserve this edit\n';
  f = fixture(t, 'openai_base_url = "https://first.example/v1"\n', { onRoutes() { writeFileSync(f.configPath, changed); } });
  assert.throws(() => f.follower.sync(), /changed concurrently/);
  assert.equal(f.text(), changed);
  assert.equal(readdirSync(f.root).some((name) => name.includes(".iwu-backup-")), false);
});

test("routes must install successfully before any provider configuration is redirected", (t) => {
  const original = 'openai_base_url = "https://one.example/v1"\n';
  const f = fixture(t, original, { onRoutes() { throw new Error("synthetic install failure"); } });
  assert.throws(() => f.follower.sync(), /synthetic install failure/);
  assert.equal(f.text(), original);
});

test("multiline strings and nested TOML data cannot masquerade as provider settings", (t) => {
  const original = 'notes = """\nopenai_base_url = "https://fake.example/v1"\n[model_providers.fake]\nbase_url = "https://fake.example/v1"\n"""\n'
    + '[model_providers.real]\nwire_api = "responses"\nheaders = {\nbase_url = "https://fake.example/v1"\n}\nbase_url = "https://real.example/v1"\n';
  const f = fixture(t, original);
  const result = f.follower.sync();
  assert.equal(result.changed, 1);
  assert.equal(result.routes[0].upstreamBaseUrl, "https://real.example/v1");
  assert.equal(f.text().includes('openai_base_url = "https://fake.example/v1"'), true);
  assert.equal(f.text().includes('base_url = "https://fake.example/v1"'), true);
});

test("invalid URL credentials and query strings do not get stored or redirected", (t) => {
  const original = 'openai_base_url = "https://user:synthetic@one.example/v1"\n'
    + '[model_providers.query]\nbase_url = "https://one.example/v1?key=synthetic"\nwire_api = "responses"\n';
  const f = fixture(t, original);
  const result = f.follower.sync();
  assert.equal(result.changed, 0);
  assert.equal(result.skipped, 2);
  assert.equal(f.text(), original);
  assert.deepEqual(result.routes, []);
});

test("route limit rejects an update without redirecting the provider", (t) => {
  const original = 'openai_base_url = "https://new.example/v1"\n';
  const f = fixture(t, original);
  const routes = Array.from({ length: 64 }, (_, index) => ({ id: `prior${index}`, localBasePath: `/prior/${index}`, upstreamBaseUrl: `https://prior${index}.example/v1` }));
  writeFileSync(f.routesPath, JSON.stringify({ version: 1, routes }));
  assert.throws(() => f.follower.sync(), /route limit/);
  assert.equal(f.text(), original);
});

test("polling follows an external edit and close stops the timer", async (t) => {
  const f = fixture(t, 'openai_base_url = "https://initial.example/v1"\n', { intervalMs: 10 });
  f.follower.sync();
  f.follower.start();
  writeFileSync(f.configPath, 'openai_base_url = "https://new.example/v1"\n');
  await new Promise((resolve) => setTimeout(resolve, 45));
  assert.equal(f.text().startsWith('openai_base_url = "http://127.0.0.1:17893/__iwu/providers/'), true);
  assert.equal(f.installed.at(-1).at(-1).upstreamBaseUrl, "https://new.example/v1");
  f.follower.close();
  const stopped = 'openai_base_url = "https://stopped.example/v1"\n';
  writeFileSync(f.configPath, stopped);
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(f.text(), stopped);
});
