import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { AccountService } from "../src/account-service.mjs";
import { PublicError } from "../src/errors.mjs";
import { AccountStore, SecretBox } from "../src/store.mjs";
import { findUnsubscribeCandidate } from "../src/ordered-services.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SAMPLE_CAPTCHA = await fs.readFile(path.join(HERE, "fixtures", "sample-captcha.png"));
const SAMPLE_CAPTCHA_BASE64 = SAMPLE_CAPTCHA.toString("base64");

export const silentLogger = { log() {} };

function createSampleOrderedServices() {
  return {
    title: "业务查询",
    sourceUrl: "https://service.bj.10086.cn/nwt/portal/packageQuery",
    phoneMasked: "138****0001",
    fetchedAt: "2026-01-01T00:00:00.000Z",
    totalCount: 4,
    categories: [
      {
        key: "basic",
        name: "基础功能",
        count: 2,
        items: [
          {
            index: 1,
            name: "基础语音",
            effectiveDate: "2025-01-01",
            effectiveText: null,
            expiryDate: null,
            expiryText: null,
            fee: null,
            canUnsubscribe: false,
          },
          {
            index: 2,
            name: "来电显示",
            effectiveDate: "2025-02-01",
            effectiveText: null,
            expiryDate: null,
            expiryText: null,
            fee: null,
            canUnsubscribe: false,
          },
        ],
      },
      {
        key: "plan",
        name: "套餐",
        count: 1,
        items: [
          {
            index: 1,
            name: "示例套餐",
            effectiveDate: "2025-03-01",
            effectiveText: null,
            expiryDate: "2027-02-28",
            expiryText: "2027年02月28日",
            fee: null,
            canUnsubscribe: false,
          },
        ],
      },
      {
        key: "addon",
        name: "增值业务",
        count: 1,
        items: [
          {
            index: 1,
            name: "示例增值业务",
            effectiveDate: "2025-04-01",
            effectiveText: null,
            expiryDate: null,
            expiryText: null,
            fee: "￥5元/月",
            canUnsubscribe: true,
          },
        ],
      },
    ],
  };
}

/**
 * 仅用于自动化测试的浏览器替身。它实现了 BrowserDriver 的登录接口，
 * 但不会访问真实网站，也不会发送任何短信。
 */
export class FakeDriver {
  constructor() {
    this.nextId = 0;
    this.openSessions = [];
    this.closedContexts = [];
    this.smsRequests = [];
    this.verifyRequests = [];
    this.disconnectHandler = null;
    this.closed = false;
    this.restoreCalls = 0;
    this.restoredSnapshots = [];
    this.serviceFetchCalls = [];
    this.serviceMode = "ok";
    this.servicesState = createSampleOrderedServices();
    this.unsubscribeCalls = [];
    this.unsubscribeMode = "ok";
    this.captureSessionCalls = [];
    this.refreshSessionCalls = [];
    this.refreshSessionMode = "ok";
    this.refreshSequence = 0;
    this.tokenTtlMs = 2 * 60 * 60 * 1000;
    this.refreshTokenTtlMs = 2 * 60 * 60 * 1000;
  }

  describe() {
    return {
      available: true,
      name: "Test Chrome",
      headless: true,
      connected: !this.closed,
    };
  }

  setDisconnectHandler(handler) {
    this.disconnectHandler = handler;
  }

  createSession({ token = null, tokenExpiresAt = null, snapshot = null, phone = null } = {}) {
    const id = ++this.nextId;
    const context = {
      closed: false,
      async close() {
        this.closed = true;
      },
    };
    const session = {
      id,
      context,
      page: { fake: true },
      captchaVersion: 0,
      dialogMessages: [],
      phone,
      token,
      tokenExpiresAt,
      snapshot,
    };
    this.openSessions.push(session);
    return session;
  }

  async openLoginPage() {
    return this.createSession();
  }

