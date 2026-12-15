import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function dashboardLocation({ env = process.env, home = homedir() } = {}) {
  const port = Number(env.IWU_PROXY_PORT ?? env.IWU_PORT ?? 17894);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error("IWU_PROXY_PORT 必须是 1 到 65535 之间的整数。");
  }
  const dataDir = resolve(env.IWU_DATA_DIR ?? join(env.CODEX_HOME ?? join(home, ".codex"), "image-window"));
  return {
    port, dataDir,
    tokenFile: join(dataDir, "dashboard-token"),
    baseUrl: "http://127.0.0.1:" + port + "/__iwu/dashboard",
  };
}

export function readDashboardToken(location) {
  let descriptor;
  try {
    const entry = lstatSync(location.tokenFile);
    if (!entry.isFile() || entry.isSymbolicLink() || entry.size > 128) throw new Error();
    descriptor = openSync(location.tokenFile, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > 128) throw new Error();
    const bytes = Buffer.alloc(129);
    const length = readSync(descriptor, bytes, 0, bytes.length, 0);
    if (length > 128) throw new Error();
    const token = bytes.subarray(0, length).toString("utf8").trim();
    if (!/^[a-f0-9]{64}$/.test(token)) throw new Error();
    return token;
  } catch {
    throw new Error("无法读取仪表盘访问密钥。请先在 Codex 中启动支持仪表盘的插件。");
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export async function readDashboardStatus(location) {
  const token = readDashboardToken(location);
  try {
    const response = await fetch(location.baseUrl + "/api", {
      headers: { "x-iwu-dashboard-token": token },
      signal: AbortSignal.timeout(2000), redirect: "error",
    });
    if (!response.ok || Number(response.headers.get("content-length")) > 262144) throw new Error();
    const chunks = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.length;
      if (length > 262144) throw new Error();
      chunks.push(chunk);
    }
    const snapshot = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    if (snapshot?.status?.application !== "codex-image-window" || !snapshot.settings || !snapshot.metrics
        || !Array.isArray(snapshot.errors)) throw new Error();
    return { snapshot };
  } catch {
    throw new Error("仪表盘尚未就绪。请检查插件是否已启动，以及端口与数据目录是否一致。");
  }
}

export async function dashboardCommand(action = "status", { env = process.env } = {}) {
  if (!["status", "url"].includes(action)) {
    throw new Error("用法：node src/dashboard-launcher.mjs status|url");
  }
  const location = dashboardLocation({ env });
  if (action === "url") return { url: location.baseUrl };
  const { snapshot } = await readDashboardStatus(location);
  return {
    application: snapshot.status.application,
    version: snapshot.status.version,
    enabled: snapshot.settings.enabled,
    keepLatest: snapshot.settings.keepLatest,
    inFlight: snapshot.metrics.inFlight,
    errorCount: snapshot.errors.length,
    needsAttention: Boolean(snapshot.lastError),
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  dashboardCommand(process.argv[2]).then((result) => {
    process.stdout.write((result.url ?? JSON.stringify(result, null, 2)) + "\n");
  }).catch((error) => {
    process.stderr.write(error.message + "\n");
    process.exitCode = 1;
  });
}
