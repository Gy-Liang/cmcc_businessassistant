import crypto from "node:crypto";
import { PublicError } from "./errors.mjs";
import { normalizeUnsubscribeTarget } from "./ordered-services.mjs";
import {
  maskPhone,
  normalizeLabel,
  normalizePhone,
  validateCaptcha,
  validateRandomPassword,
} from "./validation.mjs";

const TRANSIENT_STATUSES = new Set([
  "starting",
  "awaiting_sms",
  "awaiting_password",
  "sending_sms",
  "authenticating",
]);

const ACCESS_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const DEFAULT_RENEWAL_GRACE_MS = 60 * 1000;
const DEFAULT_RENEWAL_RETRY_MS = 5 * 60 * 1000;
const DEFAULT_MIN_RENEW_DELAY_MS = 1_000;

function nowIso() {
  return new Date().toISOString();
}

function shortMessage(value, fallback = "操作未完成，请稍后重试。") {
  const text = String(value ?? "").replace(/[\r\n\t]+/g, " ").trim();
  return text ? text.slice(0, 240) : fallback;
}

/**
 * 账号是独立会话的唯一入口。手机号、短信随机密码不会写入日志或脱敏字段；
 * 只有加密后的 storageState（Cookie + localStorage + IndexedDB）会落盘。
 */
export class AccountService {
  constructor({
    driver,
    store,
    logger = console,
    autoRenew = true,
    renewalGraceMs = DEFAULT_RENEWAL_GRACE_MS,
    renewalRetryMs = DEFAULT_RENEWAL_RETRY_MS,
    minRenewDelayMs = DEFAULT_MIN_RENEW_DELAY_MS,
  }) {
    this.driver = driver;
    this.store = store;
    this.logger = logger;
    this.autoRenewEnabled = autoRenew;
    this.renewalGraceMs = renewalGraceMs;
    this.renewalRetryMs = renewalRetryMs;
    this.minRenewDelayMs = minRenewDelayMs;
    this.accounts = [];
    this.sessions = new Map();
    this.locks = new Map();
    this.renewTimers = new Map();
    this.saveChain = Promise.resolve();
    this.shuttingDown = false;
    this.driver.setDisconnectHandler?.(() => this.handleBrowserDisconnected());
  }

  async init() {
    const rows = await this.store.load();
    let changed = false;
    this.accounts = rows.map((row) => {
      const account = {
        id: String(row.id),
        label: normalizeLabel(row.label, "未命名账号"),
        phoneMasked: row.phoneMasked || null,
        status: row.status || "idle",
        error: row.error || null,
        createdAt: row.createdAt || nowIso(),
        updatedAt: row.updatedAt || nowIso(),
        loggedInAt: row.loggedInAt || null,
        loggedOutAt: row.loggedOutAt || null,
        smsSentAt: row.smsSentAt || null,
        tokenFingerprint: row.tokenFingerprint || null,
        tokenExpiresAt: row.tokenExpiresAt || null,
        sessionSnapshot: row.sessionSnapshot || null,
        servicesSnapshot: row.servicesSnapshot || null,
        captchaImage: null,
      };
      if (TRANSIENT_STATUSES.has(account.status)) {
        account.status = "idle";
        account.error = "上次登录流程尚未完成，请重新开始登录。";
        account.captchaImage = null;
        account.smsSentAt = null;
        changed = true;
      }
      if (account.status === "logged_in" && !account.sessionSnapshot) {
        account.status = "logged_out";
        account.error = "没有找到可用的会话快照，请重新登录。";
        changed = true;
      }
      if (account.status !== "logged_in" && account.servicesSnapshot) {
        account.servicesSnapshot = null;
        changed = true;
      }
      if (account.status !== "logged_in" && account.tokenExpiresAt) {
        account.tokenExpiresAt = null;
        changed = true;
      }
      if (
        account.status === "logged_in" &&
        account.sessionSnapshot &&
        !account.tokenExpiresAt
      ) {
        const loginMs = Date.parse(account.loggedInAt || "");
        if (Number.isFinite(loginMs)) {
          // 兼容升级前的会话快照：当前官方 access token 固定有效 2 小时。
          account.tokenExpiresAt = new Date(loginMs + ACCESS_TOKEN_TTL_MS).toISOString();
          changed = true;
        }
      }
      return account;
    });
    if (changed) await this.persist();
    for (const account of this.accounts) {
      if (account.status === "logged_in") this.scheduleAutoRenew(account);
    }
    this.logger.log("info", "账号存储已载入", { accounts: this.accounts.length });
  }

