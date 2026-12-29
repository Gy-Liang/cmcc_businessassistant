import crypto from "node:crypto";
import fs from "node:fs";
import { chromium } from "playwright-core";
import { PublicError } from "./errors.mjs";
import {
  cleanServiceName,
  findUnsubscribeCandidate,
  parseOrderedServiceApiData,
  parseOrderedServicePayload,
} from "./ordered-services.mjs";

export const TARGET_URL = "https://service.bj.10086.cn/m/packageQuery/index.action";
export const SERVICE_PAGE_URL = "https://service.bj.10086.cn/nwt/portal/packageQuery";
const SHOW_INDEX_URL = "https://service.bj.10086.cn/nwt/portal/showIndex";
const TARGET_PATH = "/nwt/portal/packageQuery";
const LOGIN_HOST = "login.10086.cn";
const LOGIN_PATH = "/html/bj/touch.html";
const SERVICE_HOST = "service.bj.10086.cn";

function tokenFingerprint(token) {
  return crypto.createHash("sha256").update(token).digest("hex").slice(0, 8);
}

function jwtExpiresAtMs(token) {
  try {
    const parts = String(token || "").split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return typeof payload.exp === "number" ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

const SEND_ERROR_MESSAGES = {
  "1": "短信随机密码暂时不能发送，请一分钟后再试。",
  "2": "短信随机密码获取次数已达上限，请稍后再试或联系 10086。",
  "3": "短信发送过于频繁，请稍后再试。",
  "4005": "手机号码有误，请核对后重试。",
  "4": "登录渠道参数缺失，请重新开始登录。",
  "5": "登录渠道参数异常，请重新开始登录。",
  "6": "短信随机密码发送失败，请稍后再试。",
};

const LOGIN_ERROR_MESSAGES = {
  "3001": "手机号格式不正确，请重新开始登录。",
  "3003": "短信随机密码格式不正确，请重新输入 6 位数字。",
  "3007": "登录服务繁忙，请稍后再试。",
  "3014": "登录服务繁忙，请稍后再试。",
  "3103": "短信随机密码不正确，请核对短信后重试。",
  "3105": "密码错误次数已达三次，账号已被暂时锁定。请稍后通过官方渠道解锁。",
  "3106": "密码错误累计已达上限，账号已被暂时锁定。请稍后通过官方渠道解锁。",
  "2046": "密码输入次数过多，账号已锁定，请拨打 10086 咨询。",
  "8012": "登录尝试异常，请稍后再试。",
  "8014": "登录服务繁忙，请稍后再试。",
};

function browserCandidates() {
  const candidates = [];
  if (process.platform === "win32") {
    const programFilesX86 =
      process.env["ProgramFiles(x86)"] ||
      (process.env.SystemDrive ? `${process.env.SystemDrive}\\Program Files (x86)` : "");
    for (const root of [process.env.LOCALAPPDATA, process.env.ProgramFiles, programFilesX86]) {
      if (root) candidates.push([`${root}\\Google\\Chrome\\Application\\chrome.exe`, "Chrome"]);
    }
    for (const root of [process.env.ProgramFiles, programFilesX86]) {
      if (root) candidates.push([`${root}\\Microsoft\\Edge\\Application\\msedge.exe`, "Edge"]);
    }
  } else if (process.platform === "darwin") {
    candidates.push(
      ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "Chrome"],
      ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Edge"],
    );
  } else {
    candidates.push(
      ["/usr/bin/google-chrome", "Chrome"],
      ["/usr/bin/google-chrome-stable", "Chrome"],
      ["/usr/bin/chromium", "Chromium"],
      ["/usr/bin/chromium-browser", "Chromium"],
      ["/usr/bin/microsoft-edge", "Edge"],
    );
  }
  for (const raw of [process.env.CHROME_PATH, process.env.BROWSER_PATH]) {
    if (raw) candidates.unshift([raw, "自定义 Chromium"]);
  }
  return candidates;
}

export function findBrowser() {
  for (const [executablePath, name] of browserCandidates()) {
    try {
      if (fs.existsSync(executablePath)) return { executablePath, name };
    } catch {
      // 忽略不可访问的候选路径，继续找下一个浏览器。
    }
  }
  return null;
}

function isTargetUrl(url) {
  return url.hostname === SERVICE_HOST && url.pathname.startsWith(TARGET_PATH);
}

function upstreamError(message, code = "UPSTREAM_ERROR", status = 502) {
  return new PublicError(message, { code, status });
}

function parseRemoteResponse(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function normalizeSendCode(text) {
  const parsed = parseRemoteResponse(text);
  if (parsed && typeof parsed === "object") {
    return String(parsed.result ?? parsed.code ?? parsed.status ?? "");
  }
  return String(text ?? "").trim().replace(/^"|"$/g, "");
}

/**
 * 所有浏览器自动化都集中在这里。AccountService 只接触登录业务结果，
 * 每个账号由独立的 BrowserContext 承载，绝不共享 Cookie 或 localStorage。
 */
export class BrowserDriver {
  constructor({ logger = console, headless = true, timeoutMs = 60_000 } = {}) {
    this.logger = logger;
    this.headless = headless;
    this.timeoutMs = timeoutMs;
    this.browser = null;
    this.launchPromise = null;
    this.closing = false;
    this.onDisconnected = null;
  }

  setDisconnectHandler(handler) {
    this.onDisconnected = handler;
  }

  describe() {
    const browser = findBrowser();
    return {
      available: Boolean(browser),
      name: browser?.name ?? null,
      headless: this.headless,
      connected: Boolean(this.browser?.isConnected()),
    };
  }

  async ensureBrowser() {
    if (this.browser?.isConnected()) return this.browser;
    if (!this.launchPromise) {
      this.launchPromise = this.launchBrowser().finally(() => {
        this.launchPromise = null;
      });
    }
    return this.launchPromise;
  }

  async launchBrowser() {
    const browserInfo = findBrowser();
    if (!browserInfo) {
      throw new PublicError(
        "未找到 Chrome 或 Edge。请安装浏览器，或设置环境变量 CHROME_PATH 指向 Chrome 可执行文件后重启程序。",
        { code: "BROWSER_UNAVAILABLE", status: 503 },
      );
    }
    this.closing = false;
    try {
      const browser = await chromium.launch({
        executablePath: browserInfo.executablePath,
        headless: this.headless,
        timeout: 30_000,
        args: [
          "--disable-blink-features=AutomationControlled",
          "--disable-dev-shm-usage",
          "--no-first-run",
          "--no-default-browser-check",
        ],
      });
      this.browser = browser;
      browser.on("disconnected", () => {
        if (this.browser === browser) this.browser = null;
        if (!this.closing) {
          this.logger.log("warn", "后台浏览器连接已断开");
          this.onDisconnected?.();
        }
      });
      this.logger.log("info", "后台浏览器已启动", {
        browser: browserInfo.name,
        headless: this.headless,
      });
      return browser;
    } catch (error) {
      if (error instanceof PublicError) throw error;
      this.logger.log("error", "后台浏览器启动失败", { message: error.message });
      const permissionDenied =
        /spawn (EPERM|EACCES)|access is denied|拒绝访问|operation not permitted/i.test(
          String(error.message || ""),
        );
      throw new PublicError(
        permissionDenied
          ? "后台浏览器被当前运行环境的权限限制拒绝启动。请先停止正在运行的工作台，再双击“启动工作台.vbs”以普通桌面方式重新启动。"
          : "无法启动后台浏览器。请确认已安装 Chrome 或 Edge，并查看程序日志后重试。",
        { code: "BROWSER_LAUNCH_FAILED", status: 503 },
      );
    }
  }

  async createContext({ storageState } = {}) {
    const browser = await this.ensureBrowser();
    try {
      const majorVersion = String(browser.version?.() || "131").split(".")[0];
      return await browser.newContext({
        viewport: { width: 412, height: 915 },
        deviceScaleFactor: 2,
        isMobile: true,
        hasTouch: true,
        locale: "zh-CN",
        timezoneId: "Asia/Shanghai",
        // 使用与真实移动版 Chrome 一致的 UA，避免把 HeadlessChrome 标识带给站点。
        userAgent: `Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${majorVersion}.0.0.0 Mobile Safari/537.36`,
        ...(storageState ? { storageState } : {}),
      });
    } catch (error) {
      throw upstreamError(`无法创建独立会话：${error.message}`, "CONTEXT_FAILED", 500);
    }
  }

  async newSession({ storageState } = {}) {
    const context = await this.createContext({ storageState });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(25_000);
      const dialogMessages = [];
      page.on("dialog", async (dialog) => {
        dialogMessages.push(dialog.message());
        await dialog.dismiss().catch(() => {});
      });
      return { context, page, dialogMessages };
    } catch (error) {
      await context.close().catch(() => {});
      throw upstreamError(`无法创建独立页面：${error.message}`, "PAGE_CREATE_FAILED", 500);
    }
  }

  async restoreSession({ storageState } = {}) {
    if (!storageState) {
      throw new PublicError("没有可恢复的登录会话，请重新登录。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    }
    return this.newSession({ storageState });
  }

  async openLoginPage({ storageState } = {}) {
    const session = await this.newSession({ storageState });
    const { context, page } = session;
    try {
      // 只等首个文档提交。目标页带动态防护脚本，可能在 DOMContentLoaded 前主动跳转；
      // 用 commit 再等登录页，可以避开“导航被另一次跳转中断”的假失败。
      await page.goto(TARGET_URL, { waitUntil: "commit", timeout: this.timeoutMs });
      await page.waitForURL(
        (url) => url.hostname === LOGIN_HOST && url.pathname === LOGIN_PATH,
        { timeout: this.timeoutMs },
      );
      await page.waitForLoadState("domcontentloaded");
      await page.waitForFunction(
        () => Boolean(window.jQuery) && typeof window.sendSmsPwd === "function",
        null,
        { timeout: 30_000 },
      );
      const phoneInput = page.locator("#mloginName");
      if (!(await phoneInput.isVisible())) {
        await page.locator("#viewSMSLogin").click();
        await phoneInput.waitFor({ state: "visible", timeout: 10_000 });
      }
      await this.waitForCaptcha(page);
      return session;
    } catch (error) {
      await context.close().catch(() => {});
      if (error instanceof PublicError) throw error;
      throw upstreamError(
        "打开中国移动登录页超时或页面结构发生变化，请稍后重新开始登录。",
        "LOGIN_PAGE_UNAVAILABLE",
      );
    }
  }

  async waitForCaptcha(page, previousSrc = null) {
    await page.waitForFunction(
      (oldSrc) => {
        const image = document.querySelector("#captchaImg2");
        return Boolean(
          image &&
            image.complete &&
            image.naturalWidth > 0 &&
            image.src.includes("/captchazh.htm") &&
            (!oldSrc || image.src !== oldSrc),
        );
      },
      previousSrc,
      { timeout: 25_000 },
    );
    // 等布局与字体稳定后再截图，避免把半张图片交给用户。
    await page.waitForTimeout(120);
    if (!(await page.locator("#captchaImg2").isVisible())) {
      throw upstreamError("图形验证码未能显示，请重新开始登录。", "CAPTCHA_UNAVAILABLE");
    }
  }

  async captureCaptcha(page) {
    await this.waitForCaptcha(page);
    const image = await page.locator("#captchaImg2").screenshot({ type: "png" });
    return {
      imageBase64: image.toString("base64"),
      mimeType: "image/png",
    };
  }

  async refreshCaptcha(session) {
    this.assertPage(session);
    const { page } = session;
    const oldSrc = await page.locator("#captchaImg2").getAttribute("src");
    await page.evaluate(() => document.querySelector("#captchaImg2")?.click());
    await this.waitForCaptcha(page, oldSrc);
    return this.captureCaptcha(page);
  }

  assertPage(session) {
    if (!session?.page || session.page.isClosed()) {
      throw new PublicError("登录页已失效，请重新开始登录。", {
        code: "LOGIN_SESSION_EXPIRED",
        status: 409,
      });
    }
  }

  async tipText(page) {
    return (await page.locator("#TipSMS").textContent({ timeout: 2_000 }).catch(() => ""))?.trim() ?? "";
  }

  async readAccessToken(page) {
    try {
      return await page.evaluate(() => window.localStorage.getItem("access_token"));
    } catch {
      return null;
    }
  }

  async readSessionTokenState(page) {
    const state = await page
      .evaluate(() => {
        try {
          const getItem = window.localStorage.getItem.bind(window.localStorage);
          const accessToken = getItem("access_token");
          const rawExpire = Number(getItem("access_token_expire"));
          return {
            accessToken: accessToken || null,
            refreshTokenPresent: Boolean(getItem("refresh_token")),
            expiresAtMs:
              Number.isFinite(rawExpire) && rawExpire > 0 ? rawExpire : null,
          };
        } catch {
          return { accessToken: null, refreshTokenPresent: false, expiresAtMs: null };
        }
      })
      .catch(() => ({ accessToken: null, refreshTokenPresent: false, expiresAtMs: null }));
    const expiresAtMs = state.expiresAtMs || jwtExpiresAtMs(state.accessToken);
    return {
      ...state,
      expiresAtMs,
      tokenFingerprint: state.accessToken ? tokenFingerprint(state.accessToken) : null,
    };
  }

  async waitForSessionTokenState(page, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let state = null;
    while (Date.now() < deadline) {
      state = await this.readSessionTokenState(page);
      if (state.accessToken) return state;
      let hostname = "";
      try {
        hostname = new URL(page.url()).hostname;
      } catch {
        hostname = "";
      }
      if (hostname === LOGIN_HOST) return state;
      await page.waitForTimeout(250).catch(() => {});
    }
    return state;
  }

  async captureSessionState(session) {
    const state = await this.readSessionTokenState(session.page);
    const snapshot = await session.context.storageState({ indexedDB: true });
    return {
      snapshot,
      tokenFingerprint: state.tokenFingerprint,
      tokenExpiresAt: state.expiresAtMs ? new Date(state.expiresAtMs).toISOString() : null,
      refreshTokenPresent: state.refreshTokenPresent,
    };
  }

  async waitForAccessToken(page, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      // 回到业务页后可能经历动态防护脚本的刷新，每次读取都允许旧文档被替换。
      const token = await this.readAccessToken(page);
      if (token) return token;
      await page.waitForTimeout(250).catch(() => {});
    }
    return null;
  }

  async captureLoggedInResult(session, accessToken) {
    try {
      const snapshot = await session.context.storageState({ indexedDB: true });
      const state = await this.readSessionTokenState(session.page).catch(() => null);
      const expiresAtMs = state?.expiresAtMs || jwtExpiresAtMs(accessToken);
      return {
        ok: true,
        snapshot,
        tokenFingerprint: tokenFingerprint(accessToken),
        tokenExpiresAt: expiresAtMs ? new Date(expiresAtMs).toISOString() : null,
      };
    } catch (error) {
      this.logger.log("error", "登录成功但保存会话快照失败", { message: error.message });
      throw upstreamError(
        "登录已经通过，但保存独立会话时失败，请重新登录。",
        "SESSION_CAPTURE_FAILED",
      );
    }
  }

  /**
   * 成功的标志是页面回到 packageQuery 且 localStorage 中已有 access_token。
   * 不等待登录接口的响应正文，因为官方前端收到成功 JSON 后会立即跳转，
   * Playwright 在这种跳转后读取旧 XHR 正文会报 "No resource with given identifier found"。
   */
  async waitForLoggedIn(session, timeoutMs) {
    const { page } = session;
    await page.waitForURL(isTargetUrl, { waitUntil: "commit", timeout: timeoutMs });
    const accessToken = await this.waitForAccessToken(page, 45_000);
    if (!accessToken) {
      throw upstreamError("已返回业务查询页，但没有取得登录 token，请重新登录。", "TOKEN_MISSING");
    }
    return this.captureLoggedInResult(session, accessToken);
  }

  async tryRecoverLoggedIn(session, tokenTimeoutMs = 2_000) {
    const { page } = session;
    let current;
    try {
      current = new URL(page.url());
    } catch {
      return null;
    }
    if (!isTargetUrl(current)) {
      // 官方单点登录可能正处在中间跳转页；只有确实还在官方服务域内时才等它完成。
      if (current.hostname === SERVICE_HOST) {
        try {
          return await this.waitForLoggedIn(session, tokenTimeoutMs);
        } catch {
          return null;
        }
      }
      return null;
    }
    const accessToken = await this.waitForAccessToken(page, tokenTimeoutMs);
    if (!accessToken) return null;
    return this.captureLoggedInResult(session, accessToken);
  }

  async describeLoginFailure(session, response, raw, readError) {
    const { page } = session;
    let pageLocation = "";
    let pageTitle = "";
    let smsInputVisible = false;
    try {
      const current = new URL(page.url());
      pageLocation = `${current.origin}${current.pathname}`;
    } catch {
      pageLocation = "unknown";
    }
    try {
      pageTitle = String(await page.title()).slice(0, 80);
    } catch {
      pageTitle = "";
    }
    try {
      smsInputVisible = await page.locator("#smsNum").isVisible();
    } catch {
      smsInputVisible = false;
    }
    const rawText = typeof raw === "string" ? raw.trim() : "";
    let bodyKind = "empty";
    if (readError) bodyKind = "body-unavailable";
    else if (rawText.startsWith("<")) bodyKind = "html";
    else if (rawText.startsWith("{") || rawText.startsWith("[")) bodyKind = "invalid-json";
    else if (rawText) bodyKind = "text";
    return {
      status: response?.status?.() ?? 0,
      contentType: response?.headers?.()["content-type"] || "",
      bodyKind,
      bodyLength: rawText.length,
      readError: readError ? String(readError).slice(0, 120) : "",
      page: pageLocation,
      title: pageTitle,
      smsInputVisible,
    };
  }

  async readOrderedServicesApiKey(page) {
    try {
      return await page.evaluate(() => {
        const api = document.querySelector("#app")?.__vue_app__;
        const pinia = api?.config?.globalProperties?.$pinia;
        const stores = pinia?._s ? [...pinia._s.values()] : [];
        const candidate =
          stores.find(
            (store) => typeof store?._0x2e747d === "string" && store._0x2e747d.length === 16,
          ) ||
          stores.find(
            (store) => typeof store?._0x493aec === "string" && store._0x493aec.length === 16,
          );
        return candidate ? candidate._0x2e747d || candidate._0x493aec : null;
      });
    } catch {
      return null;
    }
  }

  decryptOrderedServicesResponse(encryptedBody, keyText) {
    const key = Buffer.from(String(keyText || ""), "utf8");
    if (!encryptedBody || key.length !== 16) {
      throw new Error("缺少可用的业务接口密文或解密密钥。");
    }
    const decipher = crypto.createDecipheriv("aes-128-ecb", key, null);
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(String(encryptedBody).trim(), "base64")),
      decipher.final(),
    ]).toString("utf8");
    const envelope = JSON.parse(plaintext);
    if (!envelope?.success || !envelope.data) {
      throw new Error("官方业务接口返回的业务状态不是成功。");
    }
    return envelope.data;
  }

  async requestSms(session, { phone, captcha }) {
    this.assertPage(session);
    const { page } = session;
    try {
      await page.locator("#mloginName").fill(phone);
      await page.locator("#inputCode2").fill(captcha);
      const responsePromise = page
        .waitForResponse(
          (response) =>
            response.url().includes("/sendRandomCodeActionbj.action") &&
            response.request().method() === "POST",
          { timeout: 25_000 },
        )
        .catch(() => null);
      await page.locator("#getSMSPwd").click();
      const response = await responsePromise;
      const tip = await this.tipText(page);

      if (tip.includes("图形验证码")) {
        return { ok: false, reason: "captcha", message: "图形验证码不正确，已为你刷新，请重新填写。" };
      }
      if (!response) {
        const dialog = session.dialogMessages.at(-1);
        return {
          ok: false,
          reason: "remote",
          message: tip || dialog || "发送请求未完成，请检查网络后重试。",
        };
      }
      const text = await response.text().catch(() => "");
      const code = normalizeSendCode(text);
      if (code === "0") return { ok: true };

      const message =
        SEND_ERROR_MESSAGES[code] ||
        (tip.startsWith("对不起") || tip.includes("发送") ? tip : "") ||
        `短信随机密码发送失败（返回码 ${code || response.status()}），请稍后重试。`;
      return { ok: false, reason: "remote", message };
    } catch (error) {
      if (error instanceof PublicError) throw error;
      this.logger.log("error", "请求短信随机密码时出错", { message: error.message });
      throw upstreamError(
        "向中国移动请求短信随机密码时连接中断，请重新开始登录后再试。",
        "SMS_REQUEST_FAILED",
      );
    }
  }

  async verifyPassword(session, password) {
    this.assertPage(session);
    const { page, context } = session;
    try {
      // 上一次提交其实可能已经成功并跳到了业务页；用户再次点击时先尝试收下这条会话。
      const recovered = await this.tryRecoverLoggedIn(session, 8_000);
      if (recovered) return recovered;

      let current;
      try {
        current = new URL(page.url());
      } catch {
        current = null;
      }
      if (!current || current.hostname !== LOGIN_HOST || current.pathname !== LOGIN_PATH) {
        const state = await this.describeLoginFailure(session, null, "", null).catch(() => ({}));
        this.logger.log("warn", "提交短信密码前登录页已变化", state);
        throw new PublicError("登录页已失效或已发生变化，请重新开始登录。", {
          code: "LOGIN_PAGE_CHANGED",
          status: 409,
        });
      }

      const smsInput = page.locator("#smsNum");
      if (!(await smsInput.isVisible().catch(() => false))) {
        // 极少数情况下页面会停在“网站密码登录”页签，主动切回短信随机密码模式。
        if (await page.locator("#viewSMSLogin").isVisible().catch(() => false)) {
          await page.locator("#viewSMSLogin").click().catch(() => {});
          await page.waitForTimeout(150);
        }
        if (!(await smsInput.isVisible().catch(() => false))) {
          const state = await this.describeLoginFailure(session, null, "", null).catch(() => ({}));
          this.logger.log("warn", "登录页找不到短信密码输入框", state);
          throw new PublicError("短信密码输入框不可用，请重新开始登录。", {
            code: "LOGIN_PAGE_CHANGED",
            status: 409,
          });
        }
      }

      await smsInput.fill(password);
      const responsePromise = page
        .waitForResponse(
          (response) =>
            response.url().includes("/touchBjLogin.action") &&
            response.request().method() === "POST",
          { timeout: 30_000 },
        )
        .catch(() => null);
      await page.locator("#smsSubmit").click();
      const response = await responsePromise;
      if (!response) {
        // 提交后如果没有捕获到响应，仍以页面是否返回业务页并拿到 token 为准。
        try {
          return await this.waitForLoggedIn(session, 5_000);
        } catch {
          // 下面继续按失败处理。
        }
        const tip = await this.tipText(page);
        const dialog = session.dialogMessages.at(-1);
        return { ok: false, message: tip || dialog || "登录请求未完成，请重新开始登录后再试。" };
      }

      let raw = null;
      let readError = null;
      try {
        raw = await response.text();
      } catch (error) {
        readError = error.message;
      }
      const data = typeof raw === "string" ? parseRemoteResponse(raw) : null;

      if (data && typeof data === "object") {
        if (String(data.result) === "0") {
          try {
            return await this.waitForLoggedIn(session, 75_000);
          } catch (error) {
            this.logger.log("warn", "登录校验已通过但返回业务页失败", {
              message: String(error.message || "").slice(0, 160),
            });
            throw upstreamError(
              "登录校验已通过，但返回已定业务页面超时。请重新登录；若持续出现，请查看后台日志。",
              "LOGIN_RETURN_TIMEOUT",
            );
          }
        }
        if (String(data.result) === "9") {
          return {
            ok: false,
            message: "中国移动提示当前会话已有账号，请退出该账号或重新开始登录后再试。",
          };
        }
        const code = String(data.code ?? data.result ?? "");
        const message =
          data.desc ||
          LOGIN_ERROR_MESSAGES[code] ||
          "登录未成功，请核对短信随机密码后重试。";
        return { ok: false, message };
      }

      // 响应正文为空、不是 JSON，或者因为官方页面立即跳转而无法再读取：
      // 这时不能直接判失败，应先等页面回到业务查询页并确认 token。
      let afterResponse = null;
      try {
        afterResponse = new URL(page.url());
      } catch {
        afterResponse = null;
      }
      const pageLeftLogin = Boolean(
        afterResponse &&
          !(afterResponse.hostname === LOGIN_HOST && afterResponse.pathname === LOGIN_PATH),
      );
      try {
        // 如果 URL 已经离开登录页，说明跳转链正在工作，给它完整的 SSO + 防护脚本时间。
        return await this.waitForLoggedIn(session, pageLeftLogin ? 75_000 : 15_000);
      } catch {
        const state = await this.describeLoginFailure(session, response, raw, readError);
        this.logger.log("warn", "登录接口响应无法识别，且页面未返回业务页", state);
        return {
          ok: false,
          message: `登录服务返回了无法识别的内容（HTTP ${response.status()}，${state.bodyKind}），登录页可能已过期。请重新开始登录。`,
        };
      }
    } catch (error) {
      if (error instanceof PublicError) throw error;
      this.logger.log("error", "验证短信随机密码时出错", { message: error.message });
      throw upstreamError(
        "向中国移动提交登录时连接中断，请重新开始登录后再试。",
        "LOGIN_REQUEST_FAILED",
      );
    }
  }

  async waitForTokenFingerprintChange(page, previousFingerprint, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    let state = await this.readSessionTokenState(page);
    while (Date.now() < deadline) {
      if (state?.tokenFingerprint && state.tokenFingerprint !== previousFingerprint) {
        return state;
      }
      let hostname = "";
      try {
        hostname = new URL(page.url()).hostname;
      } catch {
        hostname = "";
      }
      if (hostname === LOGIN_HOST) return state;
      await page.waitForTimeout(300).catch(() => {});
      state = await this.readSessionTokenState(page);
    }
    return state;
  }

  /**
   * 续签会话并读取一次已订业务。手动刷新时通过官方页面的过期判断触发官方自身续签；
   * 自动到期续签则直接进入业务页，由官方路由在发现令牌过期后自行续签。
   * 不在本方法中保存快照，调用方负责在成功或失败后捕获最新 storageState。
   */
  async refreshSessionAndFetchOrderedServices(
    session,
    { forceRenewal = false, previousTokenFingerprint = null, previousTokenExpiresAt = null } = {},
  ) {
    this.assertPage(session);
    const { page } = session;
    const loginRequired = () =>
      new PublicError("登录已过期，请重新登录后再续签会话。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    const isLoginUrl = (raw) => {
      try {
        return new URL(raw).hostname === LOGIN_HOST;
      } catch {
        return false;
      }
    };

    try {
      if (forceRenewal) {
        const previousExpiryMs = Date.parse(previousTokenExpiresAt || "");
        const alreadyExpired =
          Number.isFinite(previousExpiryMs) && previousExpiryMs <= Date.now();
        if (!alreadyExpired) {
          let onServiceOrigin = false;
          try {
            const current = new URL(page.url());
            onServiceOrigin =
              current.hostname === SERVICE_HOST && current.pathname.startsWith("/nwt/portal/");
          } catch {
            onServiceOrigin = false;
          }
          if (!onServiceOrigin) {
            // 轻量认证页会初始化官方 localStorage 包装器，但不会执行业务查询。
            await page.goto(SHOW_INDEX_URL, {
              waitUntil: "domcontentloaded",
              timeout: this.timeoutMs,
            });
          }
          if (isLoginUrl(page.url())) throw loginRequired();
          let state = await this.waitForSessionTokenState(page, 20_000);
          if (!state?.accessToken) throw loginRequired();
          if (state.expiresAtMs && state.expiresAtMs <= Date.now() + 1_000) {
            state = await this.waitForTokenFingerprintChange(
              page,
              state.tokenFingerprint,
              20_000,
            );
          }
          if (isLoginUrl(page.url())) throw loginRequired();
          const alreadyRenewed = Boolean(
            previousTokenFingerprint && state.tokenFingerprint !== previousTokenFingerprint,
          );
          if (!alreadyRenewed) {
            // 官方页面只在本地过期时间已到时续签；手动刷新前将其置为已到期。
            await page.evaluate(() => {
              window.localStorage.setItem(
                "access_token_expire",
                String(Date.now() - 1_000),
              );
            });
          }
        }
      }

      const services = await this.fetchOrderedServices(session);
      return { services };
    } catch (error) {
      if (error instanceof PublicError) throw error;
      if (isLoginUrl(page.url())) throw loginRequired();
      throw upstreamError(
        "续签会话或刷新已订业务失败，请稍后重试。",
        "SESSION_RENEWAL_FAILED",
        502,
      );
    }
  }

  async fetchOrderedServices(session) {
    this.assertPage(session);
    const { page } = session;
    const loginRequired = () =>
      new PublicError("登录已过期，请重新登录后再查询已订业务。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    const isLoginUrl = (raw) => {
      try {
        const url = new URL(raw);
        return url.hostname === LOGIN_HOST;
      } catch {
        return false;
      }
    };
    const describePage = async (navigationResponse, navigationError) => {
      let currentPage = "unknown";
      let title = "";
      try {
        const current = new URL(page.url());
        currentPage = `${current.origin}${current.pathname}`;
      } catch {
        currentPage = "unknown";
      }
      try {
        title = String(await page.title()).slice(0, 80);
      } catch {
        title = "";
      }
      return {
        currentPage,
        title,
        responseStatus: navigationResponse?.status?.() ?? null,
        navigationError: navigationError
          ? String(navigationError.message || navigationError).split("\n")[0].slice(0, 180)
          : null,
      };
    };

    try {
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        // 先离开旧业务页，确保重试时不会把上一次残留的 DOM 当成新结果。
        await page.goto("about:blank", { waitUntil: "commit", timeout: 5_000 }).catch(() => {});
        // 官方前端在令牌已到期时可能先收到一次 401，使用 refresh_token 续签并刷新页面。
        // 提前监听后续成功响应，避免把这次 401 误判成用户已退出登录。
        const successResponsePromise = page
          .waitForResponse(
            (response) =>
              response.url().includes("/portal-bff/api/packageQuery/v1.0/index") &&
              response.request().method() === "POST" &&
              response.status() < 400,
            { timeout: 20_000 },
          )
          .catch(() => null);
        const apiResponsePromise = page
          .waitForResponse(
            (response) =>
              response.url().includes("/portal-bff/api/packageQuery/v1.0/index") &&
              response.request().method() === "POST",
            { timeout: 50_000 },
          )
          .catch(() => null);

        let navigationResponse = null;
        let navigationError = null;
        try {
          // 查询阶段直接打开业务页。入口 /m/packageQuery/index.action 偶发返回 HTTP 400 且不跳转；
          // 登录阶段仍按用户提供的入口地址进入。
          navigationResponse = await page.goto(SERVICE_PAGE_URL, {
            waitUntil: "commit",
            timeout: 30_000,
          });
        } catch (error) {
          navigationError = error;
        }

        // 不用 waitForURL：偶发情况下页面已经到达目标地址，等待器仍可能不返回。
        // 直接轮询 page.url()，并由外层再自动重试一次，避免一次波动就让用户看到失败。
        let destination = "timeout";
        const deadline = Date.now() + 22_000;
        while (Date.now() < deadline) {
          const currentUrl = page.url();
          if (isLoginUrl(currentUrl)) {
            destination = "login";
            break;
          }
          try {
            if (isTargetUrl(new URL(currentUrl))) {
              destination = "target";
              break;
            }
          } catch {
            // URL 尚在切换，稍后再检查。
          }
          await page.waitForTimeout(200).catch(() => {});
        }
        if (destination === "login") throw loginRequired();
        if (destination !== "target") {
          const pageState = await describePage(navigationResponse, navigationError);
          this.logger.log("warn", "打开官方业务查询页超时", { attempt, ...pageState });
          if (attempt < 2) {
            await page.waitForTimeout(900).catch(() => {});
            continue;
          }
          throw upstreamError(
            "访问中国移动业务查询页超时，已自动重试仍未成功，请稍后点击“重新查询”。",
            "ORDERED_SERVICES_NAVIGATION_FAILED",
            502,
          );
        }

        let apiResponse = await apiResponsePromise;
        if (isLoginUrl(page.url())) throw loginRequired();
        if (apiResponse?.status() === 401) {
          // 给官方页面完成 OAuth2 续签并 reload 的时间；期间若跳到登录页则立即结束。
          const refreshDeadline = Date.now() + 20_000;
          let refreshedResponse = null;
          while (Date.now() < refreshDeadline) {
            if (isLoginUrl(page.url())) throw loginRequired();
            refreshedResponse = await Promise.race([
              successResponsePromise,
              page.waitForTimeout(350).then(() => null),
            ]);
            if (refreshedResponse) break;
          }
          if (isLoginUrl(page.url()) || !refreshedResponse) throw loginRequired();
          apiResponse = refreshedResponse;
        }
        if (apiResponse && apiResponse.status() >= 400) {
          throw upstreamError(
            `中国移动已订业务接口暂时不可用（HTTP ${apiResponse.status()}），请稍后重新查询。`,
            "ORDERED_SERVICES_HTTP_ERROR",
            502,
          );
        }
        if (!apiResponse) {
          // 不把上一页或加载中的空白 DOM 当成“0 项业务”；没有本次查询接口响应就重试或明确报超时。
          if (isLoginUrl(page.url())) throw loginRequired();
          const pageState = await describePage(navigationResponse, navigationError);
          this.logger.log("warn", "官方业务页未返回查询接口", { attempt, ...pageState });
          if (attempt < 2) {
            await page.waitForTimeout(900).catch(() => {});
            continue;
          }
          throw upstreamError(
            "已订业务页面加载超时，已自动重试仍未成功，请稍后点击“重新查询”。",
            "ORDERED_SERVICES_TIMEOUT",
            502,
          );
        }
        const encryptedResponseText = await apiResponse.text().catch(() => null);

      try {
        await page.waitForFunction(
          () => document.querySelectorAll(".p-seek-li-three > li").length >= 3,
          null,
          { timeout: 30_000 },
        );
      } catch {
        if (isLoginUrl(page.url())) throw loginRequired();
        throw upstreamError(
          "已订业务页面没有出现可读取的业务列表，请稍后重新查询。",
          "ORDERED_SERVICES_PAGE_CHANGED",
          502,
        );
      }
      // 给 Vue 渲染三个栏目留出一点时间；列表为空时也会保留三块栏目和空状态。
      await page.waitForTimeout(350);
      if (isLoginUrl(page.url())) throw loginRequired();

      const payload = await page.evaluate(() => {
        const readText = (node) =>
          String(node?.textContent || "")
            .replace(/\s+/g, " ")
            .trim();
        const tabs = [...document.querySelectorAll(".p-seek-title-ul li")].map((item) =>
          readText(item),
        );
        const sections = [...document.querySelectorAll(".p-seek-li-three > li")].map(
          (section, index) => {
            const items = [...section.querySelectorAll(".p-seek-jcgn-li")].map((item) => {
              const nameNode = item.querySelector(".p-seek-jcgn-name");
              let name = "";
              if (nameNode) {
                const clone = nameNode.cloneNode(true);
                clone.querySelectorAll("a.btn").forEach((button) => button.remove());
                name = clone.textContent || "";
              }
              return {
                name,
                left: readText(item.querySelector(".p-seek-jcgn-time .l")),
                right: readText(item.querySelector(".p-seek-jcgn-time .r")),
                canUnsubscribe: Boolean(nameNode?.querySelector("a.btn")),
              };
            });
            return { label: tabs[index] || "", items };
          },
        );
        return {
          title: document.title,
          sourceUrl: window.location.href,
          phoneMasked: readText(document.querySelector("#phoneNum")),
          sections,
        };
      });

      if (encryptedResponseText) {
        try {
          const apiKey = await this.readOrderedServicesApiKey(page);
          const apiData = this.decryptOrderedServicesResponse(encryptedResponseText, apiKey);
          const completeServices = parseOrderedServiceApiData(apiData, payload.sections);
          completeServices.title = payload.title || completeServices.title;
          completeServices.sourceUrl = payload.sourceUrl;
          completeServices.phoneMasked = payload.phoneMasked;
          return completeServices;
        } catch (error) {
          this.logger.log("warn", "已订业务接口原文解析失败，回退页面内容", {
            message: String(error.message || "").split("\n")[0].slice(0, 180),
          });
        }
      }

      try {
        return parseOrderedServicePayload(payload);
      } catch (error) {
        this.logger.log("warn", "已订业务页面结构无法识别", {
          message: String(error.message || "").slice(0, 180),
          sectionCount: payload?.sections?.length ?? 0,
        });
        throw upstreamError(
          "中国移动已订业务页面结构发生变化，暂时无法读取列表，请稍后重试。",
          "ORDERED_SERVICES_PAGE_CHANGED",
          502,
        );
      }
      }
      throw upstreamError(
        "读取已订业务页面失败，请稍后重新查询。",
        "ORDERED_SERVICES_FAILED",
        502,
      );
    } catch (error) {
      if (error instanceof PublicError) throw error;
      this.logger.log("error", "读取已订业务页面失败", {
        message: String(error.message || "").split("\n")[0].slice(0, 200),
      });
      if (isLoginUrl(page.url())) throw loginRequired();
      throw upstreamError(
        "读取已订业务页面失败，请稍后重新查询。",
        "ORDERED_SERVICES_FAILED",
        502,
      );
    }
  }

  /**
   * 退订只能通过官方页面自己的“退订 -> 确认”流程发出，确保请求体、加密和动态请求头与人工操作一致。
   * 本方法不会自动重试最终确认；结果不明确时要求用户重新查询，避免重复退订。
   */
  async unsubscribeOrderedService(session, rawTarget) {
    this.assertPage(session);
    const { page } = session;
    const loginRequired = () =>
      new PublicError("登录已过期，请重新登录后再办理退订。", {
        code: "LOGIN_REQUIRED",
        status: 401,
      });
    const isLoginUrl = (raw) => {
      try {
        return new URL(raw).hostname === LOGIN_HOST;
      } catch {
        return false;
      }
    };
    const compareName = (value) => cleanServiceName(value).replace(/\s+/g, "");
    let confirmAttempted = false;

    try {
      // 强制重新读取官方业务页，避免按过期列表操作。
      const services = await this.fetchOrderedServices(session);
      const candidate = findUnsubscribeCandidate(services, rawTarget);
      if (candidate.status === "missing-category") {
        throw new PublicError("当前官方页面没有增值业务栏目，已取消退订。请重新查询。", {
          code: "UNSUBSCRIBE_TARGET_NOT_FOUND",
          status: 409,
        });
      }
      if (candidate.status === "not-found") {
        throw new PublicError(
          "没有找到这项可退订业务，官方列表可能已经变化。请点击“重新查询”核对后再操作。",
          { code: "UNSUBSCRIBE_TARGET_NOT_FOUND", status: 409 },
        );
      }
      if (candidate.status === "ambiguous") {
        throw new PublicError(
          "找到了多项名称、资费和生效日期都相同的业务，无法安全确认退订目标，已取消。",
          { code: "UNSUBSCRIBE_TARGET_AMBIGUOUS", status: 409 },
        );
      }

      const { target, item } = candidate;
      const current = new URL(page.url());
      if (isLoginUrl(current.href)) throw loginRequired();
      if (!isTargetUrl(current)) {
        throw new PublicError("官方业务查询页状态已变化，已取消退订。请重新查询后再试。", {
          code: "UNSUBSCRIBE_TARGET_MISMATCH",
          status: 409,
        });
      }

      // 官方默认只展示“基础功能”，需要切到“增值业务”页签后其退订按钮才可点击。
      const addonTab = page.locator(".p-seek-title-ul li").nth(2);
      await addonTab.click({ timeout: 5_000 });
      await page
        .waitForFunction(
          () => {
            const section = document.querySelectorAll(".p-seek-li-three > li")[2];
            return Boolean(section && getComputedStyle(section).display !== "none");
          },
          null,
          { timeout: 5_000 },
        )
        .catch(() => {
          throw new PublicError("官方页面没有切换到增值业务，已取消退订。请重新查询。", {
            code: "UNSUBSCRIBE_UI_CHANGED",
            status: 502,
          });
        });

      const addonSection = page.locator(".p-seek-li-three > li").nth(2);
      const row = addonSection.locator(".p-seek-jcgn-li").nth(item.index - 1);
      const rowInfo = await row
        .evaluate((element) => {
          const nameNode = element.querySelector(".p-seek-jcgn-name");
          if (!nameNode) return null;
          const copy = nameNode.cloneNode(true);
          copy.querySelectorAll("a.btn").forEach((button) => button.remove());
          return {
            name: copy.textContent || "",
            hasButton: Boolean(nameNode.querySelector("a.btn")),
          };
        })
        .catch(() => null);
      if (
        !rowInfo ||
        !rowInfo.hasButton ||
        compareName(rowInfo.name) !== compareName(target.name)
      ) {
        throw new PublicError(
          "官方页面中的目标业务与列表不一致，已取消退订，未发送退订请求。请重新查询。",
          { code: "UNSUBSCRIBE_TARGET_MISMATCH", status: 409 },
        );
      }

      const rowButton = row.locator(".p-seek-jcgn-name a.btn");
      if ((await rowButton.count()) !== 1) {
        throw new PublicError("官方页面没有提供这项业务的退订按钮，已取消。", {
          code: "UNSUBSCRIBE_NOT_ALLOWED",
          status: 409,
        });
      }
      await rowButton.click({ timeout: 8_000 });

      const modal = page.locator("#tdBefore");
      try {
        await modal.waitFor({ state: "visible", timeout: 6_000 });
      } catch {
        throw new PublicError(
          "官方退订确认框没有正常出现，已取消，未发送退订请求。",
          { code: "UNSUBSCRIBE_UI_CHANGED", status: 502 },
        );
      }

      const modalTitle = String(
        await modal.locator(".p-seek-Cancel-title").textContent().catch(() => ""),
      ).trim();
      const modalName = compareName(modalTitle);
      const expectedName = compareName(target.name);
      const nameMatches =
        modalName === expectedName ||
        (expectedName && modalName.startsWith(`${expectedName}[`));
      if (!nameMatches) {
        await modal.locator(".p-cancel-no").click().catch(() => {});
        throw new PublicError(
          "官方退订确认框中的业务与所选业务不一致，已取消，未发送退订请求。",
          { code: "UNSUBSCRIBE_TARGET_MISMATCH", status: 409 },
        );
      }
      const confirmButton = modal.locator(".p-cancel-yes");
      if ((await confirmButton.count()) !== 1) {
        await modal.locator(".p-cancel-no").click().catch(() => {});
        throw new PublicError("官方退订确认框缺少确认按钮，已取消。", {
          code: "UNSUBSCRIBE_UI_CHANGED",
          status: 502,
        });
      }

      const dialogStart = session.dialogMessages.length;
      const apiResponsePromise = page
        .waitForResponse(
          (response) =>
            response.url().includes("/portal-bff/api/packageQuery/v1.0/unsubscribe") &&
            response.request().method() === "POST",
          { timeout: 30_000 },
        )
        .catch(() => null);

      // 关键操作只点击一次。若结果不明，由上层提示用户重新查询，绝不自动重试这一步。
      confirmAttempted = true;
      await confirmButton.click({ timeout: 8_000 });

      let dialogMessage = null;
      const deadline = Date.now() + 35_000;
      while (Date.now() < deadline) {
        if (session.dialogMessages.length > dialogStart) {
          dialogMessage = session.dialogMessages.at(-1);
          break;
        }
        await page.waitForTimeout(150).catch(() => {});
      }
      const apiResponse = await apiResponsePromise;
      if (isLoginUrl(page.url())) throw loginRequired();
      if (apiResponse?.status() === 401) throw loginRequired();

      if (dialogMessage && dialogMessage.includes("退订成功")) {
        let refreshed = null;
        let refreshError = null;
        try {
          refreshed = await this.fetchOrderedServices(session);
        } catch (error) {
          refreshError = String(error.message || "").slice(0, 200);
          this.logger.log("warn", "退订成功但刷新已订业务失败", {
            message: refreshError.split("\n")[0],
          });
        }
        return { ok: true, message: dialogMessage, services: refreshed, refreshError };
      }
      if (dialogMessage) return { ok: false, message: dialogMessage };
      if (apiResponse && apiResponse.status() >= 400) {
        return {
          ok: false,
          message: `中国移动退订接口返回 HTTP ${apiResponse.status()}，请点击“重新查询”核对业务状态。`,
        };
      }
      return {
        ok: false,
        resultUnknown: true,
        message:
          "退订请求已提交，但官方页面没有返回明确结果。请点击“重新查询”确认该业务当前状态，不要直接重复退订。",
      };
    } catch (error) {
      if (error instanceof PublicError) throw error;
      this.logger.log("error", "执行退订时出现异常", {
        message: String(error.message || "").split("\n")[0].slice(0, 200),
        confirmAttempted,
      });
      if (isLoginUrl(page.url())) throw loginRequired();
      if (confirmAttempted) {
        throw new PublicError(
          "退订确认已经点击，但没有确认到最终结果。请点击“重新查询”核对业务状态，不要直接重复退订。",
          { code: "UNSUBSCRIBE_RESULT_UNKNOWN", status: 504 },
        );
      }
      throw new PublicError(
        "执行官方退订失败，未发送退订请求。请重新查询后再试。",
        { code: "UNSUBSCRIBE_FAILED", status: 502 },
      );
    }
  }

  async close() {
    this.closing = true;
    const browser = this.browser;
    this.browser = null;
    if (browser) await browser.close().catch(() => {});
  }
}
