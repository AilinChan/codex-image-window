import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { connect, createServer as createTcpServer } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const projectRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const maximumResponseBytes = 4 * 1024 * 1024;
const wait = (milliseconds) => new Promise((resolveWait) => setTimeout(resolveWait, milliseconds));

function argumentsFor(argv) {
  const codexHome = process.env.CODEX_HOME ?? join(homedir(), ".codex");
  const options = {
    live: false,
    port: 17894,
    routes: join(codexHome, "image-window", "routes.json"),
    config: join(codexHome, "config.toml"),
    timeout: 5000,
  };
  let mode = null;
  for (let index = 0; index < argv.length; index++) {
    const argument = argv[index];
    if (argument === "--help" || argument === "-h") return { help: true };
    if (argument === "--live" || argument === "--routing-only") {
      if (mode && mode !== argument) throw new Error("Choose --live or --routing-only");
      mode = argument;
      options.live = argument === "--live";
    } else if (["--port", "--routes", "--config", "--timeout"].includes(argument)) {
      const value = argv[++index];
      if (!value || value.startsWith("--")) throw new Error(`Missing value for ${argument}`);
      const name = argument.slice(2);
      options[name] = name === "port" || name === "timeout" ? Number(value) : resolve(value);
    } else {
      throw new Error("Unknown command-line option; use --help");
    }
  }
  if (!Number.isSafeInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new Error("Proxy port must be between 1 and 65535");
  }
  if (!Number.isSafeInteger(options.timeout) || options.timeout < 100 || options.timeout > 5000) {
    throw new Error("Request timeout must be between 100 and 5000 milliseconds");
  }
  return options;
}

function report(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

function httpUrl(value) {
  const url = new URL(value);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("An endpoint is not a credential-free HTTP(S) base URL");
  }
  return url;
}

function modelsUrl(base, probe) {
  const url = httpUrl(base);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/models`;
  url.searchParams.set("iwu_probe", probe);
  return url;
}

function getSummary(url, timeout) {
  return new Promise((resolveResponse, reject) => {
    const request = (url.protocol === "https:" ? httpsRequest : httpRequest)(url, {
      method: "GET",
      agent: false,
      headers: { accept: "application/json", "accept-encoding": "identity" },
    }, (response) => {
      const hash = createHash("sha256");
      let bytes = 0;
      response.on("data", (chunk) => {
        bytes += chunk.length;
        if (bytes > maximumResponseBytes) {
          request.destroy(Object.assign(new Error("Response exceeded the probe size limit"), { code: "RESPONSE_TOO_LARGE" }));
          return;
        }
        hash.update(chunk);
      });
      response.once("error", reject);
      response.once("end", () => resolveResponse({ status: response.statusCode, bytes, sha256: hash.digest("hex") }));
    });
    const timer = setTimeout(() => request.destroy(Object.assign(new Error("Probe request timed out"), { code: "PROBE_TIMEOUT" })), timeout);
    request.once("close", () => clearTimeout(timer));
    request.once("error", reject);
    request.end();
  });
}

function safeFailure(error) {
  return typeof error?.code === "string" && /^[A-Z_0-9-]{1,64}$/.test(error.code) ? error.code : "PROBE_FAILED";
}

function publicConfigEntries(text) {
  // This diagnostic deliberately reads only quoted endpoint assignments. It
  // never enumerates or prints credentials, headers, or other TOML values.
  const entries = [];
  let section = "<root>";
  for (const line of text.split(/\r?\n/)) {
    const table = /^\s*\[([^\[\]]+)\]\s*(?:#.*)?$/.exec(line);
    if (table) { section = table[1]; continue; }
    const assignment = /^\s*(openai_base_url|base_url)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/.exec(line);
    if (!assignment || (section !== "<root>" && !/^model_providers\./.test(section))) continue;
    try {
      const value = assignment[2].startsWith('"') ? JSON.parse(assignment[2]) : assignment[2].slice(1, -1);
      const endpoint = httpUrl(value);
      entries.push({ section, field: assignment[1], endpoint: `${endpoint.origin}${endpoint.pathname}` });
    } catch {
      entries.push({ section, field: assignment[1], endpoint: "[invalid or private URL omitted]" });
    }
  }
  return entries;
}

async function liveProbe(options) {
  const configuration = JSON.parse(await readFile(options.routes, "utf8"));
  assert.equal(configuration.version, 1, "Routes must use version 1");
  assert.ok(Array.isArray(configuration.routes) && configuration.routes.length > 0, "At least one route is required");
  assert.ok(configuration.routes.length <= 64, "Too many routes for a smoke probe");
  const publicConfig = publicConfigEntries(await readFile(options.config, "utf8"));
  report({ check: "live-configuration", proxy: `http://127.0.0.1:${options.port}`, config: options.config, routes: options.routes, endpoints: publicConfig });
  const totals = { routes: 0, statusMatches: 0, bodyHashMatches: 0, failures: 0 };
  for (const route of configuration.routes) {
    assert.ok(typeof route.id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(route.id), "Invalid route id");
    assert.ok(typeof route.localBasePath === "string" && /^\/(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+$/.test(route.localBasePath), "Invalid local route path");
    const upstream = httpUrl(route.upstreamBaseUrl);
    const probe = randomUUID();
    const proxyUrl = modelsUrl(`http://127.0.0.1:${options.port}${route.localBasePath}`, probe);
    const upstreamUrl = modelsUrl(upstream.href, probe);
    const summaries = await Promise.allSettled([getSummary(proxyUrl, options.timeout), getSummary(upstreamUrl, options.timeout)]);
    totals.routes++;
    const result = {
      check: "live-route",
      route: route.id,
      proxyPath: proxyUrl.pathname,
      upstream: `${upstream.origin}${upstream.pathname}`,
    };
    if (summaries.some((summary) => summary.status === "rejected")) {
      totals.failures++;
      for (let index = 0; index < summaries.length; index++) {
        const name = index === 0 ? "proxy" : "direct";
        const summary = summaries[index];
        result[name] = summary.status === "fulfilled" ? summary.value : { error: safeFailure(summary.reason) };
      }
    } else {
      result.proxy = summaries[0].value;
      result.direct = summaries[1].value;
      result.statusMatches = result.proxy.status === result.direct.status;
      result.bodyHashMatches = result.proxy.sha256 === result.direct.sha256;
      if (result.statusMatches) totals.statusMatches++;
      if (result.bodyHashMatches) totals.bodyHashMatches++;
      if (!result.statusMatches || !result.bodyHashMatches) totals.failures++;
    }
    report(result);
  }
  report({ check: "live-summary", ...totals, passed: totals.failures === 0 });
  if (totals.failures) process.exitCode = 1;
}

function listen(server) {
  return new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolveListen(server.address().port));
  });
}

