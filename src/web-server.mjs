import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import crypto from "node:crypto";
import { isPublicError, PublicError } from "./errors.mjs";

const MAX_BODY_BYTES = 64 * 1024;

const STATIC_FILES = new Map([
  ["/", ["index.html", "text/html; charset=utf-8"]],
  ["/index.html", ["index.html", "text/html; charset=utf-8"]],
  ["/app.js", ["app.js", "text/javascript; charset=utf-8"]],
  ["/styles.css", ["styles.css", "text/css; charset=utf-8"]],
  ["/favicon.svg", ["favicon.svg", "image/svg+xml; charset=utf-8"]],
]);

const SECURITY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": body.length,
    "Cache-Control": "no-store",
  });
  res.end(body);
}

function sendError(res, error) {
  if (isPublicError(error)) {
    sendJson(res, error.status, { error: { code: error.code, message: error.message } });
    return;
  }
  sendJson(res, 500, {
    error: { code: "INTERNAL_ERROR", message: "后台处理失败，请稍后重试并查看程序日志。" },
  });
}

async function readJsonBody(req) {
  const contentType = String(req.headers["content-type"] || "");
  if (!/^application\/json(?:\s*;|$)/i.test(contentType)) {
    throw new PublicError("请求必须使用 JSON 格式。", {
      code: "UNSUPPORTED_MEDIA_TYPE",
      status: 415,
    });
  }
  const declared = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new PublicError("请求内容过大。", { code: "PAYLOAD_TOO_LARGE", status: 413 });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_BODY_BYTES) {
      throw new PublicError("请求内容过大。", { code: "PAYLOAD_TOO_LARGE", status: 413 });
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new PublicError("请求内容不是有效的 JSON。", {
      code: "INVALID_JSON",
      status: 400,
    });
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new PublicError("请求内容格式不正确。", { code: "INVALID_BODY", status: 400 });
  }
  return parsed;
}

function assertLocalRequest(req) {
  const host = String(req.headers.host || "").toLowerCase();
  const port = req.socket.localPort;
  const allowedHosts = new Set([
    `127.0.0.1:${port}`,
    `localhost:${port}`,
    `[::1]:${port}`,
  ]);
  if (!allowedHosts.has(host)) {
    throw new PublicError("该工作台仅允许从本机访问。", {
      code: "LOCAL_ACCESS_ONLY",
      status: 403,
    });
  }
  const fetchSite = String(req.headers["sec-fetch-site"] || "");
  if (fetchSite && !["same-origin", "none"].includes(fetchSite)) {
    throw new PublicError("已拒绝跨站请求。", { code: "CROSS_SITE_BLOCKED", status: 403 });
  }
  const origin = req.headers.origin;
  if (origin) {
    let originHost = "";
    try {
      originHost = new URL(origin).host.toLowerCase();
    } catch {
      // 无效 Origin 按跨站处理。
    }
    if (originHost !== host) {
      throw new PublicError("已拒绝跨站请求。", { code: "CROSS_SITE_BLOCKED", status: 403 });
    }
  }
}

function decodePathname(pathname) {
  try {
    return pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part));
  } catch {
    throw new PublicError("请求地址格式不正确。", { code: "INVALID_PATH", status: 400 });
  }
}

function methodNotAllowed() {
  return new PublicError("该地址不支持此请求方法。", {
    code: "METHOD_NOT_ALLOWED",
    status: 405,
  });
}

