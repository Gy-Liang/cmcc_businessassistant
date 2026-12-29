import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createWebServer } from "../src/web-server.mjs";
import { cleanupHarness, createService, silentLogger } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_DIR = path.join(ROOT, "public");

async function createHttpHarness({ controlToken = null, onShutdown = null } = {}) {
  const harness = await createService();
  const server = createWebServer({
    service: harness.service,
    driver: harness.driver,
    publicDir: PUBLIC_DIR,
    logger: silentLogger,
    controlToken,
    onShutdown,
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;
  return {
    ...harness,
    server,
    port,
    base,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
      await cleanupHarness(harness);
    },
  };
}

async function jsonRequest(base, pathname, { method = "GET", body, headers = {} } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers["Content-Type"] ??= "application/json";
    init.body = typeof body === "string" ? body : JSON.stringify(body);
  }
  const response = await fetch(`${base}${pathname}`, init);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    // 保留 text 供断言。
  }
  return { response, text, json };
}

test("HTTP 登录闭环可用，响应从不泄露 token 或完整手机号", async () => {
  const app = await createHttpHarness();
  try {
    const health = await jsonRequest(app.base, "/api/health");
    assert.equal(health.response.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.browser.name, "Test Chrome");

    const home = await fetch(`${app.base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get("content-security-policy"), /script-src 'self'/);
    assert.match(await home.text(), /已定业务查询台/);

    const create = await jsonRequest(app.base, "/api/accounts", {
      method: "POST",
      body: { phone: "13800000001" },
    });
    assert.equal(create.response.status, 201);
    const id = create.json.account.id;
    assert.equal(create.json.account.label, "138****0001");
    assert.equal(create.json.account.phoneMasked, "138****0001");
    assert.equal(create.text.includes("13800000001"), false);

    const started = await jsonRequest(app.base, `/api/accounts/${id}/login/start`, {
      method: "POST",
      body: {},
    });
    assert.equal(started.response.status, 200);
    assert.equal(started.json.account.status, "awaiting_sms");
    assert.ok(started.json.captcha.imageBase64.length > 20);
    const firstCaptcha = started.json.captcha.imageBase64;

    const wrongCaptcha = await jsonRequest(app.base, `/api/accounts/${id}/login/send-sms`, {
      method: "POST",
      body: { phone: "13800000001", captcha: "0000" },
    });
    assert.equal(wrongCaptcha.response.status, 400);
    assert.equal(wrongCaptcha.json.error.code, "CAPTCHA_INVALID");
    assert.match(wrongCaptcha.json.error.message, /图形验证码不正确/);

    const captchaAfterFailure = await jsonRequest(app.base, `/api/accounts/${id}/login/captcha`);
    assert.equal(captchaAfterFailure.response.status, 200);
    assert.notEqual(captchaAfterFailure.json.captcha.imageBase64, firstCaptcha);

    const sms = await jsonRequest(app.base, `/api/accounts/${id}/login/send-sms`, {
      method: "POST",
      body: { phone: "13800000001", captcha: "1234" },
    });
    assert.equal(sms.response.status, 200);
    assert.equal(sms.json.account.status, "awaiting_password");
    assert.equal(sms.json.account.phoneMasked, "138****0001");
    assert.equal(sms.text.includes("13800000001"), false);
    assert.equal(sms.text.includes("fake-token-"), false);

    const verified = await jsonRequest(app.base, `/api/accounts/${id}/login/verify`, {
      method: "POST",
      body: { password: "123456" },
    });
    assert.equal(verified.response.status, 200);
    assert.equal(verified.json.account.status, "logged_in");
    assert.equal(verified.json.account.hasSession, true);
    assert.match(verified.json.account.tokenFingerprint, /^[0-9a-f]{8}$/);
    assert.equal(verified.text.includes("fake-token-"), false);
    assert.equal(verified.text.includes("access_token"), false);
    assert.equal(verified.text.includes("refresh_token"), false);
    assert.equal(verified.text.includes("sessionSnapshot"), false);
    assert.equal(verified.text.includes("13800000001"), false);
    assert.equal(app.driver.openSessions[0].phone, "13800000001");

    const listed = await jsonRequest(app.base, "/api/accounts");
    assert.equal(listed.response.status, 200);
    assert.equal(listed.json.accounts[0].status, "logged_in");
    assert.equal(listed.text.includes("fake-token-"), false);
    assert.equal(listed.text.includes("13800000001"), false);

    const services = await jsonRequest(app.base, `/api/accounts/${id}/ordered-services`);
    assert.equal(services.response.status, 200);
    assert.equal(services.json.account.status, "logged_in");
    assert.equal(services.json.services.totalCount, 4);
    assert.deepEqual(
      services.json.services.categories.map((category) => category.name),
      ["基础功能", "套餐", "增值业务"],
    );
    assert.equal(services.text.includes("fake-token-"), false);
    assert.equal(services.text.includes("access_token"), false);
    assert.equal(services.text.includes("13800000001"), false);

    const snapshotBefore = await jsonRequest(
      app.base,
      `/api/accounts/${id}/ordered-services/snapshot`,
    );
    assert.equal(snapshotBefore.response.status, 200);
    assert.equal(snapshotBefore.json.cached, true);
    assert.equal(snapshotBefore.json.services.totalCount, 4);
    assert.equal(app.driver.serviceFetchCalls.length, 1);
    assert.equal(snapshotBefore.text.includes("fake-token-"), false);

    const refreshed = await jsonRequest(app.base, `/api/accounts/${id}/refresh`, {
      method: "POST",
      body: {},
    });
    assert.equal(refreshed.response.status, 200);
    assert.equal(refreshed.json.account.status, "logged_in");
    assert.equal(refreshed.json.services.totalCount, 4);
    assert.equal(refreshed.json.renewal.reason, "manual");
    assert.equal(refreshed.json.renewal.tokenFingerprintChanged, true);
    assert.notEqual(
      refreshed.json.account.tokenFingerprint,
      snapshotBefore.json.account.tokenFingerprint,
    );
    assert.ok(Date.parse(refreshed.json.account.tokenExpiresAt) > Date.now());
    assert.equal(app.driver.refreshSessionCalls.length, 1);
    assert.equal(app.driver.refreshSessionCalls[0].forceRenewal, true);
    assert.equal(app.driver.serviceFetchCalls.length, 2);
    assert.equal(refreshed.text.includes("fake-token-"), false);
    assert.equal(refreshed.text.includes("access_token"), false);
    assert.equal(refreshed.text.includes("refresh_token"), false);
    assert.equal(refreshed.text.includes("13800000001"), false);

    const unsubscribe = await jsonRequest(
      app.base,
      `/api/accounts/${id}/ordered-services/unsubscribe`,
      {
        method: "POST",
        body: {
          name: "示例增值业务",
          fee: "￥5元/月",
          effectiveDate: "2025-04-01",
          effectiveText: null,
        },
      },
    );
    assert.equal(unsubscribe.response.status, 200);
    assert.equal(unsubscribe.json.account.status, "logged_in");
    assert.equal(unsubscribe.json.unsubscribe.status, "success");
    assert.equal(unsubscribe.json.services.totalCount, 3);
    assert.equal(
      unsubscribe.json.services.categories.find((category) => category.key === "addon").count,
      0,
    );
    assert.equal(unsubscribe.text.includes("fake-token-"), false);
    assert.equal(unsubscribe.text.includes("access_token"), false);
    assert.equal(unsubscribe.text.includes("13800000001"), false);
    const snapshotAfter = await jsonRequest(
      app.base,
      `/api/accounts/${id}/ordered-services/snapshot`,
    );
    assert.equal(snapshotAfter.response.status, 200);
    assert.equal(snapshotAfter.json.services.totalCount, 3);
    assert.equal(snapshotAfter.json.services.categories.find((category) => category.key === "addon").count, 0);

    const logout = await jsonRequest(app.base, `/api/accounts/${id}/logout`, {
      method: "POST",
      body: {},
    });
    assert.equal(logout.response.status, 200);
    assert.equal(logout.json.account.status, "logged_out");
    assert.equal(logout.json.account.hasSession, false);
    assert.equal(logout.json.account.tokenFingerprint, null);

    const removed = await jsonRequest(app.base, `/api/accounts/${id}`, { method: "DELETE" });
    assert.equal(removed.response.status, 200);
    assert.equal(removed.json.ok, true);
    const afterRemove = await jsonRequest(app.base, "/api/accounts");
    assert.equal(afterRemove.json.accounts.length, 0);
  } finally {
    await app.close();
  }
});

test("后台关闭接口只接受托盘令牌并触发优雅退出", async () => {
  let shutdownCalls = 0;
  const app = await createHttpHarness({
    controlToken: "test-control-token",
    onShutdown: () => {
      shutdownCalls += 1;
    },
  });
  try {
    const missing = await jsonRequest(app.base, "/api/shutdown", {
      method: "POST",
      body: {},
    });
    assert.equal(missing.response.status, 403);
    assert.equal(missing.json.error.code, "CONTROL_FORBIDDEN");

    const wrong = await jsonRequest(app.base, "/api/shutdown", {
      method: "POST",
      headers: { "X-Tray-Token": "wrong-token" },
      body: {},
    });
    assert.equal(wrong.response.status, 403);
    assert.equal(wrong.json.error.code, "CONTROL_FORBIDDEN");
    assert.equal(shutdownCalls, 0);

    const accepted = await jsonRequest(app.base, "/api/shutdown", {
      method: "POST",
      headers: { "X-Tray-Token": "test-control-token" },
      body: {},
    });
    assert.equal(accepted.response.status, 200);
    assert.equal(accepted.json.ok, true);
    assert.equal(accepted.json.shuttingDown, true);
    await new Promise((resolve) => setTimeout(resolve, 30));
    assert.equal(shutdownCalls, 1);
  } finally {
    await app.close();
  }
});

test("HTTP 接口拒绝跨站、非法 Host、错误 Content-Type 和非法参数", async () => {
  const app = await createHttpHarness();
  try {
    const create = await jsonRequest(app.base, "/api/accounts", {
      method: "POST",
      body: { phone: "13800000001" },
    });
    const id = create.json.account.id;
    await jsonRequest(app.base, `/api/accounts/${id}/login/start`, {
      method: "POST",
      body: {},
    });

    const crossSite = await jsonRequest(app.base, "/api/accounts", {
      method: "POST",
      headers: { Origin: "https://evil.example" },
      body: { phone: "13800000001" },
    });
    assert.equal(crossSite.response.status, 403);
    assert.equal(crossSite.json.error.code, "CROSS_SITE_BLOCKED");

    const wrongType = await jsonRequest(app.base, "/api/accounts", {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
      body: JSON.stringify({ phone: "13800000001" }),
    });
    assert.equal(wrongType.response.status, 415);
    assert.equal(wrongType.json.error.code, "UNSUPPORTED_MEDIA_TYPE");

    const invalidJson = await jsonRequest(app.base, "/api/accounts", {
      method: "POST",
      body: "{broken",
    });
    assert.equal(invalidJson.response.status, 400);
    assert.equal(invalidJson.json.error.code, "INVALID_JSON");

    const invalidCreatePhone = await jsonRequest(app.base, "/api/accounts", {
      method: "POST",
      body: { phone: "12345" },
    });
    assert.equal(invalidCreatePhone.response.status, 400);
    assert.equal(invalidCreatePhone.json.error.code, "INVALID_PHONE");

    const invalidPhone = await jsonRequest(app.base, `/api/accounts/${id}/login/send-sms`, {
      method: "POST",
      body: { phone: "123", captcha: "1234" },
    });
    assert.equal(invalidPhone.response.status, 400);
    assert.equal(invalidPhone.json.error.code, "INVALID_PHONE");

    const invalidCaptchaCharacters = await jsonRequest(
      app.base,
      `/api/accounts/${id}/login/send-sms`,
      { method: "POST", body: { phone: "13800000001", captcha: "<bad>" } },
    );
    assert.equal(invalidCaptchaCharacters.response.status, 400);
    assert.equal(invalidCaptchaCharacters.json.error.code, "INVALID_CAPTCHA");

    const wrongPassword = await jsonRequest(app.base, `/api/accounts/${id}/login/send-sms`, {
      method: "POST",
      body: { phone: "13800000001", captcha: "1234" },
    });
    assert.equal(wrongPassword.response.status, 200);
    const badPassword = await jsonRequest(app.base, `/api/accounts/${id}/login/verify`, {
      method: "POST",
      body: { password: "abc" },
    });
    assert.equal(badPassword.response.status, 400);
    assert.equal(badPassword.json.error.code, "INVALID_RANDOM_PASSWORD");

    const noAccount = await jsonRequest(app.base, "/api/accounts/not-found/logout", {
      method: "POST",
      body: {},
    });
    assert.equal(noAccount.response.status, 404);
    assert.equal(noAccount.json.error.code, "ACCOUNT_NOT_FOUND");

    const afterAttempts = await jsonRequest(app.base, "/api/accounts");
    assert.equal(afterAttempts.json.accounts.length, 1);
    assert.equal(afterAttempts.json.accounts[0].status, "awaiting_password");
    assert.equal(afterAttempts.json.accounts[0].hasSession, false);

    // 直接发 HTTP 请求，验证 Host 头不是本机地址时被拒绝。
    const badHostResponse = await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: "127.0.0.1",
          port: app.port,
          path: "/api/accounts",
          method: "GET",
          headers: { Host: "evil.example" },
        },
        (response) => {
          const chunks = [];
          response.on("data", (chunk) => chunks.push(chunk));
          response.on("end", () =>
            resolve({ status: response.statusCode, text: Buffer.concat(chunks).toString("utf8") }),
          );
        },
      );
      request.on("error", reject);
      request.end();
    });
    assert.equal(badHostResponse.status, 403);
    assert.equal(badHostResponse.text.includes("LOCAL_ACCESS_ONLY"), true);
    assert.equal(badHostResponse.text.includes("13800000001"), false);
  } finally {
    await app.close();
  }
});
