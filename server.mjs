import path from "node:path";
import { fileURLToPath } from "node:url";
import { AccountService } from "./src/account-service.mjs";
import { BrowserDriver } from "./src/browser-driver.mjs";
import { AccountStore, SecretBox } from "./src/store.mjs";
import { createWebServer } from "./src/web-server.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8788);
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, "data");
const PUBLIC_DIR = path.join(ROOT, "public");
const HEADLESS = String(process.env.BROWSER_HEADLESS || "true").toLowerCase() !== "false";

if (!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.error("PORT 必须是 1 到 65535 之间的整数。");
  process.exit(1);
}

const logger = {
  log(level, message, meta = {}) {
    const suffix = Object.keys(meta).length ? ` ${JSON.stringify(meta)}` : "";
    const line = `${new Date().toISOString()} [${level}] ${message}${suffix}`;
    if (level === "error") console.error(line);
    else console.log(line);
  },
};

async function main() {
  const box = await SecretBox.open(DATA_DIR);
  const store = new AccountStore({ dataDir: DATA_DIR, box });
  const driver = new BrowserDriver({ logger, headless: HEADLESS });
  const service = new AccountService({ driver, store, logger });
  await service.init();

  const server = createWebServer({ service, driver, publicDir: PUBLIC_DIR, logger });

  let shuttingDown = false;
  async function shutdown(signal) {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.log("info", "收到停止信号，正在关闭服务", { signal });
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeIdleConnections?.();
    await Promise.race([closed, new Promise((resolve) => setTimeout(resolve, 1500))]);
    await service.shutdown().catch((error) => {
      logger.log("error", "关闭后台浏览器时出错", { message: error.message });
    });
    process.exit(0);
  }

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  server.on("error", (error) => {
    if (error.code === "EADDRINUSE") {
      logger.log("error", `端口 ${PORT} 已被占用。请关闭占用该端口的程序，或设置 PORT 后重试。`);
    } else {
      logger.log("error", "HTTP 服务启动失败", { message: error.message });
    }
    process.exit(1);
  });

  server.listen(PORT, HOST, () => {
    logger.log("info", "已定业务查询台已启动", {
      url: `http://127.0.0.1:${PORT}`,
      dataDir: DATA_DIR,
      headless: HEADLESS,
    });
  });
}

main().catch((error) => {
  logger.log("error", "程序启动失败", { message: error.message });
  process.exit(1);
});