  getPublic(account) {
    if (!account) return null;
    return {
      id: account.id,
      label: account.label,
      phoneMasked: account.phoneMasked,
      status: account.status,
      error: account.error,
      createdAt: account.createdAt,
      updatedAt: account.updatedAt,
      loggedInAt: account.loggedInAt,
      loggedOutAt: account.loggedOutAt,
      smsSentAt: account.smsSentAt,
      tokenFingerprint: account.tokenFingerprint,
      tokenExpiresAt: account.tokenExpiresAt,
      hasSession: Boolean(account.sessionSnapshot),
    };
  }

  list() {
    return this.accounts.map((account) => this.getPublic(account));
  }

  requireAccount(id) {
    const account = this.accounts.find((item) => item.id === id);
    if (!account) {
      throw new PublicError("未找到这个账号，它可能已被移除。", {
        code: "ACCOUNT_NOT_FOUND",
        status: 404,
      });
    }
    return account;
  }

  persist() {
    const run = this.saveChain
      .catch(() => {})
      .then(() => this.store.save(this.accounts));
    this.saveChain = run;
    return run;
  }

  withLock(id, task) {
    const previous = this.locks.get(id) || Promise.resolve();
    const current = previous.catch(() => {}).then(task);
    this.locks.set(id, current);
    return current.finally(() => {
      if (this.locks.get(id) === current) this.locks.delete(id);
    });
  }

  async createAccount(rawPhone) {
    const phone = normalizePhone(rawPhone);
    const phoneMasked = maskPhone(phone);
    const timestamp = nowIso();
    const account = {
      id: crypto.randomUUID(),
      // label 继续保留用于兼容旧数据和内部兜底，界面只展示脱敏手机号。
      label: phoneMasked,
      phoneMasked,
      status: "idle",
      error: null,
      createdAt: timestamp,
      updatedAt: timestamp,
      loggedInAt: null,
      loggedOutAt: null,
      smsSentAt: null,
      tokenFingerprint: null,
      tokenExpiresAt: null,
      sessionSnapshot: null,
      servicesSnapshot: null,
      captchaImage: null,
    };
    this.accounts.push(account);
    await this.persist();
    this.logger.log("info", "已添加账号", { accountId: account.id });
    return this.getPublic(account);
  }

  async closeActiveSession(id) {
    const session = this.sessions.get(id);
    this.sessions.delete(id);
    if (session?.context) await session.context.close().catch(() => {});
  }

  async resetLoginState(account) {
    this.clearAutoRenew(account.id);
    await this.closeActiveSession(account.id);
    account.sessionSnapshot = null;
    account.servicesSnapshot = null;
    account.status = "starting";
    account.error = null;
    account.tokenExpiresAt = null;
    account.tokenFingerprint = null;
    account.loggedInAt = null;
    account.loggedOutAt = null;
    account.smsSentAt = null;
    account.captchaImage = null;
    account.updatedAt = nowIso();
  }

