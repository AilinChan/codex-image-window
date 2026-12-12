import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { configuredProxyIdentity } from "./configured-proxy.mjs";

const sleep = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

async function readStatus(port, token) {
  const headers = token ? { "x-iwu-proxy-token": token } : {};
  try {
    const response = await fetch(`http://127.0.0.1:${port}/__iwu/status`, {
      headers, signal: AbortSignal.timeout(1000),
    });
    if (!response.ok) return { reachable: true, status: null };
    return { reachable: true, status: await response.json() };
  } catch (error) {
    if (error?.cause?.code === "ECONNREFUSED" || error?.code === "ECONNREFUSED") return { reachable: false, status: null };
    throw error;
  }
}

/** Run the shared proxy separately so MCP client shutdown never owns its lifetime. */
export async function ensureProxyService({ dataDir, timeoutMs = 10_000 } = {}) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 60_000) {
    throw new TypeError("Proxy service startup timeout must be between 1000 and 60000 ms");
  }
  const { port, root, runtimeId } = configuredProxyIdentity({ dataDir });
  const token = process.env.IWU_PROXY_TOKEN;
  const isCompatible = (status) => status?.application === "codex-image-window" && status.runtimeId === runtimeId;
  const initial = await readStatus(port, token);
  if (isCompatible(initial.status)) return { server: null, reused: true, detached: true, port, close: async () => {} };
  if (initial.reachable) throw new Error("The configured proxy port is occupied by an incompatible service");

  const entry = fileURLToPath(new URL("./proxy.mjs", import.meta.url));
  const child = spawn(process.execPath, [entry], {
    cwd: fileURLToPath(new URL("../", import.meta.url)),
    env: { ...process.env, IWU_DATA_DIR: resolve(root) },
    detached: true,
    windowsHide: true,
    stdio: "ignore",
  });
  let childError = null;
  child.once("error", (error) => { childError = error; });
  child.unref();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (childError) throw childError;
    if (child.exitCode !== null || child.signalCode !== null) {
      const last = await readStatus(port, token);
      if (isCompatible(last.status)) return { server: null, reused: true, detached: true, port, close: async () => {} };
      throw new Error("The detached IWU proxy exited before it became ready");
    }
    const current = await readStatus(port, token);
    if (isCompatible(current.status)) return { server: null, reused: true, detached: true, port, close: async () => {} };
    if (current.reachable) {
      child.kill();
      throw new Error("The configured proxy port is occupied by an incompatible service");
    }
    await sleep(100);
  }
  child.kill();
  throw new Error("The detached IWU proxy did not become ready before the startup timeout");
}
