import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SERVER_INFO } from "../src/mcp-server.mjs";
import { RUNTIME_VERSION } from "../src/configured-proxy.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const read = (relative) => JSON.parse(readFileSync(join(root, relative), "utf8"));

test("release manifests and runtime report the same package version", () => {
  const metadata = read("package.json");
  for (const relative of ["plugin.json", ".codex-plugin/plugin.json"]) {
    const manifest = read(relative);
    assert.equal(manifest.name, metadata.name);
    assert.equal(manifest.version, metadata.version);
  }
  assert.equal(SERVER_INFO.name, metadata.name);
  assert.equal(SERVER_INFO.version, metadata.version);
  assert.equal(RUNTIME_VERSION, metadata.version);
  assert.equal(Object.keys(metadata.dependencies ?? {}).length, 0);
});

test("both MCP layouts resolve the bundled entrypoint and the local marketplace installs the package root", () => {
  const serverName = "iwu-image-window";
  const portable = read("mcp.json").mcpServers[serverName];
  const codex = read(".mcp.json").mcpServers[serverName];
  assert.equal(portable.type, "stdio");
  assert.equal(portable.command, "node");
  assert.equal(codex.command, portable.command);
  assert.deepEqual(portable.env, codex.env);
  for (const entrypoint of [portable.args[0].replace("${PLUGIN_ROOT}/", ""), codex.args[0]]) {
    assert.equal(existsSync(join(root, entrypoint)), true);
  }
  assert.equal(codex.env_vars.includes("CODEX_HOME"), true);
  assert.equal(codex.env_vars.includes("IWU_DATA_DIR"), true);
  const marketplace = read(".agents/plugins/marketplace.json");
  assert.equal(marketplace.plugins.length, 1);
  assert.equal(marketplace.plugins[0].name, read("plugin.json").name);
  assert.deepEqual(marketplace.plugins[0].source, { source: "local", path: "./" });
  assert.equal(marketplace.plugins[0].policy.installation, "AVAILABLE");
});
