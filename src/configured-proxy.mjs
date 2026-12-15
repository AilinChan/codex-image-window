import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createProxyServer, closeProxyServer, loadProviderRoutes } from "./proxy.mjs";
import { createProviderConfigFollower } from "./provider-config.mjs";

export const RUNTIME_VERSION = "0.3.1";

export function configuredProxyIdentity({ dataDir } = {}) {
  const port = Number(process.env.IWU_PROXY_PORT ?? process.env.IWU_PORT ?? 17893);
  const root = dataDir ?? process.env.IWU_DATA_DIR
    ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "image-window");
  const routesPath = process.env.IWU_ROUTES_FILE ?? join(root, "routes.json");
  const configPath = process.env.IWU_CONFIG_FILE
    ?? join(process.env.CODEX_HOME ?? join(homedir(), ".codex"), "config.toml");
  const follow = process.env.IWU_FOLLOW_CONFIG === "1";
  const runtimeId = createHash("sha256").update(JSON.stringify([
    RUNTIME_VERSION, resolve(root), resolve(routesPath), resolve(configPath), follow,
    Number(process.env.IWU_KEEP_LATEST ?? 5), Number(process.env.IWU_UPSTREAM_TIMEOUT_MS ?? 300000),
    process.env.IWU_PROXY_TOKEN ?? null, follow ? null : process.env.IWU_UPSTREAM_BASE_URL ?? null,
  ])).digest("hex");
  return { port, root, routesPath, configPath, follow, runtimeId };
}

/** Start the shared local proxy before redirecting any Codex configuration. */
export async function startConfiguredProxy({ dataDir } = {}) {
  const { port, root, routesPath, configPath, follow, runtimeId } = configuredProxyIdentity({ dataDir });
  const routes = existsSync(routesPath) ? loadProviderRoutes(routesPath) : null;
  const server = createProxyServer({
    dataDir: root,
    dashboard: true,
    port,
    ...(routes?.length ? { routes } : follow
      // Nothing is redirected until the listener is ready and sync succeeds.
      ? { routes: [{ id: "starting", localBasePath: "/__iwu/starting", upstreamBaseUrl: "http://127.0.0.1:9" }] }
      : { upstreamBaseUrl: process.env.IWU_UPSTREAM_BASE_URL }),
    status: { application: "codex-image-window", version: RUNTIME_VERSION, runtimeId, followingConfig: follow },
  });
  try {
    await new Promise((resolveListen, reject) => {
      server.once("error", reject);
      server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolveListen(); });
    });
  } catch (error) {
    // A separate running instance can own the listener while each MCP client
    // keeps its own stdio image-retrieval connection.
    if (error?.code === "EADDRINUSE") {
      const headers = process.env.IWU_PROXY_TOKEN ? { "x-iwu-proxy-token": process.env.IWU_PROXY_TOKEN } : {};
      const response = await fetch(`http://127.0.0.1:${port}/__iwu/status`, {
        headers, signal: AbortSignal.timeout(2000),
      });
      const status = response.ok ? await response.json() : null;
      if (status?.application === "codex-image-window" && status.runtimeId === runtimeId) {
        return { server: null, reused: true, port, close: async () => {} };
      }
    }
    throw error;
  }
  let follower = null;
  const close = async () => {
    follower?.close();
    await closeProxyServer(server);
  };
  try {
    if (follow) {
      follower = createProviderConfigFollower({
        configPath,
        routesPath,
        port: server.address().port,
        onRoutes: (nextRoutes) => server.iwu.updateRoutes(nextRoutes),
        onError: () => {
          server.iwu.dashboard?.reportError("provider-sync-failed");
          process.stderr.write("IWU provider sync failed; existing routes are retained.\n");
        },
      });
      follower.sync();
      follower.start();
    }
  } catch (error) {
    await close();
    throw error;
  }
  return { server, reused: false, port: server.address().port, follower, close };
}
