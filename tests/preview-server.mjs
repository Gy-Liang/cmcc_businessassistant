// 仅用于界面/接口联调：使用 FakeDriver 和临时数据目录，不访问中国移动、不发送短信。
// 运行：node tests/preview-server.mjs   （默认 http://127.0.0.1:8790）
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebServer } from "../src/web-server.mjs";
import { createService, silentLogger } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PREVIEW_PORT || 8790);

const harness = await createService();
const server = createWebServer({
  service: harness.service,
  driver: harness.driver,
  publicDir: path.join(ROOT, "public"),
  logger: silentLogger,
});

await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(PORT, "127.0.0.1", resolve);
});
console.log(`界面联调服务（模拟登录，不访问真实网站）：http://127.0.0.1:${PORT}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  await harness.service.shutdown().catch(() => {});
  await fs.rm(harness.dataDir, { recursive: true, force: true });
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
