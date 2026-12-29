// 可选的真实浏览器回归：验证“登录成功后页面立即跳转，旧 XHR 响应正文已无法读取”
// 这一时序不会再被误判为失败。只加载官方登录页，随后拦截登录提交和目标页，
// 不发送短信、不提交真实账号、不请求真实业务页。
//
// 运行：node tests/browser-regression.mjs
import assert from "node:assert/strict";
import { BrowserDriver } from "../src/browser-driver.mjs";
import { silentLogger } from "./helpers.mjs";

const FAKE_PHONE = "13800000000";
const FAKE_PASSWORD = "123456";
const TEST_TOKEN = "browser-regression-token-only";
const TARGET_RESPONSE = [
  "<!doctype html><html><body>integration target",
  "<script>",
  `localStorage.setItem("access_token", ${JSON.stringify(TEST_TOKEN)});`,
  'document.body.insertAdjacentHTML("beforeend", " token-ready");',
  "</script></body></html>",
].join("");

const driver = new BrowserDriver({ logger: silentLogger, headless: true });
let loginRequests = 0;

try {
  const session = await driver.openLoginPage();
  const { page } = session;

  await page.route("**/touchNeedVerifyCode.htm", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({ needVerifyCode: "0" }),
    });
  });

  await page.route("**/chkNumberBjAction.action", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: "true",
    });
  });

  await page.route("**/touchBjLogin.action", async (route) => {
    loginRequests += 1;
    if (loginRequests === 1) {
      // 模拟密码错误：不跳转，验证正常的 JSON 错误分支。
      await route.fulfill({
        status: 200,
        contentType: "application/json; charset=utf-8",
        body: JSON.stringify({
          result: "1",
          code: "3103",
          desc: "integration-test-wrong-password",
        }),
      });
      return;
    }
    // 模拟密码正确：官方前端收到这个 JSON 后会立即跳转，旧 XHR 正文通常随即无法读取。
    await route.fulfill({
      status: 200,
      contentType: "application/json; charset=utf-8",
      body: JSON.stringify({
        result: "0",
        islocal: false,
        assertAcceptURL: "https://service.bj.10086.cn/nwt/portal/packageQuery",
        artifact: "integration-test-artifact",
      }),
    });
  });

  await page.route("**/nwt/portal/packageQuery**", async (route) => {
    await route.fulfill({
      status: 200,
      contentType: "text/html; charset=utf-8",
      body: TARGET_RESPONSE,
    });
  });

  await page.locator("#mloginName").fill(FAKE_PHONE);
  await page.locator("#smsNum").fill(FAKE_PASSWORD);

  // 填充手机号触发 blur 时页面会发号码归属校验；这里在提交前把结果置为通过，
  // 避免测试脚本自己覆盖状态，也避免向真实站点查询任何号码。
  await page.evaluate(
    ({ phone }) => {
      window.$bmcc_check = "OK";
      window.$isBmccCheck = true;
      window.$last_check_num = phone;
    },
    { phone: FAKE_PHONE },
  );

  const rejected = await driver.verifyPassword(session, FAKE_PASSWORD);
  assert.equal(rejected.ok, false, "密码错误应返回失败");
  assert.match(rejected.message, /integration-test-wrong-password/);
  assert.equal(await page.evaluate(() => window.location.pathname), "/html/bj/touch.html");

  // 等官方页面脚本处理完错误响应、重新启用按钮。
  await page.waitForTimeout(350);
  const succeeded = await driver.verifyPassword(session, FAKE_PASSWORD);
  assert.equal(succeeded.ok, true, "成功跳转后即使旧响应正文不可读，也必须判定为成功");
  const storedToken = succeeded.snapshot.origins
    .flatMap((origin) => origin.localStorage)
    .find((entry) => entry.name === "access_token")?.value;
  assert.equal(storedToken, TEST_TOKEN);
  assert.match(succeeded.tokenFingerprint, /^[0-9a-f]{8}$/);
  assert.equal(loginRequests, 2);

  // 模拟用户看到旧错误后再次点击：页面已经是业务页，应直接收下已有会话，不能超时。
  const retriedAfterSuccess = await driver.verifyPassword(session, FAKE_PASSWORD);
  assert.equal(retriedAfterSuccess.ok, true, "已登录页面再次点击登录应恢复为成功");
  assert.equal(retriedAfterSuccess.tokenFingerprint, succeeded.tokenFingerprint);
  assert.equal(loginRequests, 2, "恢复已有会话时不应再次提交登录密码");

  console.log("PASS 浏览器回归：错误 JSON、跳转后判定成功、已登录后重复点击恢复均通过");
} finally {
  await driver.close();
}
