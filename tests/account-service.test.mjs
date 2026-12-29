import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { PublicError } from "../src/errors.mjs";
import {
  cleanupHarness,
  createService,
  createTempDataDir,
  FakeDriver,
  loginAccount,
} from "./helpers.mjs";

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("等待自动续签超时");
}

test("多个账号各自登录，独立持有 token，且可在重启后恢复", async () => {
  const dataDir = await createTempDataDir();
  const driver = new FakeDriver();
  const first = await createService({ dataDir, driver });
  let second = null;
  try {
    const a = await first.service.createAccount("13800000001");
    const b = await first.service.createAccount("13900001234");
    assert.notEqual(a.id, b.id);

    await loginAccount(first.service, a.id, {
      phone: "13800000001",
      captcha: "1111",
      password: "123456",
    });
    await loginAccount(first.service, b.id, {
      phone: "13900001234",
      captcha: "2222",
      password: "654321",
    });

    const [loggedA, loggedB] = first.service.list();
    assert.equal(loggedA.status, "logged_in");
    assert.equal(loggedB.status, "logged_in");
    assert.equal(loggedA.phoneMasked, "138****0001");
    assert.equal(loggedB.phoneMasked, "139****1234");
    assert.ok(loggedA.tokenFingerprint);
    assert.ok(loggedB.tokenFingerprint);
    assert.notEqual(loggedA.tokenFingerprint, loggedB.tokenFingerprint);

    // 每个账号都使用不同的浏览器上下文，短信请求只进入自己的上下文。
    assert.equal(driver.openSessions.length, 2);
    assert.notEqual(driver.openSessions[0].context, driver.openSessions[1].context);
    assert.equal(driver.openSessions[0].phone, "13800000001");
    assert.equal(driver.openSessions[1].phone, "13900001234");
    assert.deepEqual(
      driver.smsRequests.map((item) => [item.sessionId, item.phone]),
      [
        [1, "13800000001"],
        [2, "13900001234"],
      ],
    );

    // 对外 DTO 与 HTTP 可序列化内容不包含手机号明文、token 或会话快照。
    const publicJson = JSON.stringify(first.service.list());
    assert.equal(publicJson.includes("13800000001"), false);
    assert.equal(publicJson.includes("13900001234"), false);
    assert.equal(publicJson.includes("fake-token-"), false);
    assert.equal(publicJson.includes("sessionSnapshot"), false);
    assert.equal(publicJson.includes("refresh_token"), false);

    // 落盘文件只有加密后的会话，不出现 token 明文。
    const onDisk = await fs.readFile(path.join(dataDir, "accounts.enc.json"), "utf8");
    assert.equal(onDisk.includes("fake-token-"), false);
    assert.equal(onDisk.includes("access_token"), false);
    assert.equal(onDisk.includes("13800000001"), false);
    const parsed = JSON.parse(onDisk);
    assert.equal(parsed.accounts.length, 2);
    assert.ok(parsed.accounts.every((account) => account.sessionEnc?.alg === "aes-256-gcm"));

    // 重启：模拟后台退出后重新载入账号和加密会话。
    await first.service.shutdown();
    second = await createService({ dataDir, driver: new FakeDriver() });
    const restored = second.service.list();
    assert.equal(restored.length, 2);
    assert.ok(restored.every((account) => account.status === "logged_in" && account.hasSession));
    assert.equal(second.service.accounts[0].sessionSnapshot.cookies[0].value.includes("fake-token-1"), true);
    assert.equal(second.service.accounts[1].sessionSnapshot.cookies[0].value.includes("fake-token-2"), true);
    assert.equal(second.service.sessions.size, 0);

    // 退出一个账号不能影响另一个账号保存的会话。
    await second.service.logout(a.id);
    const afterLogout = second.service.list();
    assert.equal(afterLogout[0].status, "logged_out");
    assert.equal(afterLogout[0].hasSession, false);
    assert.equal(afterLogout[0].tokenFingerprint, null);
    assert.equal(afterLogout[1].status, "logged_in");
    assert.equal(afterLogout[1].hasSession, true);
    assert.equal(afterLogout[1].tokenFingerprint, loggedB.tokenFingerprint);

    const reloaded = await second.store.load();
    assert.equal(reloaded[0].sessionSnapshot, null);
    assert.ok(reloaded[1].sessionSnapshot.cookies[0].value.includes("fake-token-2"));
  } finally {
    if (second) await cleanupHarness(second);
    else await cleanupHarness(first);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("图形码错误可原地重试，短信发送失败结束会话；密码错误保留重试，异常则结束会话", async () => {
  const harness = await createService();
  try {
    const account = await harness.service.createAccount("13800000001");

    const started = await harness.service.startLogin(account.id);
    assert.equal(started.account.status, "awaiting_sms");
    assert.ok(started.captcha.imageBase64);

    await assert.rejects(
      harness.service.sendSms(account.id, { phone: "13800000001", captcha: "0000" }),
      (error) => error instanceof PublicError && error.code === "CAPTCHA_INVALID" && error.status === 400,
    );
    let current = harness.service.list()[0];
    assert.equal(current.status, "awaiting_sms");
    assert.match(current.error, /图形验证码不正确/);
    const refreshed = harness.service.getCaptchaImage(account.id);
    assert.notEqual(refreshed.captcha.imageBase64, started.captcha.imageBase64);

    await assert.rejects(
      harness.service.sendSms(account.id, { phone: "13800000001", captcha: "9999" }),
      (error) => error instanceof PublicError && error.code === "SMS_SEND_FAILED",
    );
    current = harness.service.list()[0];
    assert.equal(current.status, "error");
    assert.match(current.error, /短信发送过于频繁/);

    // 发送失败后从新页面重新开始，不复用可能正在倒计时的旧登录页。
    await harness.service.startLogin(account.id);
    await harness.service.sendSms(account.id, { phone: "13800000001", captcha: "1234" });
    current = harness.service.list()[0];
    assert.equal(current.status, "awaiting_password");
    assert.equal(current.error, null);
    assert.equal(current.phoneMasked, "138****0001");
    assert.throws(() => harness.service.getCaptchaImage(account.id), /图形验证码已失效/);

    await assert.rejects(
      harness.service.verifyPassword(account.id, "000000"),
      (error) => error instanceof PublicError && error.code === "LOGIN_REJECTED",
    );
    current = harness.service.list()[0];
    assert.equal(current.status, "awaiting_password");
    assert.match(current.error, /短信随机密码不正确/);
    assert.equal(harness.service.sessions.has(account.id), true);
    assert.equal(current.hasSession, false);

    await assert.rejects(
      harness.service.verifyPassword(account.id, "999999"),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUEST_FAILED",
    );
    current = harness.service.list()[0];
    assert.equal(current.status, "error");
    assert.equal(current.hasSession, false);
    assert.equal(harness.service.sessions.has(account.id), false);
    assert.equal(harness.driver.openSessions[0].context.closed, true);

    // 会话中断后可以重新开始，不会复用半开的上下文。
    const restarted = await harness.service.startLogin(account.id);
    assert.equal(restarted.account.status, "awaiting_sms");
    assert.equal(harness.driver.openSessions.length, 3);
    assert.equal(harness.driver.openSessions[0].context.closed, true);
  } finally {
    await cleanupHarness(harness);
  }
});

test("未完成的流程在重启后回到未登录；浏览器断开后登录中账号可重新开始", async () => {
  const dataDir = await createTempDataDir();
  const first = await createService({ dataDir });
  let second = null;
  try {
    const account = await first.service.createAccount("13800000001");
    await first.service.startLogin(account.id);
    await first.service.sendSms(account.id, { phone: "13800000001", captcha: "1234" });
    first.service.accounts[0].status = "awaiting_password";
    await first.service.persist();
    await first.service.shutdown();

    second = await createService({ dataDir, driver: new FakeDriver() });
    const recovered = second.service.list()[0];
    assert.equal(recovered.status, "idle");
    assert.match(recovered.error, /尚未完成/);
    assert.equal(recovered.hasSession, false);

    await second.service.startLogin(account.id);
    assert.equal(second.service.list()[0].status, "awaiting_sms");
    second.driver.triggerDisconnect();
    const afterDisconnect = second.service.list()[0];
    assert.equal(afterDisconnect.status, "idle");
    assert.match(afterDisconnect.error, /浏览器连接已中断/);
    assert.equal(second.service.sessions.size, 0);
  } finally {
    if (second) await cleanupHarness(second);
    else await cleanupHarness(first);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("输入校验不会触发浏览器流程，也不会接受不合法的请求", async () => {
  const harness = await createService();
  try {
    await assert.rejects(
      harness.service.createAccount("12345"),
      (error) => error instanceof PublicError && error.code === "INVALID_PHONE",
    );
    const account = await harness.service.createAccount("13800000001");
    assert.equal(account.label, "138****0001");
    assert.equal(account.phoneMasked, "138****0001");
    const rawAccountData = await fs.readFile(
      path.join(harness.dataDir, "accounts.enc.json"),
      "utf8",
    );
    assert.equal(rawAccountData.includes("13800000001"), false);
    const started = await harness.service.startLogin(account.id);
    // 手机号从创建起就绑定在账号上，重新开始登录期间仍用它展示和切换账号。
    assert.equal(started.account.phoneMasked, "138****0001");
    const before = harness.driver.smsRequests.length;
    await assert.rejects(
      harness.service.sendSms(account.id, { phone: "12345", captcha: "1234" }),
      (error) => error instanceof PublicError && error.code === "INVALID_PHONE",
    );
    await assert.rejects(
      harness.service.sendSms(account.id, { phone: "13800000001", captcha: "<script>" }),
      (error) => error instanceof PublicError && error.code === "INVALID_CAPTCHA",
    );
    assert.equal(harness.driver.smsRequests.length, before);

    await harness.service.sendSms(account.id, { phone: "138 0000 0001", captcha: "1234" });
    assert.equal(harness.driver.smsRequests.at(-1).phone, "13800000001");
    await assert.rejects(
      harness.service.verifyPassword(account.id, "12ab56"),
      (error) => error instanceof PublicError && error.code === "INVALID_RANDOM_PASSWORD",
    );
    await assert.rejects(
      harness.service.startLogin("missing-account"),
      (error) => error instanceof PublicError && error.code === "ACCOUNT_NOT_FOUND",
    );
  } finally {
    await cleanupHarness(harness);
  }
});

test("已订业务查询复用登录会话，重启后从独立加密快照恢复，登录过期则退出该账号", async () => {
  const dataDir = await createTempDataDir();
  const firstDriver = new FakeDriver();
  const first = await createService({ dataDir, driver: firstDriver });
  let second = null;
  try {
    const account = await first.service.createAccount("13800000001");
    await assert.rejects(
      first.service.getOrderedServices(account.id),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    assert.equal(firstDriver.serviceFetchCalls.length, 0);

    await loginAccount(first.service, account.id, {
      phone: "13800000001",
      captcha: "1234",
      password: "123456",
    });
    const beforeSessionId = first.service.sessions.get(account.id).id;
    const firstResult = await first.service.getOrderedServices(account.id);
    assert.equal(firstResult.account.status, "logged_in");
    assert.equal(firstResult.services.totalCount, 4);
    assert.deepEqual(
      firstResult.services.categories.map((category) => category.name),
      ["基础功能", "套餐", "增值业务"],
    );
    // 账号已登录时直接复用当前独立页面，不恢复快照，也不新建浏览器上下文。
    assert.equal(firstDriver.restoreCalls, 0);
    assert.equal(firstDriver.serviceFetchCalls.length, 1);
    assert.equal(firstDriver.serviceFetchCalls[0].sessionId, beforeSessionId);
    assert.equal(first.service.sessions.get(account.id).id, beforeSessionId);
    assert.equal(firstDriver.openSessions.length, 1);
    assert.equal(JSON.stringify(firstResult).includes("fake-token-"), false);

    // 重启后内存会话消失：只允许从该账号自己的加密快照恢复，再读取业务列表。
    await first.service.shutdown();
    second = await createService({ dataDir, driver: new FakeDriver() });
    assert.equal(second.service.sessions.size, 0);
    assert.equal(second.service.list()[0].hasSession, true);

    const restored = await second.service.getOrderedServices(account.id);
    assert.equal(restored.account.status, "logged_in");
    assert.equal(restored.services.totalCount, 4);
    assert.equal(second.driver.restoreCalls, 1);
    assert.equal(second.driver.serviceFetchCalls.length, 1);
    assert.deepEqual(
      second.driver.restoredSnapshots[0],
      second.service.accounts[0].sessionSnapshot,
    );
    assert.equal(second.service.sessions.has(account.id), true);

    // 业务读取失败但登录仍有效：保留登录状态，允许重试。
    second.driver.serviceMode = "error";
    await assert.rejects(
      second.service.getOrderedServices(account.id),
      (error) => error instanceof PublicError && error.code === "ORDERED_SERVICES_FAILED",
    );
    assert.equal(second.service.list()[0].status, "logged_in");
    assert.equal(second.service.list()[0].hasSession, true);
    assert.equal(second.service.sessions.has(account.id), true);

    // 官方返回登录过期：清理该账号的内存会话与落盘会话，其它账号不应受影响。
    second.driver.serviceMode = "expired";
    await assert.rejects(
      second.service.getOrderedServices(account.id),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    const expired = second.service.list()[0];
    assert.equal(expired.status, "logged_out");
    assert.equal(expired.hasSession, false);
    assert.equal(expired.tokenFingerprint, null);
    assert.match(expired.error, /登录已过期/);
    assert.equal(second.service.sessions.has(account.id), false);
    const persisted = await second.store.load();
    assert.equal(persisted[0].sessionSnapshot, null);

    second.driver.serviceMode = "ok";
    const fetchCalls = second.driver.serviceFetchCalls.length;
    await assert.rejects(
      second.service.getOrderedServices(account.id),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    assert.equal(second.driver.serviceFetchCalls.length, fetchCalls);
  } finally {
    if (second) await cleanupHarness(second);
    else await cleanupHarness(first);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("退订通过官方流程只执行一次，成功刷新列表，拒绝/未知/登录过期都有明确结果", async () => {
  const harness = await createService();
  try {
    const account = await harness.service.createAccount("13800000001");
    const target = {
      name: "示例增值业务",
      fee: "￥5元/月",
      effectiveDate: "2025-04-01",
      effectiveText: null,
    };
    await assert.rejects(
      harness.service.unsubscribeOrderedService(account.id, target),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    assert.equal(harness.driver.unsubscribeCalls.length, 0);

    await loginAccount(harness.service, account.id, {
      phone: "13800000001",
      captcha: "1234",
      password: "123456",
    });
    const sessionId = harness.service.sessions.get(account.id).id;

    await assert.rejects(
      harness.service.unsubscribeOrderedService(account.id, { name: "  " }),
      (error) => error instanceof PublicError && error.code === "INVALID_UNSUBSCRIBE_TARGET",
    );
    assert.equal(harness.driver.unsubscribeCalls.length, 0);

    const result = await harness.service.unsubscribeOrderedService(account.id, target);
    assert.equal(result.account.status, "logged_in");
    assert.equal(result.unsubscribe.status, "success");
    assert.equal(result.unsubscribe.name, "示例增值业务");
    assert.match(result.unsubscribe.message, /退订成功/);
    assert.equal(result.services.totalCount, 3);
    const addon = result.services.categories.find((category) => category.key === "addon");
    assert.equal(addon.count, 0);
    assert.equal(harness.driver.unsubscribeCalls.length, 1);
    assert.equal(harness.driver.unsubscribeCalls[0].sessionId, sessionId);
    assert.equal(harness.service.sessions.get(account.id).id, sessionId);
    assert.equal(JSON.stringify(result).includes("fake-token-"), false);

    harness.driver.unsubscribeMode = "reject";
    await assert.rejects(
      harness.service.unsubscribeOrderedService(account.id, target),
      (error) =>
        error instanceof PublicError &&
        error.code === "UNSUBSCRIBE_REJECTED" &&
        /测试退订被拒绝/.test(error.message),
    );
    assert.equal(harness.service.list()[0].status, "logged_in");
    assert.equal(harness.service.list()[0].hasSession, true);
    assert.equal(harness.service.sessions.has(account.id), true);

    harness.driver.unsubscribeMode = "unknown";
    await assert.rejects(
      harness.service.unsubscribeOrderedService(account.id, target),
      (error) =>
        error instanceof PublicError &&
        error.code === "UNSUBSCRIBE_RESULT_UNKNOWN" &&
        /不要直接重复退订/.test(error.message),
    );
    assert.equal(harness.service.list()[0].status, "logged_in");
    assert.equal(harness.service.sessions.has(account.id), true);

    harness.driver.unsubscribeMode = "expired";
    await assert.rejects(
      harness.service.unsubscribeOrderedService(account.id, target),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    const expired = harness.service.list()[0];
    assert.equal(expired.status, "logged_out");
    assert.equal(expired.hasSession, false);
    assert.equal(harness.service.sessions.has(account.id), false);
    const persisted = await harness.store.load();
    assert.equal(persisted[0].sessionSnapshot, null);

    harness.driver.unsubscribeMode = "ok";
    const calls = harness.driver.unsubscribeCalls.length;
    await assert.rejects(
      harness.service.unsubscribeOrderedService(account.id, target),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    assert.equal(harness.driver.unsubscribeCalls.length, calls);
  } finally {
    await cleanupHarness(harness);
  }
});

test("已订业务快照无需访问官方页面即可读取，重启恢复，退出与重新登录后清空", async () => {
  const dataDir = await createTempDataDir();
  const first = await createService({ dataDir });
  let second = null;
  try {
    const account = await first.service.createAccount("13800000001");
    await loginAccount(first.service, account.id);

    let snapshot = first.service.getOrderedServicesSnapshot(account.id);
    assert.equal(snapshot.cached, false);
    assert.equal(snapshot.services, null);
    assert.equal(first.driver.serviceFetchCalls.length, 0);

    await first.service.getOrderedServices(account.id);
    assert.equal(first.driver.serviceFetchCalls.length, 1);
    snapshot = first.service.getOrderedServicesSnapshot(account.id);
    assert.equal(snapshot.cached, true);
    assert.equal(snapshot.services.totalCount, 4);
    // 读取快照不能再触发官方查询。
    assert.equal(first.driver.serviceFetchCalls.length, 1);

    // 主动刷新失败时保留已有快照，页面仍可展示上次结果。
    first.driver.serviceMode = "error";
    await assert.rejects(
      first.service.getOrderedServices(account.id),
      (error) => error instanceof PublicError && error.code === "ORDERED_SERVICES_FAILED",
    );
    assert.equal(first.driver.serviceFetchCalls.length, 2);
    snapshot = first.service.getOrderedServicesSnapshot(account.id);
    assert.equal(snapshot.cached, true);
    assert.equal(snapshot.services.totalCount, 4);

    await first.service.shutdown();
    second = await createService({ dataDir, driver: new FakeDriver() });
    snapshot = second.service.getOrderedServicesSnapshot(account.id);
    assert.equal(snapshot.cached, true);
    assert.equal(snapshot.services.totalCount, 4);
    assert.equal(second.driver.serviceFetchCalls.length, 0);
    assert.equal(second.driver.restoreCalls, 0);
    assert.equal(second.service.sessions.size, 0);
    const persisted = await second.store.load();
    assert.equal(persisted[0].servicesSnapshot.totalCount, 4);

    // 重新登录先清空快照；登录成功后不会自动查询，快照为空，等待用户手动查询。
    await second.service.startLogin(account.id);
    assert.equal(second.service.accounts[0].servicesSnapshot, null);
    await second.service.sendSms(account.id, { phone: "13800000001", captcha: "1234" });
    await second.service.verifyPassword(account.id, "123456");
    snapshot = second.service.getOrderedServicesSnapshot(account.id);
    assert.equal(snapshot.cached, false);
    assert.equal(snapshot.services, null);
    assert.equal(second.driver.serviceFetchCalls.length, 0);

    await second.service.getOrderedServices(account.id);
    assert.equal(second.service.getOrderedServicesSnapshot(account.id).cached, true);
    await second.service.logout(account.id);
    assert.equal(second.service.accounts[0].servicesSnapshot, null);
    assert.equal((await second.store.load())[0].servicesSnapshot, null);
  } finally {
    if (second) await cleanupHarness(second);
    else await cleanupHarness(first);
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("手动刷新会续签会话、查询一次已订业务并更新加密快照和到期时间", async () => {
  const harness = await createService();
  try {
    const account = await harness.service.createAccount("13800000001");
    await loginAccount(harness.service, account.id);
    const before = harness.service.list()[0];
    const result = await harness.service.refreshSessionAndServices(account.id, {
      reason: "manual",
    });

    assert.equal(result.services.totalCount, 4);
    assert.equal(result.renewal.reason, "manual");
    assert.equal(result.renewal.skipped, false);
    assert.equal(result.renewal.tokenFingerprintChanged, true);
    assert.notEqual(result.account.tokenFingerprint, before.tokenFingerprint);
    assert.ok(Date.parse(result.account.tokenExpiresAt) > Date.now());
    assert.equal(harness.driver.refreshSessionCalls.length, 1);
    assert.equal(harness.driver.refreshSessionCalls[0].forceRenewal, true);
    assert.equal(harness.driver.refreshSessionCalls[0].previousTokenFingerprint, before.tokenFingerprint);
    assert.equal(harness.driver.serviceFetchCalls.length, 1);
    assert.ok(
      harness.service.accounts[0].sessionSnapshot.cookies[0].value.includes("renewed-1"),
    );
    assert.equal(
      harness.service.getOrderedServicesSnapshot(account.id).services.totalCount,
      4,
    );
    assert.equal(harness.driver.serviceFetchCalls.length, 1);

    const persisted = (await harness.store.load())[0];
    assert.equal(persisted.tokenFingerprint, result.account.tokenFingerprint);
    assert.equal(persisted.tokenExpiresAt, result.account.tokenExpiresAt);
    assert.equal(persisted.servicesSnapshot.totalCount, 4);
    assert.equal(JSON.stringify(result).includes("fake-token-"), false);
  } finally {
    await cleanupHarness(harness);
  }
});

test("访问令牌到期后自动续签并只查询一次已订业务，然后重新安排下一次续签", async () => {
  const harness = await createService({
    serviceOptions: {
      renewalGraceMs: 20,
      minRenewDelayMs: 10,
      renewalRetryMs: 50,
    },
  });
  try {
    harness.driver.tokenTtlMs = 60;
    const account = await harness.service.createAccount("13800000001");
    await loginAccount(harness.service, account.id);
    const originalFingerprint = harness.service.list()[0].tokenFingerprint;

    await waitFor(
      () =>
        harness.driver.refreshSessionCalls.length === 1 &&
        harness.driver.serviceFetchCalls.length === 1 &&
        harness.service.accounts[0].tokenFingerprint !== originalFingerprint &&
        harness.service.renewTimers.has(account.id),
    );
    assert.equal(harness.driver.refreshSessionCalls[0].forceRenewal, false);
    assert.equal(harness.service.accounts[0].status, "logged_in");
    assert.equal(harness.service.accounts[0].servicesSnapshot.totalCount, 4);
    assert.ok(
      harness.service.accounts[0].sessionSnapshot.cookies[0].value.includes("renewed-1"),
    );
    assert.ok(Date.parse(harness.service.accounts[0].tokenExpiresAt) > Date.now() + 60_000);
    assert.equal(harness.service.renewTimers.has(account.id), true);
    assert.equal(harness.driver.serviceFetchCalls.length, 1);
  } finally {
    await cleanupHarness(harness);
  }
});

test("刷新失败时保留账号与旧快照，登录过期时清理会话、快照和自动续签任务", async () => {
  const harness = await createService();
  try {
    const account = await harness.service.createAccount("13800000001");
    await loginAccount(harness.service, account.id);
    await harness.service.getOrderedServices(account.id);
    const before = harness.service.list()[0];

    harness.driver.refreshSessionMode = "error";
    await assert.rejects(
      harness.service.refreshSessionAndServices(account.id, { reason: "manual" }),
      (error) =>
        error instanceof PublicError && error.code === "SESSION_RENEWAL_FAILED",
    );
    let current = harness.service.list()[0];
    assert.equal(current.status, "logged_in");
    assert.equal(harness.service.accounts[0].servicesSnapshot.totalCount, 4);
    assert.equal(current.tokenFingerprint, before.tokenFingerprint);
    assert.equal(harness.service.getOrderedServicesSnapshot(account.id).services.totalCount, 4);
    assert.equal(harness.driver.serviceFetchCalls.length, 1);

    harness.driver.refreshSessionMode = "expired";
    await assert.rejects(
      harness.service.refreshSessionAndServices(account.id, { reason: "manual" }),
      (error) => error instanceof PublicError && error.code === "LOGIN_REQUIRED",
    );
    current = harness.service.list()[0];
    assert.equal(current.status, "logged_out");
    assert.equal(current.error, "登录已过期，请重新登录。");
    assert.equal(harness.service.accounts[0].sessionSnapshot, null);
    assert.equal(harness.service.accounts[0].servicesSnapshot, null);
    assert.equal(current.tokenExpiresAt, null);
    assert.equal(current.tokenFingerprint, null);
    assert.equal(harness.service.renewTimers.has(account.id), false);
  } finally {
    await cleanupHarness(harness);
  }
});