  async startLogin(id) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      await this.resetLoginState(account);
      // 先写入“正在连接”，这样即使用户在等待时刷新页面，也能看到真实的中间状态。
      await this.persist();
      this.logger.log("info", "开始登录流程", { accountId: id });
      let session = null;
      try {
        session = await this.driver.openLoginPage();
        const captcha = await this.driver.captureCaptcha(session.page);
        this.sessions.set(id, session);
        account.status = "awaiting_sms";
        account.captchaImage = captcha.imageBase64;
        account.updatedAt = nowIso();
        await this.persist();
        return {
          account: this.getPublic(account),
          captcha: { ...captcha, imageBase64: account.captchaImage },
        };
      } catch (error) {
        if (session?.context) await session.context.close().catch(() => {});
        account.status = "error";
        account.error = shortMessage(error.message, "无法打开登录页，请稍后重试。");
        account.captchaImage = null;
        account.updatedAt = nowIso();
        await this.persist().catch(() => {});
        this.logger.log("warn", "登录页打开失败", { accountId: id, code: error.code });
        throw error;
      }
    });
  }

  getCaptchaImage(id) {
    const account = this.requireAccount(id);
    const session = this.sessions.get(id);
    if (!session || account.status !== "awaiting_sms" || !account.captchaImage) {
      throw new PublicError("图形验证码已失效，请重新开始登录。", {
        code: "CAPTCHA_EXPIRED",
        status: 409,
      });
    }
    return {
      captcha: {
        imageBase64: account.captchaImage,
        mimeType: "image/png",
      },
      account: this.getPublic(account),
    };
  }

  async refreshCaptcha(id) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      const session = this.sessions.get(id);
      if (!session || account.status !== "awaiting_sms") {
        throw new PublicError("当前不在填写图形验证码的步骤，请重新开始登录。", {
          code: "CAPTCHA_EXPIRED",
          status: 409,
        });
      }
      try {
        const captcha = await this.driver.refreshCaptcha(session);
        account.captchaImage = captcha.imageBase64;
        account.error = null;
        account.updatedAt = nowIso();
        await this.persist();
        return {
          captcha: { imageBase64: captcha.imageBase64, mimeType: captcha.mimeType || "image/png" },
          account: this.getPublic(account),
        };
      } catch (error) {
        this.logger.log("warn", "刷新图形验证码失败", { accountId: id, code: error.code });
        throw error;
      }
    });
  }

  async markSessionFailure(account, error) {
    this.clearAutoRenew(account.id);
    account.status = "error";
    account.error = shortMessage(error.message);
    account.tokenExpiresAt = null;
    account.captchaImage = null;
    account.smsSentAt = null;
    account.updatedAt = nowIso();
    await this.closeActiveSession(account.id);
    await this.persist().catch(() => {});
  }

  async sendSms(id, { phone: rawPhone, captcha: rawCaptcha } = {}) {
    const phone = normalizePhone(rawPhone);
    const captcha = validateCaptcha(rawCaptcha);
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      const session = this.sessions.get(id);
      if (!session || account.status !== "awaiting_sms") {
        throw new PublicError("当前登录步骤已变化，请重新开始登录。", {
          code: "LOGIN_STEP_MISMATCH",
          status: 409,
        });
      }
      account.error = null;
      let result;
      try {
        result = await this.driver.requestSms(session, { phone, captcha });
      } catch (error) {
        // 请求可能已经发出；页面通常会进入 60 秒倒计时或状态不明，直接结束本次会话最稳妥。
        await this.markSessionFailure(account, error);
        throw error;
      }

      if (!result.ok) {
        account.error = shortMessage(result.message);
        account.updatedAt = nowIso();
        if (result.reason === "captcha") {
          // 官方页面在图形码错误时不会发出短信，也不会禁用按钮；可以原地换一张继续。
          try {
            const nextCaptcha = await this.driver.refreshCaptcha(session);
            account.captchaImage = nextCaptcha.imageBase64;
          } catch {
            account.captchaImage = null;
          }
          await this.persist().catch(() => {});
          throw new PublicError(account.error, {
            code: "CAPTCHA_INVALID",
            status: 400,
          });
        }
        // 其它发送失败后，官方页面可能已进入倒计时；结束本次会话，让用户从新页面重试。
        const failure = new PublicError(account.error, {
          code: "SMS_SEND_FAILED",
          status: 400,
        });
        await this.markSessionFailure(account, failure);
        throw failure;
      }

      account.phoneMasked = maskPhone(phone);
      account.label = account.phoneMasked;
      account.status = "awaiting_password";
      account.smsSentAt = nowIso();
      account.captchaImage = null;
      account.error = null;
      account.updatedAt = nowIso();
      await this.persist();
      this.logger.log("info", "短信随机密码请求成功", {
        accountId: id,
        phone: account.phoneMasked,
      });
      return { account: this.getPublic(account) };
    });
  }

  async verifyPassword(id, rawPassword) {
    const password = validateRandomPassword(rawPassword);
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      const session = this.sessions.get(id);
      if (!session || account.status !== "awaiting_password") {
        throw new PublicError("当前不在填写短信随机密码的步骤，请重新开始登录。", {
          code: "LOGIN_STEP_MISMATCH",
          status: 409,
        });
      }
      account.error = null;
      let result;
      try {
        result = await this.driver.verifyPassword(session, password);
      } catch (error) {
        await this.markSessionFailure(account, error);
        this.logger.log("warn", "短信随机密码验证流程中断", { accountId: id, code: error.code });
        throw error;
      }

      if (!result.ok) {
        account.error = shortMessage(result.message, "登录未成功，请核对短信随机密码后重试。");
        account.updatedAt = nowIso();
        await this.persist().catch(() => {});
        throw new PublicError(account.error, {
          code: "LOGIN_REJECTED",
          status: 400,
        });
      }

      account.sessionSnapshot = result.snapshot;
      account.tokenFingerprint = result.tokenFingerprint;
      account.tokenExpiresAt = result.tokenExpiresAt || null;
      account.status = "logged_in";
      account.error = null;
      account.loggedInAt = nowIso();
      account.loggedOutAt = null;
      account.updatedAt = nowIso();
      await this.persist();
      this.scheduleAutoRenew(account);
      this.logger.log("info", "账号登录成功，独立会话已加密保存", {
        accountId: id,
        phone: account.phoneMasked,
      });
      return { account: this.getPublic(account) };
    });
  }

  getTokenExpiryMs(account) {
    const stored = Date.parse(account.tokenExpiresAt || "");
    if (Number.isFinite(stored)) return stored;
    const loginMs = Date.parse(account.loggedInAt || "");
    return Number.isFinite(loginMs) ? loginMs + ACCESS_TOKEN_TTL_MS : null;
  }

  clearAutoRenew(id) {
    const timer = this.renewTimers.get(id);
    if (timer) {
      clearTimeout(timer);
      this.renewTimers.delete(id);
    }
  }

  scheduleAutoRenew(account, { delayMs = null } = {}) {
    this.clearAutoRenew(account.id);
    if (
      !this.autoRenewEnabled ||
      this.shuttingDown ||
      account.status !== "logged_in" ||
      !account.sessionSnapshot
    ) {
      return;
    }
    let delay = delayMs;
    if (delay === null) {
      const expiresAtMs = this.getTokenExpiryMs(account);
      if (!expiresAtMs) return;
      delay = expiresAtMs + this.renewalGraceMs - Date.now();
    }
    delay = Math.max(delay, this.minRenewDelayMs);
    const timer = setTimeout(() => {
      this.renewTimers.delete(account.id);
      if (!this.shuttingDown) void this.runAutoRenew(account.id);
    }, delay);
    timer.unref?.();
    this.renewTimers.set(account.id, timer);
    this.logger.log("info", "已安排会话自动续签", {
      accountId: account.id,
      nextRenewAt: new Date(Date.now() + delay).toISOString(),
    });
  }

  async runAutoRenew(id) {
    const account = this.accounts.find((item) => item.id === id);
    if (!account || account.status !== "logged_in" || !account.sessionSnapshot) return;
    try {
      await this.refreshSessionAndServices(id, { reason: "auto", onlyIfDue: true });
    } catch (error) {
      if (this.shuttingDown) return;
      const current = this.accounts.find((item) => item.id === id);
      if (current?.status === "logged_in") {
        this.scheduleAutoRenew(current, { delayMs: this.renewalRetryMs });
        this.logger.log("warn", "自动续签失败，将稍后重试", {
          accountId: id,
          code: error instanceof PublicError ? error.code : "UNEXPECTED_ERROR",
        });
      }
    }
  }

  async captureSession(account, session) {
    const captured = await this.driver.captureSessionState(session);
    if (!captured?.snapshot || !captured.tokenFingerprint) {
      throw new Error("未找到可用于保存的登录凭证。");
    }
    account.sessionSnapshot = captured.snapshot;
    account.tokenFingerprint = captured.tokenFingerprint;
    account.tokenExpiresAt = captured.tokenExpiresAt || null;
    account.updatedAt = nowIso();
    return captured;
  }

  async tryCaptureSession(account, session, context) {
    if (!session) return false;
    try {
      await this.captureSession(account, session);
      return true;
    } catch (error) {
      this.logger.log("warn", `${context}保存最新会话快照失败`, {
        accountId: account.id,
        message: String(error.message || "").split("\n")[0].slice(0, 160),
      });
      return false;
    }
  }

  async invalidateLogin(account, message = "登录已过期，请重新登录。") {
    await this.closeActiveSession(account.id);
    this.clearAutoRenew(account.id);
    account.sessionSnapshot = null;
    account.servicesSnapshot = null;
    account.tokenFingerprint = null;
    account.tokenExpiresAt = null;
    account.status = "logged_out";
    account.error = message;
    account.loggedInAt = null;
    account.loggedOutAt = nowIso();
    account.smsSentAt = null;
    account.captchaImage = null;
    account.updatedAt = nowIso();
    await this.persist();
  }

  async refreshSessionAndServices(id, { reason = "manual", onlyIfDue = false } = {}) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      if (account.status !== "logged_in" || !account.sessionSnapshot) {
        throw new PublicError("登录已过期，请重新登录后再刷新会话。", {
          code: "LOGIN_REQUIRED",
          status: 401,
        });
      }

      if (onlyIfDue) {
        const expiresAtMs = this.getTokenExpiryMs(account);
        if (
          expiresAtMs &&
          expiresAtMs + this.renewalGraceMs > Date.now()
        ) {
          this.scheduleAutoRenew(account);
          return {
            account: this.getPublic(account),
            services: account.servicesSnapshot || null,
            renewal: { reason, skipped: true, tokenExpiresAt: account.tokenExpiresAt },
          };
        }
      }

      let session = this.sessions.get(id);
      let restored = false;
      const previousFingerprint = account.tokenFingerprint;
      try {
        if (!session) {
          session = await this.driver.restoreSession({ storageState: account.sessionSnapshot });
          this.sessions.set(id, session);
          restored = true;
        }
        const result = await this.driver.refreshSessionAndFetchOrderedServices(session, {
          forceRenewal: reason === "manual",
          previousTokenFingerprint: previousFingerprint,
          previousTokenExpiresAt: account.tokenExpiresAt,
        });
        const captured = await this.captureSession(account, session);
        account.servicesSnapshot = result.services;
        account.updatedAt = nowIso();
        await this.persist();

        const expiresAtMs = this.getTokenExpiryMs(account);
        if (expiresAtMs && expiresAtMs > Date.now()) {
          this.scheduleAutoRenew(account);
        } else {
          this.scheduleAutoRenew(account, { delayMs: this.renewalRetryMs });
          this.logger.log("warn", "续签流程完成但令牌到期时间仍未更新", {
            accountId: id,
            reason,
            restored,
          });
        }
        this.logger.log("info", "会话续签并刷新已订业务完成", {
          accountId: id,
          phone: account.phoneMasked,
          reason,
          restored,
          tokenFingerprintChanged: previousFingerprint !== captured.tokenFingerprint,
          total: result.services.totalCount,
          tokenExpiresAt: account.tokenExpiresAt,
        });
        return {
          account: this.getPublic(account),
          services: result.services,
          renewal: {
            reason,
            skipped: false,
            tokenFingerprintChanged: previousFingerprint !== captured.tokenFingerprint,
            tokenExpiresAt: account.tokenExpiresAt,
          },
        };
      } catch (error) {
        if (error instanceof PublicError && error.code === "LOGIN_REQUIRED") {
          await this.invalidateLogin(account, "登录已过期，请重新登录。");
          this.logger.log("warn", "续签会话时发现登录已过期", { accountId: id, reason });
          throw error;
        }
        if (await this.tryCaptureSession(account, session, "续签失败后")) {
          await this.persist().catch(() => {});
        }
        this.logger.log("warn", "会话续签或刷新已订业务失败", {
          accountId: id,
          reason,
          code: error instanceof PublicError ? error.code : "UNEXPECTED_ERROR",
        });
        throw error;
      }
    });
  }

  async getOrderedServices(id) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      if (account.status !== "logged_in" || !account.sessionSnapshot) {
        throw new PublicError("登录已过期，请重新登录后再查询已订业务。", {
          code: "LOGIN_REQUIRED",
          status: 401,
        });
      }

      let session = this.sessions.get(id);
      let services;
      try {
        if (!session) {
          // 后台服务重启后，从该账号自己的加密快照恢复独立上下文，再读取官方页面。
          session = await this.driver.restoreSession({ storageState: account.sessionSnapshot });
          this.sessions.set(id, session);
        }
        services = await this.driver.fetchOrderedServices(session);
      } catch (error) {
        if (error instanceof PublicError && error.code === "LOGIN_REQUIRED") {
          await this.closeActiveSession(id);
          this.clearAutoRenew(id);
          account.sessionSnapshot = null;
          account.servicesSnapshot = null;
          account.tokenFingerprint = null;
          account.tokenExpiresAt = null;
          account.status = "logged_out";
          account.error = "登录已过期，请重新登录。";
          account.loggedInAt = null;
          account.loggedOutAt = nowIso();
          account.smsSentAt = null;
          account.captchaImage = null;
          account.updatedAt = nowIso();
          await this.persist();
          this.logger.log("warn", "登录已过期，查询已订业务前需要重新登录", { accountId: id });
        } else {
          if (await this.tryCaptureSession(account, session, "查询失败后")) {
            await this.persist().catch(() => {});
          }
          this.logger.log("warn", "读取已订业务失败", {
            accountId: id,
            code: error instanceof PublicError ? error.code : "UNEXPECTED_ERROR",
          });
        }
        throw error;
      }

      await this.tryCaptureSession(account, session, "查询后");
      account.updatedAt = nowIso();
      account.servicesSnapshot = services;
      await this.persist();
      this.scheduleAutoRenew(account);
      this.logger.log("info", "已订业务查询完成", {
        accountId: id,
        phone: account.phoneMasked,
        total: services.totalCount,
        categories: services.categories.map((category) => `${category.key}:${category.count}`),
      });
      return { account: this.getPublic(account), services };
    });
  }

  getOrderedServicesSnapshot(id) {
    const account = this.requireAccount(id);
    if (account.status !== "logged_in") {
      throw new PublicError("登录已过期，请重新登录后再查看已订业务快照。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    }
    return {
      account: this.getPublic(account),
      services: account.servicesSnapshot || null,
      cached: Boolean(account.servicesSnapshot),
    };
  }

  async unsubscribeOrderedService(id, rawTarget) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      if (account.status !== "logged_in" || !account.sessionSnapshot) {
        throw new PublicError("登录已过期，请重新登录后再办理退订。", {
          code: "LOGIN_REQUIRED",
          status: 401,
        });
      }

      let target;
      try {
        target = normalizeUnsubscribeTarget(rawTarget);
      } catch (error) {
        throw new PublicError(error.message || "退订目标信息不完整。", {
          code: "INVALID_UNSUBSCRIBE_TARGET",
          status: 400,
        });
      }

      let session = this.sessions.get(id);
      let result;
      try {
        if (!session) {
          session = await this.driver.restoreSession({ storageState: account.sessionSnapshot });
          this.sessions.set(id, session);
        }
        result = await this.driver.unsubscribeOrderedService(session, target);
      } catch (error) {
        if (error instanceof PublicError && error.code === "LOGIN_REQUIRED") {
          await this.closeActiveSession(id);
          this.clearAutoRenew(id);
          account.sessionSnapshot = null;
          account.servicesSnapshot = null;
          account.tokenFingerprint = null;
          account.tokenExpiresAt = null;
          account.status = "logged_out";
          account.error = "登录已过期，请重新登录。";
          account.loggedInAt = null;
          account.loggedOutAt = nowIso();
          account.smsSentAt = null;
          account.captchaImage = null;
          account.updatedAt = nowIso();
          await this.persist();
          this.logger.log("warn", "登录已过期，办理退订前需要重新登录", { accountId: id });
        } else {
          if (await this.tryCaptureSession(account, session, "退订失败后")) {
            await this.persist().catch(() => {});
            this.scheduleAutoRenew(account);
          }
          this.logger.log("warn", "已订业务退订失败", {
            accountId: id,
            code: error instanceof PublicError ? error.code : "UNEXPECTED_ERROR",
          });
        }
        throw error;
      }

      if (await this.tryCaptureSession(account, session, "退订后")) {
        await this.persist().catch(() => {});
        this.scheduleAutoRenew(account);
      }

      if (!result.ok) {
        if (result.resultUnknown) {
          this.logger.log("warn", "已订业务退订结果不明确", { accountId: id });
          throw new PublicError(
            result.message ||
              "退订结果不明确，请重新查询该业务当前状态，不要直接重复退订。",
            { code: "UNSUBSCRIBE_RESULT_UNKNOWN", status: 504 },
          );
        }
        this.logger.log("warn", "已订业务退订未成功", { accountId: id });
        throw new PublicError(
          shortMessage(result.message, "官方没有确认退订成功，请重新查询后再试。"),
          { code: "UNSUBSCRIBE_REJECTED", status: 400 },
        );
      }

      account.updatedAt = nowIso();
      account.servicesSnapshot = result.services || null;
      await this.persist();
      this.scheduleAutoRenew(account);
      this.logger.log("info", "已订业务退订成功", {
        accountId: id,
        phone: account.phoneMasked,
        refreshed: Boolean(result.services),
      });
      return {
        account: this.getPublic(account),
        services: result.services || null,
        unsubscribe: {
          name: target.name,
          status: "success",
          message: shortMessage(result.message, "退订成功"),
        },
      };
    });
  }

  async logout(id) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      this.clearAutoRenew(id);
      await this.closeActiveSession(id);
      account.sessionSnapshot = null;
      account.servicesSnapshot = null;
      account.tokenFingerprint = null;
      account.tokenExpiresAt = null;
      account.status = "logged_out";
      account.error = null;
      account.loggedInAt = null;
      account.loggedOutAt = nowIso();
      account.smsSentAt = null;
      account.captchaImage = null;
      account.updatedAt = nowIso();
      await this.persist();
      this.logger.log("info", "账号已退出登录", { accountId: id });
      return { account: this.getPublic(account) };
    });
  }

  async removeAccount(id) {
    return this.withLock(id, async () => {
      const account = this.requireAccount(id);
      this.clearAutoRenew(id);
      await this.closeActiveSession(id);
      this.accounts = this.accounts.filter((item) => item.id !== id);
      await this.persist();
      this.logger.log("info", "账号已移除", { accountId: id });
    });
  }

  handleBrowserDisconnected() {
    if (this.shuttingDown) return;
    this.sessions.clear();
    let changed = false;
    for (const account of this.accounts) {
      if (TRANSIENT_STATUSES.has(account.status)) {
        account.status = "idle";
        account.error = "后台浏览器连接已中断，请重新开始登录。";
        account.captchaImage = null;
        account.smsSentAt = null;
        account.updatedAt = nowIso();
        changed = true;
      }
    }
    if (changed) {
      this.persist().catch((error) => {
        this.logger.log("error", "浏览器断开后保存状态失败", { message: error.message });
      });
    }
  }

  async shutdown() {
    this.shuttingDown = true;
    for (const timer of this.renewTimers.values()) clearTimeout(timer);
    this.renewTimers.clear();
    await this.saveChain.catch(() => {});
    const sessions = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.allSettled(
      sessions.map((session) => session.context?.close().catch(() => {})),
    );
    await this.driver.close();
  }
}