  async restoreSession({ storageState } = {}) {
    if (!storageState) {
      throw new PublicError("没有可恢复的登录会话，请重新登录。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    }
    this.restoreCalls += 1;
    this.restoredSnapshots.push(storageState);
    const local = storageState.origins
      ?.find((origin) => origin.origin === "https://service.bj.10086.cn")
      ?.localStorage ?? [];
    const token = local.find((entry) => entry.name === "access_token")?.value || null;
    const phone = local.find((entry) => entry.name === "userPhone")?.value || null;
    const rawExpire = Number(
      local.find((entry) => entry.name === "access_token_expire")?.value || 0,
    );
    return this.createSession({
      token,
      tokenExpiresAt: rawExpire > 0 ? new Date(rawExpire).toISOString() : null,
      snapshot: storageState,
      phone,
    });
  }

  createSessionSnapshot(session, token) {
    return {
      cookies: [
        {
          name: `sid_${session.id}`,
          value: token,
          domain: ".10086.cn",
          path: "/",
          expires: -1,
          httpOnly: true,
          secure: true,
          sameSite: "None",
        },
      ],
      origins: [
        {
          origin: "https://service.bj.10086.cn",
          localStorage: [
            { name: "access_token", value: token },
            { name: "refresh_token", value: `refresh-${token}` },
            { name: "userPhone", value: session.phone || "" },
            {
              name: "access_token_expire",
              value: session.tokenExpiresAt
                ? String(Date.parse(session.tokenExpiresAt))
                : "",
            },
          ],
        },
      ],
    };
  }

  async captureSessionState(session) {
    this.captureSessionCalls.push(session.id);
    return {
      snapshot: session.token
        ? this.createSessionSnapshot(session, session.token)
        : session.snapshot || { cookies: [], origins: [] },
      tokenFingerprint: session.token
        ? crypto.createHash("sha256").update(session.token).digest("hex").slice(0, 8)
        : null,
      tokenExpiresAt: session.tokenExpiresAt || null,
      refreshTokenPresent: Boolean(session.token),
    };
  }

  async captureCaptcha() {
    return {
      imageBase64: SAMPLE_CAPTCHA_BASE64,
      mimeType: "image/png",
    };
  }

  async refreshCaptcha(session) {
    session.captchaVersion += 1;
    return {
      imageBase64: Buffer.from(`captcha-refresh-${session.id}-${session.captchaVersion}`).toString("base64"),
      mimeType: "image/png",
    };
  }

  async requestSms(session, { phone, captcha }) {
    this.smsRequests.push({ sessionId: session.id, phone, captcha });
    if (captcha === "0000") {
      return {
        ok: false,
        reason: "captcha",
        message: "图形验证码不正确，已为你刷新，请重新填写。",
      };
    }
    if (captcha === "9999") {
      return {
        ok: false,
        reason: "remote",
        message: "短信发送过于频繁，请稍后再试。",
      };
    }
    session.phone = phone;
    return { ok: true };
  }

  async verifyPassword(session, password) {
    this.verifyRequests.push({ sessionId: session.id, password });
    if (password === "000000") {
      return {
        ok: false,
        message: "短信随机密码不正确，请核对短信后重试。",
      };
    }
    if (password === "999999") {
      throw new PublicError("向中国移动提交登录时连接中断，请重新开始登录后再试。", {
        code: "LOGIN_REQUEST_FAILED",
        status: 502,
      });
    }
    const token = `fake-token-${session.id}-${session.phone || "unknown"}-secret`;
    session.token = token;
    session.tokenExpiresAt = new Date(Date.now() + this.tokenTtlMs).toISOString();
    return {
      ok: true,
      tokenFingerprint: crypto.createHash("sha256").update(token).digest("hex").slice(0, 8),
      tokenExpiresAt: session.tokenExpiresAt,
      snapshot: this.createSessionSnapshot(session, token),
    };
  }

  async refreshSessionAndFetchOrderedServices(
    session,
    { forceRenewal = false, previousTokenFingerprint = null, previousTokenExpiresAt = null } = {},
  ) {
    this.refreshSessionCalls.push({
      sessionId: session.id,
      forceRenewal,
      previousTokenFingerprint,
      previousTokenExpiresAt,
    });
    if (this.refreshSessionMode === "expired") {
      throw new PublicError("登录已过期，请重新登录后再续签会话。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    }
    if (this.refreshSessionMode === "error") {
      throw new PublicError("续签会话或刷新已订业务失败，请稍后重试。", {
        code: "SESSION_RENEWAL_FAILED",
        status: 502,
      });
    }
    const services = await this.fetchOrderedServices(session);
    this.refreshSequence += 1;
    session.token = `fake-token-${session.id}-renewed-${this.refreshSequence}-secret`;
    session.tokenExpiresAt = new Date(Date.now() + this.refreshTokenTtlMs).toISOString();
    return { services };
  }

  async fetchOrderedServices(session) {
    this.serviceFetchCalls.push({ sessionId: session.id });
    if (this.serviceMode === "expired") {
      throw new PublicError("登录已过期，请重新登录后再查询已订业务。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    }
    if (this.serviceMode === "error") {
      throw new PublicError("读取已订业务页面失败，请稍后重新查询。", {
        code: "ORDERED_SERVICES_FAILED",
        status: 502,
      });
    }
    return structuredClone(this.servicesState);
  }

  async unsubscribeOrderedService(session, rawTarget) {
    this.unsubscribeCalls.push({ sessionId: session.id, target: rawTarget });
    if (this.unsubscribeMode === "expired") {
      throw new PublicError("登录已过期，请重新登录后再办理退订。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    }
    if (this.unsubscribeMode === "reject") {
      return { ok: false, message: "官方提示：测试退订被拒绝。" };
    }
    if (this.unsubscribeMode === "unknown") {
      return {
        ok: false,
        resultUnknown: true,
        message: "退订请求已提交，但官方页面没有返回明确结果。请重新查询，不要直接重复退订。",
      };
    }
    if (this.unsubscribeMode === "failed") {
      throw new PublicError("执行官方退订失败，未发送退订请求。请重新查询后再试。", {
        code: "UNSUBSCRIBE_FAILED",
        status: 502,
      });
    }
    const candidate = findUnsubscribeCandidate(this.servicesState, rawTarget);
    if (candidate.status !== "ok") {
      return { ok: false, message: "未找到可退订的目标业务。" };
    }
    const addon = this.servicesState.categories.find((category) => category.name === "增值业务");
    addon.items = addon.items.filter((item) => item.index !== candidate.item.index);
    addon.items.forEach((item, index) => {
      item.index = index + 1;
    });
    addon.count = addon.items.length;
    this.servicesState.totalCount = this.servicesState.categories.reduce(
      (total, category) => total + category.items.length,
      0,
    );
    return {
      ok: true,
      message: "退订成功！",
      services: structuredClone(this.servicesState),
    };
  }

  triggerDisconnect() {
    this.closed = true;
    this.disconnectHandler?.();
  }

  async close() {
    this.closed = true;
  }
}

export async function createTempDataDir() {
  return fs.mkdtemp(path.join(os.tmpdir(), "bj-mobile-query-"));
}

export async function createService({ dataDir, driver = new FakeDriver(), serviceOptions = {} } = {}) {
  const dir = dataDir || (await createTempDataDir());
  const box = await SecretBox.open(dir);
  const store = new AccountStore({ dataDir: dir, box });
  const service = new AccountService({ driver, store, logger: silentLogger, ...serviceOptions });
  await service.init();
  return { dataDir: dir, box, store, driver, service };
}

export async function cleanupHarness(harness, { removeData = true } = {}) {
  await harness.service.shutdown().catch(() => {});
  if (removeData) await fs.rm(harness.dataDir, { recursive: true, force: true });
}

export async function loginAccount(service, id, { phone = "13800000001", captcha = "1234", password = "123456" } = {}) {
  await service.startLogin(id);
  await service.sendSms(id, { phone, captcha });
  return service.verifyPassword(id, password);
}
