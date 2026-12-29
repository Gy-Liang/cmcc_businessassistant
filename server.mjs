import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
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

function startTrayIcon({ root, port, token }) {
  if (
    process.platform !== "win32" ||
    String(process.env.TRAY_ICON || "true").toLowerCase() === "false"
  ) {
    return null;
  }
  const trayScript = path.join(root, "scripts", "tray.ps1");
  if (!existsSync(trayScript)) {
    logger.log("warn", "未找到系统托盘脚本，已跳过托盘图标");
    return null;
  }
  const powershell = path.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe",
  );
  const executable = existsSync(powershell) ? powershell : "powershell.exe";
  try {
    const child = spawn(
      executable,
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-Sta",
        "-WindowStyle",
        "Hidden",
        "-File",
        trayScript,
        "-ServerPid",
        String(process.pid),
        "-Port",
        String(port),
        "-Token",
        token,
      ],
      {
        cwd: root,
        stdio: "ignore",
        windowsHide: true,
      },
    );
    child.on("error", (error) => {
      logger.log("warn", "系统托盘图标启动失败", { message: error.message });
    });
    child.unref();
    logger.log("info", "系统托盘图标已启动", { pid: child.pid });
    return child;
  } catch (error) {
    logger.log("warn", "系统托盘图标启动失败", { message: error.message });
    return null;
  }
}

async function main() {
  const box = await SecretBox.open(DATA_DIR);
  const store = new AccountStore({ dataDir: DATA_DIR, box });
  const driver = new BrowserDriver({ logger, headless: HEADLESS });
  const service = new AccountService({ driver, store, logger });
  await service.init();

  const controlToken = crypto.randomBytes(24).toString("hex");
  const server = createWebServer({
    service,
    driver,
    publicDir: PUBLIC_DIR,
    logger,
    controlToken,
    onShutdown: () => void shutdown("tray"),
  });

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
    startTrayIcon({ root: ROOT, port: PORT, token: controlToken });
  });
}

main().catch((error) => {
  logger.log("error", "程序启动失败", { message: error.message });
  process.exit(1);
});