export function createWebServer({
  service,
  driver,
  publicDir,
  logger = console,
  controlToken = null,
  onShutdown = null,
}) {
  return http.createServer(async (req, res) => {
    try {
      assertLocalRequest(req);
      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;
      const method = req.method || "GET";

      if (pathname.startsWith("/api/")) {
        const segments = decodePathname(pathname);
        const parts = segments.slice(1);

        if (parts.length === 1 && parts[0] === "shutdown") {
          if (method !== "POST") throw methodNotAllowed();
          const provided = String(req.headers["x-tray-token"] || "");
          const expected = String(controlToken || "");
          const matches =
            expected.length > 0 &&
            provided.length === expected.length &&
            crypto.timingSafeEqual(Buffer.from(provided), Buffer.from(expected));
          if (!matches) {
            throw new PublicError("只有本机托盘程序可以关闭后台服务。", {
              code: "CONTROL_FORBIDDEN",
              status: 403,
            });
          }
          await readJsonBody(req);
          sendJson(res, 200, { ok: true, shuttingDown: true });
          if (onShutdown) setImmediate(() => onShutdown());
          return;
        }

        if (parts.length === 1 && parts[0] === "health") {
          if (method !== "GET") throw methodNotAllowed();
          sendJson(res, 200, {
            ok: true,
            service: "bj-mobile-package-query",
            version: "0.1.0",
            serverTime: new Date().toISOString(),
            browser: driver.describe(),
            accountCount: service.list().length,
          });
          return;
        }

        if (parts[0] !== "accounts") {
          throw new PublicError("接口不存在。", { code: "NOT_FOUND", status: 404 });
        }

        if (parts.length === 1) {
          if (method === "GET") {
            sendJson(res, 200, { accounts: service.list() });
            return;
          }
          if (method === "POST") {
            const body = await readJsonBody(req);
            const account = await service.createAccount(body.phone);
            sendJson(res, 201, { account });
            return;
          }
          throw methodNotAllowed();
        }

        const accountId = parts[1];
        const tail = parts.slice(2);

        if (tail.length === 0) {
          if (method === "DELETE") {
            await service.removeAccount(accountId);
            sendJson(res, 200, { ok: true });
            return;
          }
          throw methodNotAllowed();
        }

        if (tail.length === 1 && tail[0] === "logout") {
          if (method !== "POST") throw methodNotAllowed();
          await readJsonBody(req);
          const result = await service.logout(accountId);
          sendJson(res, 200, result);
          return;
        }

        if (tail.length === 1 && tail[0] === "refresh") {
          if (method !== "POST") throw methodNotAllowed();
          await readJsonBody(req);
          sendJson(
            res,
            200,
            await service.refreshSessionAndServices(accountId, { reason: "manual" }),
          );
          return;
        }

        if (tail.length === 1 && tail[0] === "ordered-services") {
          if (method !== "GET") throw methodNotAllowed();
          sendJson(res, 200, await service.getOrderedServices(accountId));
          return;
        }

        if (
          tail.length === 2 &&
          tail[0] === "ordered-services" &&
          tail[1] === "snapshot"
        ) {
          if (method !== "GET") throw methodNotAllowed();
          sendJson(res, 200, service.getOrderedServicesSnapshot(accountId));
          return;
        }

        if (
          tail.length === 2 &&
          tail[0] === "ordered-services" &&
          tail[1] === "unsubscribe"
        ) {
          if (method !== "POST") throw methodNotAllowed();
          const body = await readJsonBody(req);
          sendJson(res, 200, await service.unsubscribeOrderedService(accountId, body));
          return;
        }

        if (tail.length === 2 && tail[0] === "login" && tail[1] === "start") {
          if (method !== "POST") throw methodNotAllowed();
          await readJsonBody(req);
          const result = await service.startLogin(accountId);
          sendJson(res, 200, result);
          return;
        }

        if (tail.length === 2 && tail[0] === "login" && tail[1] === "captcha") {
          if (method === "GET") {
            sendJson(res, 200, service.getCaptchaImage(accountId));
            return;
          }
          if (method === "POST") {
            await readJsonBody(req);
            sendJson(res, 200, await service.refreshCaptcha(accountId));
            return;
          }
          throw methodNotAllowed();
        }

        if (tail.length === 2 && tail[0] === "login" && tail[1] === "send-sms") {
          if (method !== "POST") throw methodNotAllowed();
          const body = await readJsonBody(req);
          sendJson(
            res,
            200,
            await service.sendSms(accountId, { phone: body.phone, captcha: body.captcha }),
          );
          return;
        }

        if (tail.length === 2 && tail[0] === "login" && tail[1] === "verify") {
          if (method !== "POST") throw methodNotAllowed();
          const body = await readJsonBody(req);
          sendJson(res, 200, await service.verifyPassword(accountId, body.password));
          return;
        }

        throw new PublicError("接口不存在。", { code: "NOT_FOUND", status: 404 });
      }

      const staticEntry = STATIC_FILES.get(pathname);
      if (!staticEntry) {
        sendJson(res, 404, { error: { code: "NOT_FOUND", message: "页面不存在。" } });
        return;
      }
      if (!["GET", "HEAD"].includes(method)) throw methodNotAllowed();
      const [fileName, contentType] = staticEntry;
      const data = await fs.readFile(path.join(publicDir, fileName));
      res.writeHead(200, {
        ...SECURITY_HEADERS,
        "Content-Type": contentType,
        "Content-Length": data.length,
        "Cache-Control": "no-store",
      });
      res.end(method === "HEAD" ? undefined : data);
    } catch (error) {
      if (!isPublicError(error)) {
        logger.log("error", "未处理的服务端错误", {
          method: req.method,
          path: (req.url || "").split("?")[0],
          message: error.message,
        });
      }
      if (!res.headersSent) sendError(res, error);
      else res.end();
    }
  });
}