async function close(server) {
  if (!server?.listening) return;
  server.closeAllConnections?.();
  await new Promise((resolveClose) => server.close(resolveClose));
}

async function portIsListening(port) {
  return new Promise((resolveListening) => {
    const socket = connect({ host: "127.0.0.1", port });
    socket.setTimeout(150);
    const done = (listening) => { socket.destroy(); resolveListening(listening); };
    socket.once("connect", () => done(true));
    socket.once("error", () => done(false));
    socket.once("timeout", () => done(false));
  });
}

async function until(predicate, milliseconds, message) {
  const started = Date.now();
  while (Date.now() - started < milliseconds) {
    if (await predicate()) return Date.now() - started;
    await wait(40);
  }
  throw Object.assign(new Error(message), { code: "RUNTIME_FOLLOW_TIMEOUT" });
}

async function stop(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolveExit) => child.once("exit", resolveExit));
  child.kill("SIGTERM");
  await Promise.race([exited, wait(1000)]);
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGKILL");
    await exited;
  }
}

async function routingProbe() {
  const scratch = await mkdtemp(join(tmpdir(), "iwu-runtime-smoke-"));
  const hits = { A: 0, B: 0 };
  const paths = { A: [], B: [] };
  const servers = ["A", "B"].map((name) => createServer((request, response) => {
    hits[name]++;
    paths[name].push(request.url);
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ upstream: name, path: request.url }));
  }));
  let child;
  try {
    const [portA, portB] = await Promise.all(servers.map(listen));
    const reservation = createTcpServer();
    const proxyPort = await listen(reservation);
    await close(reservation);
    const configPath = join(scratch, "config.toml");
    const routesPath = join(scratch, "routes.json");
    const initialPath = "/__iwu/providers/smoke_initial";
    const initialBase = `http://127.0.0.1:${proxyPort}${initialPath}`;
    const upstreamA = `http://127.0.0.1:${portA}/v1`;
    const upstreamB = `http://127.0.0.1:${portB}/v1`;
    const sentinel = "# Unrelated setting must remain intact.\nmodel = \"smoke-model\"\n";
    await mkdir(join(scratch, "data"));
    await writeFile(configPath, `openai_base_url = ${JSON.stringify(initialBase)}\n${sentinel}`);
    await writeFile(routesPath, `${JSON.stringify({ version: 1, routes: [{ id: "smoke_initial", localBasePath: initialPath, upstreamBaseUrl: upstreamA }] }, null, 2)}\n`);
    const environment = { ...process.env };
    for (const name of Object.keys(environment)) if (name.startsWith("IWU_")) delete environment[name];
    Object.assign(environment, {
      IWU_FOLLOW_CONFIG: "1",
      IWU_CONFIG_FILE: configPath,
      IWU_ROUTES_FILE: routesPath,
      IWU_DATA_DIR: join(scratch, "data"),
      IWU_PROXY_PORT: String(proxyPort),
    });
    child = spawn(process.execPath, [join(projectRoot, "src", "proxy.mjs")], { cwd: projectRoot, env: environment, stdio: ["ignore", "pipe", "pipe"] });
    // Consume output without echoing it. Diagnostics never print response bodies
    // or child environment values, even when a probe fails.
    child.stdout.resume();
    child.stderr.resume();
    let startupError = null;
    child.once("error", (error) => { startupError = error; });
    await until(async () => {
      if (startupError || child.exitCode !== null || child.signalCode !== null) {
        throw Object.assign(new Error("Proxy runtime did not remain running"), { code: "RUNTIME_START_FAILED" });
      }
      return portIsListening(proxyPort);
    }, 3000, "Proxy runtime did not begin listening within three seconds");
    const first = await getSummary(modelsUrl(initialBase, "local-a"), 1000);
    assert.equal(first.status, 200);
    assert.deepEqual(hits, { A: 1, B: 0 }, "Initial request must reach only upstream A");
    assert.deepEqual(paths.A, ["/v1/models?iwu_probe=local-a"], "Initial forwarding must preserve the upstream API path and query");
    await writeFile(configPath, `openai_base_url = ${JSON.stringify(upstreamB)}\n${sentinel}`);
    let switchedBase;
    const switchMilliseconds = await until(async () => {
      let text;
      try { text = await readFile(configPath, "utf8"); } catch { return false; }
      const match = /^openai_base_url\s*=\s*("(?:[^"\\]|\\.)*")/m.exec(text);
      if (!match) return false;
      const value = JSON.parse(match[1]);
      if (!value.startsWith(`http://127.0.0.1:${proxyPort}/`) || value === initialBase) return false;
      assert.ok(text.includes(sentinel), "Provider following must preserve unrelated configuration");
      switchedBase = value;
      return true;
    }, 3000, "Runtime did not follow the provider edit within three seconds");
    const persistedRoutes = JSON.parse(await readFile(routesPath, "utf8"));
    const matched = persistedRoutes.routes.find((route) => route.localBasePath === new URL(switchedBase).pathname);
    assert.equal(matched?.upstreamBaseUrl, upstreamB, "Runtime must persist the replacement upstream");
    const second = await getSummary(modelsUrl(switchedBase, "local-b"), 1000);
    assert.equal(second.status, 200);
    assert.deepEqual(hits, { A: 1, B: 1 }, "After provider editing, the next request must reach only upstream B");
    assert.deepEqual(paths.B, ["/v1/models?iwu_probe=local-b"], "Provider switching must preserve the upstream API path and query");
    report({ check: "runtime-follow", passed: true, switchMilliseconds, requestsToA: hits.A, requestsToB: hits.B, unrelatedConfigPreserved: true });
  } finally {
    await stop(child);
    await Promise.all(servers.map(close));
    const actualScratch = await realpath(scratch);
    const actualTemporary = await realpath(tmpdir());
    const withinTemporary = relative(actualTemporary, actualScratch);
    assert.ok(withinTemporary && !isAbsolute(withinTemporary) && !withinTemporary.startsWith(`..${sep}`) && withinTemporary !== "..", "Refusing to remove a directory outside the temporary workspace");
    assert.ok(basename(actualScratch).startsWith("iwu-runtime-smoke-"), "Refusing to remove an unexpected temporary directory");
    await rm(actualScratch, { recursive: true, force: true });
  }
}

try {
  const options = argumentsFor(process.argv.slice(2));
  if (options.help) {
    process.stdout.write("Usage: node tests/live-smoke.mjs [--routing-only | --live] [--port 17894] [--routes PATH] [--config PATH] [--timeout 5000]\n\nDefault/--routing-only: start temporary local upstreams and the actual proxy runtime, then verify provider A -> B following within three seconds.\n--live: perform unauthenticated GET /models probes through every configured route and its direct upstream; print only status, response size, and SHA-256. No model generation requests or real credentials are used.\n");
  } else if (options.live) {
    await liveProbe(options);
  } else {
    await routingProbe();
  }
} catch (error) {
  report({ check: "smoke-failure", passed: false, error: safeFailure(error), detail: error instanceof assert.AssertionError ? error.message : "Probe failed; no private request or configuration data was printed" });
  process.exitCode = 1;
}
