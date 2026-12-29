const $ = (id) => document.getElementById(id);

const STATUS_LABEL = {
  idle: "未登录",
  starting: "正在连接",
  awaiting_sms: "待填图形验证码",
  awaiting_password: "待填短信密码",
  sending_sms: "正在发送",
  authenticating: "正在登录",
  logged_in: "已登录",
  logged_out: "已退出",
  error: "需重试",
};

const state = {
  accounts: [],
  selectedId: null,
  health: null,
  captcha: null,
  captchaAccountId: null,
  form: { phone: "", captcha: "" },
  busy: null,
  uiError: null,
  booted: false,
  services: new Map(),
  servicesCategory: "all",
  servicesQuery: "",
  pendingUnsubscribe: null,
  servicesAction: null,
  unsubscribeBlocked: false,
};

const dom = {
  bootPanel: $("bootPanel"),
  bootSpinner: $("bootSpinner"),
  bootMessage: $("bootMessage"),
  bootRetry: $("bootRetry"),
  accountCount: $("accountCount"),
  accountList: $("accountList"),
  addAccountBtn: $("addAccountBtn"),
  healthBadge: $("healthBadge"),
  healthText: $("healthText"),
  emptyState: $("emptyState"),
  emptyAddBtn: $("emptyAddBtn"),
  accountBar: $("accountBar"),
  accountIndex: $("accountIndex"),
  accountTitle: $("accountTitle"),
  accountSubtitle: $("accountSubtitle"),
  statusBadge: $("statusBadge"),
  statusBadgeText: $("statusBadgeText"),
  loginPanel: $("loginPanel"),
  flowError: $("flowError"),
  flowErrorText: $("flowErrorText"),
  restartFromErrorBtn: $("restartFromErrorBtn"),
  readyPanel: $("readyPanel"),
  readyEyebrow: $("readyEyebrow"),
  readyTitle: $("readyTitle"),
  readyDesc: $("readyDesc"),
  readyError: $("readyError"),
  startLoginBtn: $("startLoginBtn"),
  startLoginLabel: $("startLoginLabel"),
  removeAccountBtn: $("removeAccountBtn"),
  startingPanel: $("startingPanel"),
  wizard: $("wizard"),
  stepPhone: $("stepPhone"),
  stepPhoneBadge: $("stepPhoneBadge"),
  stepPhoneBody: $("stepPhoneBody"),
  stepPhoneCollapsed: $("stepPhoneCollapsed"),
  collapsedPhoneMask: $("collapsedPhoneMask"),
  collapsedPhoneMeta: $("collapsedPhoneMeta"),
  phoneInput: $("phoneInput"),
  captchaInput: $("captchaInput"),
  captchaRefresh: $("captchaRefresh"),
  captchaImage: $("captchaImage"),
  captchaPlaceholder: $("captchaPlaceholder"),
  captchaOverlay: document.querySelector(".captcha-overlay"),
  sendSmsBtn: $("sendSmsBtn"),
  sendSmsLabel: $("sendSmsLabel"),
  stepPassword: $("stepPassword"),
  stepPasswordBadge: $("stepPasswordBadge"),
  stepPasswordBody: $("stepPasswordBody"),
  smsSummary: $("smsSummary"),
  smsSummaryPhone: $("smsSummaryPhone"),
  smsSummaryMeta: $("smsSummaryMeta"),
  passwordInput: $("passwordInput"),
  passwordCounter: $("passwordCounter"),
  verifyBtn: $("verifyBtn"),
  verifyLabel: $("verifyLabel"),
  restartFromPasswordBtn: $("restartFromPasswordBtn"),
  isolationFingerprint: $("isolationFingerprint"),
  successPanel: $("successPanel"),
  doneTime: $("doneTime"),
  doneFingerprint: $("doneFingerprint"),
  renewSessionBtn: $("renewSessionBtn"),
  renewSessionLabel: $("renewSessionLabel"),
  reloginBtn: $("reloginBtn"),
  logoutBtn: $("logoutBtn"),
  removeAccountBtnDone: $("removeAccountBtnDone"),
  servicesPanel: $("servicesPanel"),
  servicesSummary: $("servicesSummary"),
  refreshServicesBtn: $("refreshServicesBtn"),
  refreshServicesLabel: $("refreshServicesLabel"),
  servicesTabs: $("servicesTabs"),
  servicesLoading: $("servicesLoading"),
  servicesLoadingTitle: $("servicesLoadingTitle"),
  servicesLoadingText: $("servicesLoadingText"),
  servicesError: $("servicesError"),
  servicesErrorText: $("servicesErrorText"),
  retryServicesBtn: $("retryServicesBtn"),
  servicesContent: $("servicesContent"),
  servicesEmpty: $("servicesEmpty"),
  servicesNotice: $("servicesNotice"),
  servicesNoticeText: $("servicesNoticeText"),
  servicesSearchWrap: $("servicesSearchWrap"),
  servicesSearchInput: $("servicesSearchInput"),
  clearServicesSearchBtn: $("clearServicesSearchBtn"),
  servicesEmptyTitle: $("servicesEmptyTitle"),
  servicesEmptyText: $("servicesEmptyText"),
  unsubscribeDialog: $("unsubscribeDialog"),
  unsubscribeTargetName: $("unsubscribeTargetName"),
  unsubscribeTargetFee: $("unsubscribeTargetFee"),
  unsubscribeTargetEffective: $("unsubscribeTargetEffective"),
  unsubscribeDialogError: $("unsubscribeDialogError"),
  unsubscribeCancelBtn: $("unsubscribeCancelBtn"),
  unsubscribeCloseBtn: $("unsubscribeCloseBtn"),
  unsubscribeConfirmBtn: $("unsubscribeConfirmBtn"),
  addDialog: $("addDialog"),
  addForm: $("addForm"),
  addPhone: $("addPhone"),
  addError: $("addError"),
  addCancelBtn: $("addCancelBtn"),
  addCloseBtn: $("addCloseBtn"),
  addSubmitBtn: $("addSubmitBtn"),
  addSubmitLabel: $("addSubmitLabel"),
  toastRegion: $("toastRegion"),
};

let addSubmitting = false;

function selectedAccount() {
  return state.accounts.find((account) => account.id === state.selectedId) || null;
}

function readStoredSelection() {
  try {
    return window.localStorage.getItem("bmq.selectedAccount");
  } catch {
    return null;
  }
}

function rememberSelection(id) {
  try {
    if (id) window.localStorage.setItem("bmq.selectedAccount", id);
    else window.localStorage.removeItem("bmq.selectedAccount");
  } catch {
    // 本地选择记忆失败不影响核心功能。
  }
}

function replaceAccount(account) {
  if (!account) return;
  const index = state.accounts.findIndex((item) => item.id === account.id);
  if (index >= 0) state.accounts[index] = account;
  else state.accounts.push(account);
  if (state.selectedId === account.id) {
    state.health = state.health
      ? { ...state.health, accountCount: state.accounts.length }
      : state.health;
  }
}

async function api(path, { method = "GET", body } = {}) {
  const init = { method, headers: {} };
  if (body !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(body);
  }
  let response;
  try {
    response = await fetch(path, init);
  } catch {
    const error = new Error("无法连接后台服务，请确认程序仍在运行。");
    error.code = "NETWORK_ERROR";
    throw error;
  }
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    // 下面根据响应状态给出通用错误。
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `请求失败（HTTP ${response.status}）。`);
    error.code = payload?.error?.code || "HTTP_ERROR";
    error.status = response.status;
    throw error;
  }
  return payload || {};
}

function formatTime(iso) {
  if (!iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "—";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).formatToParts(date);
  const pick = (type) => parts.find((part) => part.type === type)?.value || "";
  return `${pick("year")}-${pick("month")}-${pick("day")} ${pick("hour")}:${pick("minute")}`;
}

function maskForDisplay(account) {
  return account.phoneMasked || account.label || "尚未绑定手机号";
}

function accountMonogram(account) {
  const display = maskForDisplay(account);
  const digits = display.replace(/\D/g, "");
  return digits ? digits.slice(-2) : Array.from(display.trim())[0] || "号";
}

function showToast(message, tone = "info") {
  const toast = document.createElement("div");
  toast.className = `toast${tone === "error" ? " is-error" : tone === "success" ? " is-success" : ""}`;
  toast.setAttribute("role", tone === "error" ? "alert" : "status");
  const dot = document.createElement("span");
  dot.className = "toast-dot";
  dot.setAttribute("aria-hidden", "true");
  const text = document.createElement("span");
  text.textContent = message;
  toast.append(dot, text);
  dom.toastRegion.append(toast);
  while (dom.toastRegion.children.length > 3) dom.toastRegion.firstElementChild.remove();
  window.setTimeout(() => {
    toast.classList.add("is-leaving");
    window.setTimeout(() => toast.remove(), 220);
  }, 4200);
}

function renderHealth() {
  const health = state.health;
  dom.healthBadge.classList.remove("is-ok", "is-warn", "is-error");
  if (!health) {
    dom.healthBadge.classList.add("is-error");
    dom.healthText.textContent = "后台未连接";
    dom.healthBadge.title = "无法连接本地后台服务";
    return;
  }
  if (health.browser?.available) {
    dom.healthBadge.classList.add("is-ok");
    dom.healthText.textContent = "后台运行中";
    dom.healthBadge.title = `浏览器：${health.browser.name} · ${health.browser.headless ? "后台无头模式" : "可见窗口模式"}`;
  } else {
    dom.healthBadge.classList.add("is-warn");
    dom.healthText.textContent = "后台运行中 · 浏览器待安装";
    dom.healthBadge.title = "未检测到 Chrome 或 Edge；安装后重启程序即可开始登录";
  }
}

function renderAccountList() {
  dom.accountList.replaceChildren();
  dom.accountCount.textContent = String(state.accounts.length);
  for (const account of state.accounts) {
    const displayPhone = maskForDisplay(account);
    const button = document.createElement("button");
    button.type = "button";
    button.className = `account-item status-${account.status}${account.id === state.selectedId ? " is-active" : ""}`;
    button.dataset.accountId = account.id;
    button.disabled = Boolean(state.busy);
    button.title = `${displayPhone} · ${STATUS_LABEL[account.status] || "状态未知"}`;
    if (account.id === state.selectedId) button.setAttribute("aria-current", "true");

    const monogram = document.createElement("span");
    monogram.className = "account-monogram";
    monogram.setAttribute("aria-hidden", "true");
    monogram.textContent = accountMonogram(account);

    const copy = document.createElement("span");
    copy.className = "account-item-copy";
    const name = document.createElement("span");
    name.className = "account-item-name";
    name.textContent = displayPhone;
    const phone = document.createElement("span");
    phone.className = "account-item-phone";
    phone.textContent = STATUS_LABEL[account.status] || "状态未知";
    copy.append(name, phone);

    const stateDot = document.createElement("span");
    stateDot.className = "account-item-state";
    stateDot.setAttribute("aria-hidden", "true");

    button.append(monogram, copy, stateDot);
    button.addEventListener("click", () => void selectAccount(account.id));
    dom.accountList.append(button);
  }
}

function renderAccountHeader() {
  const account = selectedAccount();
  if (!account) {
    dom.accountBar.hidden = true;
    return;
  }
  const index = state.accounts.findIndex((item) => item.id === account.id);
  dom.accountIndex.textContent = String(index + 1).padStart(2, "0");
  dom.accountTitle.textContent = maskForDisplay(account);
  dom.accountSubtitle.textContent =
    account.status === "logged_in"
      ? `会话已加密保存 · 登录于 ${formatTime(account.loggedInAt)}`
      : `${STATUS_LABEL[account.status] || "处理中"} · 每个账号独立保存会话`;
  dom.statusBadge.className = `status-pill status-${account.status}`;
  dom.statusBadgeText.textContent = STATUS_LABEL[account.status] || "处理中";
  dom.accountBar.hidden = false;
}

function renderFlowError() {
  const account = selectedAccount();
  const transient = account && ["awaiting_sms", "awaiting_password"].includes(account.status);
  const message = state.uiError || account?.error || "";
  const show = Boolean(transient && message && !state.busy);
  dom.flowError.hidden = !show;
  if (show) dom.flowErrorText.textContent = message;
}

function renderCaptcha() {
  const account = selectedAccount();
  const hasCaptcha =
    account &&
    account.status === "awaiting_sms" &&
    state.captcha &&
    state.captchaAccountId === account.id;
  if (hasCaptcha) {
    const source = `data:image/png;base64,${state.captcha}`;
    if (dom.captchaImage.getAttribute("src") !== source) dom.captchaImage.src = source;
    dom.captchaImage.hidden = false;
    dom.captchaPlaceholder.hidden = true;
  } else {
    dom.captchaImage.hidden = true;
    dom.captchaImage.removeAttribute("src");
    dom.captchaPlaceholder.hidden = false;
    dom.captchaPlaceholder.textContent =
      state.busy?.action === "captcha-refresh" ? "正在换一张…" : "正在加载…";
  }
}

function renderReadyStage(account) {
  const error = state.uiError || account.error || "";
  dom.readyEyebrow.textContent =
    account.status === "logged_out" ? "SIGNED OUT" : account.status === "error" ? "TRY AGAIN" : "ACCOUNT READY";

  if (account.status === "logged_out") {
    dom.readyTitle.textContent = "这个账号已退出登录";
    dom.readyDesc.textContent =
      "之前保存的会话和 token 已删除。若要继续，请重新完成一次“图形验证码 + 短信随机密码”登录。";
    dom.startLoginLabel.textContent = "重新开始登录";
  } else if (account.status === "error" || error) {
    dom.readyTitle.textContent = "这次登录没有完成";
    dom.readyDesc.textContent =
      "后台会话已经结束，没有留下半开的登录流程。重新开始后，会为这个账号新建一条完全独立的会话。";
    dom.startLoginLabel.textContent = "重新开始登录";
  } else {
    dom.readyTitle.textContent = "为这个账号建立一条独立会话";
    dom.readyDesc.textContent =
      "点击下方按钮打开中国移动官方登录页。接下来只需手动填写手机号、图形验证码和短信随机密码。";
    dom.startLoginLabel.textContent = "开始登录";
  }
  dom.readyError.hidden = !error;
  dom.readyError.textContent = error;
}

function renderWizardStage(account) {
  const awaitingSms = account.status === "awaiting_sms";
  const awaitingPassword = account.status === "awaiting_password";

  dom.stepPhone.dataset.state = awaitingPassword ? "done" : "active";
  dom.stepPhone.classList.toggle("is-collapsed", awaitingPassword);
  dom.stepPhone.classList.remove("is-locked");
  dom.stepPhoneBadge.textContent = awaitingPassword ? "已完成" : "当前步骤";
  dom.stepPhoneBody.hidden = !awaitingSms;
  dom.stepPhoneCollapsed.hidden = !awaitingPassword;
  dom.collapsedPhoneMask.textContent = account.phoneMasked || "手机号已提交";
  dom.collapsedPhoneMeta.textContent = "图形验证码已通过，短信随机密码已发出。";

  dom.stepPassword.dataset.state = awaitingPassword ? "active" : "locked";
  dom.stepPassword.classList.toggle("is-locked", !awaitingPassword);
  dom.stepPasswordBadge.textContent = awaitingPassword ? "当前步骤" : "等待上一步";
  dom.smsSummary.hidden = !awaitingPassword;
  dom.smsSummaryPhone.textContent = account.phoneMasked || "已绑定手机号";
  dom.smsSummaryMeta.textContent = account.smsSentAt
    ? `已于 ${formatTime(account.smsSentAt)} 发送，请查看手机短信中的 6 位随机密码。`
    : "请查看手机短信中的 6 位随机密码。";

  dom.phoneInput.value = state.form.phone;
  dom.captchaInput.value = state.form.captcha;
  if (awaitingPassword) {
    dom.passwordInput.value = "";
  }
  updatePasswordCounter();
  renderCaptcha();
  dom.isolationFingerprint.textContent = account.tokenFingerprint
    ? `•••• ${account.tokenFingerprint}`
    : "尚未建立";
}

function renderSuccessStage(account) {
  dom.doneTime.textContent = formatTime(account.loggedInAt);
  dom.doneFingerprint.textContent = account.tokenFingerprint ? `•••• ${account.tokenFingerprint}` : "—";
  dom.isolationFingerprint.textContent = account.tokenFingerprint
    ? `•••• ${account.tokenFingerprint}`
    : "尚未建立";
}

function serviceDateText(date, fallback) {
  return date || fallback || "—";
}

function buildServiceTab(key, label, count, active) {
  const button = document.createElement("button");
  button.type = "button";
  button.className = "service-tab";
  button.disabled = Boolean(state.busy);
  button.setAttribute("role", "tab");
  button.setAttribute("aria-selected", active ? "true" : "false");
  button.dataset.category = key;
  const labelNode = document.createElement("span");
  labelNode.textContent = label;
  const countNode = document.createElement("span");
  countNode.className = "service-tab-count";
  countNode.textContent = String(count);
  button.append(labelNode, countNode);
  button.addEventListener("click", () => {
    if (state.busy || state.servicesCategory === key) return;
    state.servicesCategory = key;
    renderServices();
  });
  return button;
}

function buildServiceItem(item) {
  const article = document.createElement("article");
  article.className = "service-item";

  const number = document.createElement("span");
  number.className = "service-no";
  number.setAttribute("aria-hidden", "true");
  number.textContent = String(item.index).padStart(2, "0");

  const body = document.createElement("div");
  body.className = "service-item-body";
  const name = document.createElement("div");
  name.className = "service-name";
  name.textContent = item.name;
  const meta = document.createElement("div");
  meta.className = "service-meta";

  const appendMeta = (labelText, value, extraClass = "") => {
    if (!value) return;
    const span = document.createElement("span");
    if (extraClass) span.className = extraClass;
    const label = document.createElement("b");
    label.textContent = labelText;
    span.append(label, document.createTextNode(value));
    meta.append(span);
  };

  const effective = serviceDateText(item.effectiveDate, item.effectiveText);
  if (effective && effective !== "—") appendMeta("生效", effective);
  const expiry = serviceDateText(item.expiryDate, item.expiryText);
  if (expiry && expiry !== "—") {
    appendMeta("失效", expiry);
  } else if (item.expiryUnavailable) {
    appendMeta("失效", "官方未提供", "service-missing");
  }
  appendMeta("订购", item.orderDate || item.orderText || "");
  appendMeta("状态", item.state);
  appendMeta("资费", item.fee, "service-fee");
  appendMeta("提供商", item.supplier);
  appendMeta("计费方式", item.billingType);

  body.append(name, meta);
  if (item.remark) {
    const details = document.createElement("details");
    details.className = "service-remark";
    const summary = document.createElement("summary");
    summary.textContent = "业务说明";
    const text = document.createElement("p");
    text.textContent = item.remark;
    details.append(summary, text);
    body.append(details);
  }
  if (item.canUnsubscribe) {
    const action = document.createElement("button");
    action.type = "button";
    action.className = "service-unsubscribe-btn";
    action.textContent = "退订";
    action.setAttribute("aria-label", `退订 ${item.name}`);
    action.disabled = Boolean(state.busy) || state.unsubscribeBlocked;
    action.title = state.unsubscribeBlocked
      ? "上次退订结果不明确，请先点击“重新查询”核对业务状态"
      : state.busy
        ? "当前有操作正在进行"
        : "按官方页面流程退订，提交前会再次确认";
    action.addEventListener("click", () => openUnsubscribeDialog(item));
    article.append(number, body, action);
  } else {
    article.append(number, body);
  }
  return article;
}

function openUnsubscribeDialog(item) {
  if (state.busy || state.unsubscribeBlocked) return;
  const account = selectedAccount();
  if (!account || account.status !== "logged_in") return;
  state.pendingUnsubscribe = { accountId: account.id, item };
  dom.unsubscribeTargetName.textContent = item.name;
  dom.unsubscribeTargetFee.textContent = item.fee || "—";
  dom.unsubscribeTargetEffective.textContent =
    item.effectiveDate || item.effectiveText || "—";
  dom.unsubscribeDialogError.hidden = true;
  dom.unsubscribeDialogError.textContent = "";
  dom.unsubscribeDialog.showModal();
  window.setTimeout(() => dom.unsubscribeCancelBtn.focus(), 30);
}

function closeUnsubscribeDialog() {
  if (dom.unsubscribeDialog.open) dom.unsubscribeDialog.close();
  state.pendingUnsubscribe = null;
}

async function confirmUnsubscribe() {
  if (state.busy) return;
  const pending = state.pendingUnsubscribe;
  const account = selectedAccount();
  if (
    !pending ||
    !account ||
    account.id !== pending.accountId ||
    account.status !== "logged_in"
  ) {
    closeUnsubscribeDialog();
    return;
  }

  const accountId = account.id;
  const item = pending.item;
  state.pendingUnsubscribe = null;
  if (dom.unsubscribeDialog.open) dom.unsubscribeDialog.close();
  state.unsubscribeBlocked = false;
  state.servicesAction = {
    tone: "pending",
    text: `正在通过官方页面提交“${item.name}”的退订请求，请稍候…`,
  };
  setBusy("unsubscribe", accountId);
  renderServices();

  try {
    const result = await api(`/api/accounts/${accountId}/ordered-services/unsubscribe`, {
      method: "POST",
      body: {
        name: item.name,
        fee: item.fee ?? null,
        effectiveDate: item.effectiveDate ?? null,
        effectiveText: item.effectiveText ?? null,
      },
    });
    if (state.selectedId === accountId) {
      replaceAccount(result.account);
      state.unsubscribeBlocked = false;
      if (result.services) {
        state.services.set(accountId, {
          status: "ready",
          data: result.services,
          error: null,
        });
        state.servicesAction = {
          tone: "success",
          text: `官方已确认退订：${item.name}。列表已刷新。`,
        };
        showToast(`已退订：${item.name}`, "success");
      } else {
        state.services.set(accountId, { status: "empty", data: null, error: null });
        clearServicesSearch();
        state.servicesAction = {
          tone: "success",
          text: `官方已确认退订：${item.name}。最新列表尚未刷新，请点击“查询已订业务”。`,
        };
        showToast("官方已确认退订，请点击“查询已订业务”刷新列表。", "success");
      }
    }
  } catch (error) {
    if (state.selectedId === accountId) {
      if (error.code === "LOGIN_REQUIRED") {
        state.services.delete(accountId);
        state.servicesAction = null;
        state.unsubscribeBlocked = false;
        clearServicesSearch();
        await syncAccountsFromServer();
        showToast(error.message || "登录已过期，请重新登录。", "error");
      } else {
        state.servicesAction = { tone: "error", text: error.message };
        if (error.code === "UNSUBSCRIBE_RESULT_UNKNOWN") state.unsubscribeBlocked = true;
        showToast(error.message, "error");
      }
    }
  } finally {
    setBusy(null);
    if (state.selectedId === accountId) render();
  }
}

function clearServicesSearch({ focus = false } = {}) {
  state.servicesQuery = "";
  dom.servicesSearchInput.value = "";
  dom.clearServicesSearchBtn.hidden = true;
  if (focus) dom.servicesSearchInput.focus();
}

function serviceMatchesSearch(item, tokens) {
  const haystack = [
    item.name,
    item.fee,
    item.supplier,
    item.billingType,
    item.state,
    item.effectiveDate,
    item.effectiveText,
    item.expiryDate,
    item.expiryText,
    item.orderDate,
    item.orderText,
    item.remark,
    item.expiryUnavailable ? "官方未提供" : "",
  ]
    .filter((value) => value !== null && value !== undefined && value !== "")
    .join(" ")
    .toLowerCase();
  return tokens.every((token) => haystack.includes(token));
}

function buildServiceGroup(category, items) {
  const group = document.createElement("section");
  group.className = "services-group";
  const head = document.createElement("div");
  head.className = "services-group-head";
  const title = document.createElement("h3");
  title.textContent = category.name;
  const count = document.createElement("span");
  count.className = "services-group-count";
  count.textContent = `${items.length} 项`;
  const line = document.createElement("span");
  line.className = "services-group-line";
  line.setAttribute("aria-hidden", "true");
  head.append(title, count, line);

  const grid = document.createElement("div");
  grid.className = "services-grid";
  if (items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "services-summary";
    empty.textContent = "这个栏目暂无已订业务。";
    grid.append(empty);
  } else {
    grid.append(...items.map((item) => buildServiceItem(item)));
  }
  group.append(head, grid);
  return group;
}

function renderServices() {
  const account = selectedAccount();
  const visible =
    Boolean(account) &&
    account.status === "logged_in" &&
    state.busy?.action !== "start";
  dom.servicesPanel.hidden = !visible;
  if (!visible) return;

  const notice = state.servicesAction;
  dom.servicesNotice.hidden = !notice;
  if (notice) {
    dom.servicesNotice.className = `services-notice is-${notice.tone || "info"}`;
    dom.servicesNoticeText.textContent = notice.text;
  }

  const entry = state.services.get(account.id);
  const loading = entry?.status === "loading";
  const error = entry?.status === "error";
  const ready = entry?.status === "ready" && Boolean(entry.data);

  // 每次重建前先收起所有状态区域，下面按当前快照状态只打开需要的一个。
  dom.servicesLoading.hidden = true;
  dom.servicesError.hidden = true;
  dom.servicesTabs.hidden = true;
  dom.servicesContent.hidden = true;
  dom.servicesEmpty.hidden = true;
  dom.servicesSearchWrap.hidden = true;
  dom.servicesTabs.replaceChildren();
  dom.servicesContent.replaceChildren();

  // 没有可展示的完整快照时，搜索词没有作用对象，不应被悄悄保留到下次查询。
  if (!ready && state.servicesQuery) clearServicesSearch();
  if (dom.servicesSearchInput.value !== state.servicesQuery) {
    dom.servicesSearchInput.value = state.servicesQuery;
  }
  dom.clearServicesSearchBtn.hidden = !state.servicesQuery;

  if (loading) {
    const checkingOfficial = state.busy?.action === "services";
    dom.servicesLoading.hidden = false;
    dom.servicesLoadingTitle.textContent = checkingOfficial
      ? "正在查询官方已订业务"
      : "正在读取业务快照";
    dom.servicesLoadingText.textContent = checkingOfficial
      ? "正在通过该账号的独立会话读取官方“业务查询”页面，通常需要几秒钟。"
      : "正在读取这个账号在本机加密保存的快照，不会访问官方页面。";
    dom.servicesSummary.textContent = checkingOfficial
      ? "正在查询官方已订业务，请稍候…"
      : "正在读取业务快照…";
    return;
  }
  if (error) {
    dom.servicesError.hidden = false;
    dom.servicesErrorText.textContent = entry.error || "请稍后重试。";
    dom.servicesSummary.textContent = "暂时没有读到已订业务。";
    return;
  }
  if (!ready) {
    dom.servicesEmpty.hidden = false;
    dom.servicesEmptyTitle.textContent = "还没有查询业务快照";
    dom.servicesEmptyText.textContent =
      "点击“查询已订业务”从官方页面读取一次。之后刷新页面或切换账号都会直接显示快照。";
    dom.servicesSummary.textContent = "还没有查询业务快照";
    return;
  }

  const data = entry.data;
  const categorySummary = data.categories
    .map((category) => `${category.name} ${category.count}`)
    .join(" · ");
  const fetchedAt = formatTime(data.fetchedAt);
  if (data.totalCount === 0) {
    if (state.servicesQuery) clearServicesSearch();
    dom.servicesSummary.textContent = `共 0 项 · ${categorySummary} · 快照更新于 ${fetchedAt}`;
    dom.servicesEmpty.hidden = false;
    dom.servicesEmptyTitle.textContent = "没有查到已订业务";
    dom.servicesEmptyText.textContent =
      "官方页面返回的三个栏目目前都是空的。可稍后点击“重新查询”再次获取。";
    return;
  }

  dom.servicesSearchWrap.hidden = false;
  const rawQuery = state.servicesQuery.trim();
  const tokens = rawQuery.toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length > 0) {
    const matchedGroups = [];
    let matchCount = 0;
    for (const category of data.categories) {
      const items = category.items.filter((item) => serviceMatchesSearch(item, tokens));
      if (items.length === 0) continue;
      matchCount += items.length;
      matchedGroups.push(buildServiceGroup(category, items));
    }
    dom.servicesSummary.textContent = `共 ${data.totalCount} 项 · 搜索“${rawQuery}”匹配 ${matchCount} 项 · 快照更新于 ${fetchedAt}`;
    if (matchCount === 0) {
      dom.servicesEmpty.hidden = false;
      dom.servicesEmptyTitle.textContent = "没有找到匹配业务";
      dom.servicesEmptyText.textContent = `没有找到与“${rawQuery}”匹配的业务，请尝试其他关键词。`;
      return;
    }
    dom.servicesContent.replaceChildren(...matchedGroups);
    dom.servicesContent.hidden = false;
    return;
  }

  dom.servicesSummary.textContent = `共 ${data.totalCount} 项 · ${categorySummary} · 快照更新于 ${fetchedAt}`;
  const categoryKeys = new Set(data.categories.map((category) => category.key));
  if (state.servicesCategory !== "all" && !categoryKeys.has(state.servicesCategory)) {
    state.servicesCategory = "all";
  }

  const tabs = [buildServiceTab("all", "全部", data.totalCount, state.servicesCategory === "all")];
  for (const category of data.categories) {
    tabs.push(
      buildServiceTab(
        category.key,
        category.name,
        category.count,
        state.servicesCategory === category.key,
      ),
    );
  }
  dom.servicesTabs.replaceChildren(...tabs);
  dom.servicesTabs.hidden = false;

  const groups = [];
  for (const category of data.categories) {
    if (state.servicesCategory !== "all" && state.servicesCategory !== category.key) continue;
    groups.push(buildServiceGroup(category, category.items));
  }
  dom.servicesContent.replaceChildren(...groups);
  dom.servicesContent.hidden = false;
}

async function loadServices() {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account || account.status !== "logged_in") return;
  const accountId = account.id;
  const existing = state.services.get(accountId);
  if (existing?.status === "loading") return;
  const hadReady = existing?.status === "ready" && Boolean(existing.data);

  // 已有快照时保留旧列表，查询期间继续展示；没有快照才进入加载状态。
  if (!hadReady) {
    state.services.set(accountId, { status: "loading", data: null, error: null });
  }
  state.servicesAction = { tone: "pending", text: "正在查询已订业务，请稍候…" };
  setBusy("services", accountId);
  renderServices();
  try {
    const result = await api(`/api/accounts/${accountId}/ordered-services`);
    if (state.selectedId !== accountId) return;
    replaceAccount(result.account);
    if (result.services) {
      state.services.set(accountId, {
        status: "ready",
        data: result.services,
        error: null,
      });
      state.servicesAction = null;
      state.unsubscribeBlocked = false;
    } else {
      state.services.set(accountId, { status: "empty", data: null, error: null });
      state.servicesAction = {
        tone: "info",
        text: "本次查询没有返回业务列表，请稍后重新查询。",
      };
    }
  } catch (error) {
    if (state.selectedId !== accountId) return;
    if (error.code === "LOGIN_REQUIRED") {
      state.services.delete(accountId);
      state.servicesAction = null;
      state.unsubscribeBlocked = false;
      clearServicesSearch();
      await syncAccountsFromServer();
      showToast(error.message || "登录已过期，请重新登录。", "error");
    } else {
      state.servicesAction = { tone: "error", text: error.message };
      // 已有可展示的快照时不把它改成错误态，继续显示上次列表并明确提示刷新失败。
      if (!hadReady) {
        state.services.set(accountId, {
          status: "error",
          data: null,
          error: error.message,
        });
      }
      showToast(error.message, "error");
    }
  } finally {
    setBusy(null);
    if (state.selectedId === accountId) render();
  }
}

async function renewSession() {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account || account.status !== "logged_in") return;
  const accountId = account.id;
  state.servicesAction = {
    tone: "pending",
    text: "正在续签会话并刷新已订业务，请稍候…",
  };
  setBusy("renew", accountId);
  renderServices();
  try {
    const result = await api(`/api/accounts/${accountId}/refresh`, {
      method: "POST",
      body: {},
    });
    if (state.selectedId !== accountId) return;
    replaceAccount(result.account);
    state.services.set(
      accountId,
      result.services
        ? { status: "ready", data: result.services, error: null }
        : { status: "empty", data: null, error: null },
    );
    state.unsubscribeBlocked = false;
    const expiresAt =
      result.renewal?.tokenExpiresAt || result.account?.tokenExpiresAt || null;
    state.servicesAction = {
      tone: "success",
      text: `会话已续签，已订业务已刷新${
        expiresAt ? `。登录凭证有效至 ${formatTime(expiresAt)}` : ""
      }。`,
    };
    showToast("会话已续签，已订业务已刷新。", "success");
  } catch (error) {
    if (state.selectedId !== accountId) return;
    if (error.code === "LOGIN_REQUIRED") {
      state.services.delete(accountId);
      state.servicesAction = null;
      state.unsubscribeBlocked = false;
      clearServicesSearch();
      await syncAccountsFromServer();
      showToast(error.message || "登录已过期，请重新登录。", "error");
    } else {
      state.servicesAction = { tone: "error", text: `刷新失败：${error.message}` };
      showToast(error.message, "error");
    }
  } finally {
    setBusy(null);
    if (state.selectedId === accountId) render();
  }
}

async function ensureServicesLoaded() {
  const account = selectedAccount();
  if (!account || account.status !== "logged_in" || state.services.has(account.id)) {
    return;
  }
  const accountId = account.id;
  const loadingEntry = { status: "loading", data: null, error: null };
  state.services.set(accountId, loadingEntry);
  if (state.selectedId === accountId) {
    renderServices();
    updateControls();
  }
  try {
    // 只读取本地加密快照；此函数绝不触发对官方的实时查询。
    const result = await api(`/api/accounts/${accountId}/ordered-services/snapshot`);
    // 期间若账号被移除、退出或重新登录，废弃本次结果，避免覆盖更新的状态。
    if (state.services.get(accountId) !== loadingEntry) return;
    const current = state.accounts.find((item) => item.id === accountId);
    if (!current || current.status !== "logged_in") {
      state.services.delete(accountId);
      return;
    }
    replaceAccount(result.account);
    state.services.set(
      accountId,
      result.services
        ? { status: "ready", data: result.services, error: null }
        : { status: "empty", data: null, error: null },
    );
    if (state.selectedId === accountId) render();
  } catch (error) {
    if (state.services.get(accountId) !== loadingEntry) return;
    if (error.code === "LOGIN_REQUIRED") {
      state.services.delete(accountId);
      if (state.selectedId === accountId) {
        state.servicesAction = null;
        state.unsubscribeBlocked = false;
        clearServicesSearch();
      }
      await syncAccountsFromServer();
      if (state.selectedId === accountId) {
        showToast(error.message || "登录已过期，请重新登录。", "error");
      }
    } else {
      state.services.set(accountId, {
        status: "error",
        data: null,
        error: error.message,
      });
      if (state.selectedId === accountId) {
        renderServices();
        updateControls();
      }
    }
  }
}

function renderStage() {
  const account = selectedAccount();
  dom.loginPanel.hidden = !account;
  if (!account) {
    dom.loginPanel.classList.remove("is-session-ready");
    dom.readyPanel.hidden = true;
    dom.startingPanel.hidden = true;
    dom.wizard.hidden = true;
    dom.successPanel.hidden = true;
    dom.flowError.hidden = true;
    return;
  }

  const starting =
    (state.busy?.action === "start" && state.busy.accountId === account.id) ||
    account.status === "starting" ||
    account.status === "sending_sms" ||
    account.status === "authenticating";
  const ready = ["idle", "logged_out", "error"].includes(account.status);
  const wizard =
    ["awaiting_sms", "awaiting_password"].includes(account.status) && !starting;
  const success = account.status === "logged_in" && !starting;

  dom.readyPanel.hidden = !ready || starting;
  dom.startingPanel.hidden = !starting;
  dom.wizard.hidden = !wizard;
  dom.successPanel.hidden = !success;
  dom.loginPanel.classList.toggle("is-session-ready", success);

  if (starting) {
    if (!dom.wizard.hidden) dom.wizard.hidden = true;
    dom.flowError.hidden = true;
  } else if (ready) {
    renderReadyStage(account);
  } else if (wizard) {
    renderWizardStage(account);
  } else if (success) {
    renderSuccessStage(account);
  }
  renderFlowError();
}

function render() {
  renderHealth();
  renderAccountList();
  renderAccountHeader();
  dom.emptyState.hidden = !state.booted || state.accounts.length > 0;
  renderStage();
  renderServices();
  updateControls();
}

function updatePasswordCounter() {
  const length = dom.passwordInput.value.replace(/\D/g, "").length;
  dom.passwordCounter.textContent = `${length} / 6`;
}

function updateControls() {
  const busy = Boolean(state.busy);
  const action = state.busy?.action;
  const account = selectedAccount();
  const status = account?.status;

  dom.addAccountBtn.disabled = busy;
  dom.emptyAddBtn.disabled = busy;
  for (const button of dom.accountList.querySelectorAll(".account-item")) {
    button.disabled = busy;
  }

  const onSmsStep = status === "awaiting_sms" && !busy;
  const onPasswordStep = status === "awaiting_password" && !busy;
  dom.phoneInput.disabled = !onSmsStep;
  dom.captchaInput.disabled = !onSmsStep;
  dom.captchaRefresh.disabled = !onSmsStep;
  dom.sendSmsBtn.disabled = !onSmsStep || !state.captcha;
  dom.sendSmsBtn.setAttribute("aria-busy", action === "send-sms" ? "true" : "false");
  dom.sendSmsLabel.textContent = action === "send-sms" ? "正在获取随机密码…" : "获取短信随机密码";
  dom.passwordInput.disabled = !onPasswordStep;
  dom.verifyBtn.disabled = !onPasswordStep;
  dom.verifyBtn.setAttribute("aria-busy", action === "verify" ? "true" : "false");
  dom.verifyLabel.textContent = action === "verify" ? "正在登录并确认会话…" : "登录并进入查询页";
  dom.restartFromPasswordBtn.disabled = busy;

  dom.startLoginBtn.disabled = busy;
  dom.removeAccountBtn.disabled = busy;
  dom.renewSessionBtn.disabled = busy || status !== "logged_in";
  dom.renewSessionBtn.setAttribute("aria-busy", action === "renew" ? "true" : "false");
  dom.renewSessionLabel.textContent = action === "renew" ? "刷新中…" : "刷新";
  dom.reloginBtn.disabled = busy;
  dom.logoutBtn.disabled = busy;
  dom.removeAccountBtnDone.disabled = busy;
  dom.restartFromErrorBtn.disabled = busy;
  const servicesEntry = account ? state.services.get(account.id) : null;
  const hasReadyServices =
    servicesEntry?.status === "ready" && Boolean(servicesEntry.data);
  dom.refreshServicesBtn.disabled =
    busy || status !== "logged_in" || servicesEntry?.status === "loading";
  dom.refreshServicesBtn.setAttribute("aria-busy", action === "services" ? "true" : "false");
  dom.refreshServicesLabel.textContent =
    action === "services" ? "正在查询…" : hasReadyServices ? "重新查询" : "查询已订业务";
  dom.retryServicesBtn.disabled = busy;

  if (dom.captchaOverlay) {
    dom.captchaOverlay.textContent = action === "captcha-refresh" ? "刷新中…" : "换一张 ↻";
  }
  dom.captchaRefresh.setAttribute("aria-busy", action === "captcha-refresh" ? "true" : "false");
  renderFlowError();
}

function setBusy(action, accountId = null) {
  state.busy = action ? { action, accountId } : null;
  updateControls();
}

function setUiError(message) {
  state.uiError = message;
  renderFlowError();
}

function replaceAndRender(account) {
  replaceAccount(account);
  render();
}

async function syncAccountsFromServer() {
  try {
    const result = await api("/api/accounts");
    state.accounts = result.accounts;
    for (const account of state.accounts) {
      if (account.status !== "logged_in") state.services.delete(account.id);
    }
    state.health = state.health
      ? { ...state.health, accountCount: state.accounts.length }
      : state.health;
    if (!state.accounts.some((account) => account.id === state.selectedId)) {
      state.selectedId = state.accounts[0]?.id || null;
      state.captcha = null;
      state.captchaAccountId = null;
      state.form = { phone: "", captcha: "" };
      state.servicesCategory = "all";
      state.servicesQuery = "";
      state.servicesAction = null;
      state.unsubscribeBlocked = false;
      if (dom.unsubscribeDialog.open) closeUnsubscribeDialog();
      rememberSelection(state.selectedId);
    }
    render();
    return true;
  } catch {
    render();
    return false;
  }
}

async function loadCaptcha({ refresh = false } = {}) {
  const account = selectedAccount();
  if (!account || account.status !== "awaiting_sms" || state.busy) return;
  const accountId = account.id;
  setBusy(refresh ? "captcha-refresh" : "captcha-load", accountId);
  try {
    const result = refresh
      ? await api(`/api/accounts/${accountId}/login/captcha`, { method: "POST", body: {} })
      : await api(`/api/accounts/${accountId}/login/captcha`);
    if (state.selectedId !== accountId) return;
    state.captcha = result.captcha?.imageBase64 || null;
    state.captchaAccountId = state.captcha ? accountId : null;
    if (refresh) state.uiError = null;
    if (result.account) replaceAccount(result.account);
  } catch (error) {
    if (state.selectedId !== accountId) return;
    state.captcha = null;
    state.captchaAccountId = null;
    if (!state.uiError) state.uiError = error.message;
    if (refresh) showToast(error.message, "error");
  } finally {
    state.busy = null;
    if (state.selectedId === accountId) render();
  }
}

async function ensureCaptcha() {
  const account = selectedAccount();
  if (
    account?.status === "awaiting_sms" &&
    (!state.captcha || state.captchaAccountId !== account.id) &&
    !state.busy
  ) {
    await loadCaptcha();
  }
}

async function selectAccount(id) {
  if (state.busy) return;
  const account = state.accounts.find((item) => item.id === id);
  if (!account) return;
  state.selectedId = id;
  rememberSelection(id);
  state.captcha = null;
  state.captchaAccountId = null;
  state.form = { phone: "", captcha: "" };
  state.uiError = null;
  state.servicesCategory = "all";
  state.servicesQuery = "";
  state.servicesAction = null;
  state.unsubscribeBlocked = false;
  dom.passwordInput.value = "";
  render();
  await ensureCaptcha();
  await ensureServicesLoaded();
}

function readAddDialogError(message) {
  dom.addError.hidden = !message;
  dom.addError.textContent = message || "";
}

function setAddSubmitting(value) {
  addSubmitting = value;
  dom.addSubmitBtn.disabled = value;
  dom.addCancelBtn.disabled = value;
  dom.addCloseBtn.disabled = value;
  dom.addPhone.disabled = value;
  dom.addSubmitLabel.textContent = value ? "正在创建账号…" : "添加并登录";
}

function openAddDialog() {
  if (state.busy) return;
  readAddDialogError("");
  dom.addDialog.showModal();
  window.setTimeout(() => dom.addPhone.focus(), 30);
}

function closeAddDialog() {
  if (addSubmitting) return;
  dom.addDialog.close();
}

async function startLoginFlow({ confirmMessage = "", initialPhone = "" } = {}) {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account) return;
  if (confirmMessage && !window.confirm(confirmMessage)) return;
  const accountId = account.id;
  const prefilledPhone = String(initialPhone).replace(/\D/g, "").slice(0, 11);
  state.services.delete(accountId);
  state.servicesCategory = "all";
  state.servicesQuery = "";
  state.servicesAction = null;
  state.unsubscribeBlocked = false;
  state.uiError = null;
  state.captcha = null;
  state.captchaAccountId = null;
  state.form = { phone: prefilledPhone, captcha: "" };
  dom.passwordInput.value = "";
  setBusy("start", accountId);
  render();
  let started = false;
  try {
    const result = await api(`/api/accounts/${accountId}/login/start`, {
      method: "POST",
      body: {},
    });
    started = true;
    if (state.selectedId !== accountId) return;
    replaceAccount(result.account);
    state.captcha = result.captcha?.imageBase64 || null;
    state.captchaAccountId = state.captcha ? accountId : null;
    state.form = { phone: prefilledPhone, captcha: "" };
  } catch (error) {
    if (state.selectedId === accountId) {
      state.uiError = error.message;
      await syncAccountsFromServer();
      showToast(error.message, "error");
    }
  } finally {
    setBusy(null);
    if (state.selectedId === accountId) {
      render();
      if (started) {
        dom.phoneInput.focus();
      }
    }
  }
}

async function removeSelectedAccount() {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account) return;
  const confirmed = window.confirm(
    `确定移除“${maskForDisplay(account)}”吗？\n\n该账号已保存的会话与 token 会一并删除，无法恢复。`,
  );
  if (!confirmed) return;
  const accountId = account.id;
  setBusy("remove", accountId);
  let removed = false;
  try {
    await api(`/api/accounts/${accountId}`, { method: "DELETE" });
    removed = true;
    state.accounts = state.accounts.filter((item) => item.id !== accountId);
    state.captcha = null;
    state.captchaAccountId = null;
    state.form = { phone: "", captcha: "" };
    state.uiError = null;
    state.services.delete(accountId);
    state.servicesCategory = "all";
    state.servicesQuery = "";
    state.servicesAction = null;
    state.unsubscribeBlocked = false;
    if (state.selectedId === accountId) {
      state.selectedId = state.accounts[0]?.id || null;
      rememberSelection(state.selectedId);
    }
    showToast(`已移除账号“${maskForDisplay(account)}”。`, "success");
  } catch (error) {
    state.uiError = error.message;
    await syncAccountsFromServer();
    showToast(error.message, "error");
  } finally {
    setBusy(null);
    render();
  }
  if (removed) {
    await ensureCaptcha();
    await ensureServicesLoaded();
  }
}

async function logoutSelected() {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account || account.status !== "logged_in") return;
  const confirmed = window.confirm(
    `退出“${maskForDisplay(account)}”的登录吗？\n\n该账号已保存的会话与 token 会被删除，账号本身仍保留在抽屉中。`,
  );
  if (!confirmed) return;
  const accountId = account.id;
  setBusy("logout", accountId);
  try {
    const result = await api(`/api/accounts/${accountId}/logout`, {
      method: "POST",
      body: {},
    });
    state.uiError = null;
    state.captcha = null;
    state.captchaAccountId = null;
    state.services.delete(accountId);
    state.servicesQuery = "";
    state.servicesAction = null;
    state.unsubscribeBlocked = false;
    replaceAccount(result.account);
    showToast("已退出登录并删除保存的会话。", "success");
  } catch (error) {
    state.uiError = error.message;
    await syncAccountsFromServer();
    showToast(error.message, "error");
  } finally {
    setBusy(null);
    render();
  }
}

async function handleSendSms() {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account || account.status !== "awaiting_sms") return;

  const phone = dom.phoneInput.value.replace(/\D/g, "").slice(0, 11);
  const captcha = dom.captchaInput.value.replace(/[^0-9A-Za-z]/g, "").slice(0, 6);
  dom.phoneInput.value = phone;
  dom.captchaInput.value = captcha;
  state.form = { phone, captcha };
  state.uiError = null;

  if (!/^1[3-9]\d{9}$/.test(phone)) {
    setUiError("请输入正确的 11 位手机号码。");
    dom.phoneInput.focus();
    return;
  }
  if (!/^[0-9A-Za-z]{1,6}$/.test(captcha)) {
    setUiError("请填写图片中的验证码；如果是算式，请填写计算结果。");
    dom.captchaInput.focus();
    return;
  }
  if (!state.captcha || state.captchaAccountId !== account.id) {
    setUiError("图形验证码尚未加载，请点击“换一张”重试。");
    return;
  }

  const accountId = account.id;
  setBusy("send-sms", accountId);
  let requested = false;
  try {
    const result = await api(`/api/accounts/${accountId}/login/send-sms`, {
      method: "POST",
      body: { phone, captcha },
    });
    requested = true;
    if (state.selectedId === accountId) {
      replaceAccount(result.account);
      state.captcha = null;
      state.captchaAccountId = null;
      state.form = { phone, captcha: "" };
      state.uiError = null;
      dom.passwordInput.value = "";
      showToast("短信随机密码已发送，请查看手机短信。", "success");
    }
  } catch (error) {
    if (state.selectedId === accountId) {
      state.uiError = error.message;
      state.captcha = null;
      state.captchaAccountId = null;
      state.form = { phone, captcha: "" };
      dom.captchaInput.value = "";
      await syncAccountsFromServer();
      showToast(error.message, "error");
    }
  } finally {
    setBusy(null);
    if (state.selectedId === accountId) {
      render();
      await ensureCaptcha();
      if (requested) dom.passwordInput.focus();
      else if (currentIsAwaitingSms()) dom.captchaInput.focus();
    }
  }
}

function currentIsAwaitingSms() {
  return selectedAccount()?.status === "awaiting_sms";
}

async function handleVerify() {
  if (state.busy) return;
  const account = selectedAccount();
  if (!account || account.status !== "awaiting_password") return;
  const password = dom.passwordInput.value.replace(/\D/g, "").slice(0, 6);
  dom.passwordInput.value = password;
  updatePasswordCounter();
  state.uiError = null;
  if (!/^\d{6}$/.test(password)) {
    setUiError("请输入短信中的 6 位数字随机密码。");
    dom.passwordInput.focus();
    return;
  }

  const accountId = account.id;
  setBusy("verify", accountId);
  let verified = false;
  try {
    const result = await api(`/api/accounts/${accountId}/login/verify`, {
      method: "POST",
      body: { password },
    });
    verified = true;
    if (state.selectedId === accountId) {
      state.uiError = null;
      dom.passwordInput.value = "";
      replaceAccount(result.account);
      showToast("登录成功，独立会话已加密保存。", "success");
    }
  } catch (error) {
    if (state.selectedId === accountId) {
      state.uiError = error.message;
      dom.passwordInput.value = "";
      updatePasswordCounter();
      await syncAccountsFromServer();
      showToast(error.message, "error");
    }
  } finally {
    setBusy(null);
    if (state.selectedId === accountId) {
      render();
      if (!verified && selectedAccount()?.status === "awaiting_password") {
        dom.passwordInput.focus();
      }
    }
  }
  if (state.selectedId === accountId && selectedAccount()?.status === "logged_in") {
    state.servicesCategory = "all";
    state.servicesQuery = "";
    state.servicesAction = null;
    state.unsubscribeBlocked = false;
    // 刚登录成功时还没有快照，立即查询一次并保存；之后刷新或切换账号只读取这份快照。
    await loadServices();
  }
}

async function loadInitial() {
  dom.bootPanel.hidden = false;
  dom.bootSpinner.hidden = false;
  dom.bootRetry.hidden = true;
  dom.bootMessage.textContent = "正在读取账号与会话…";
  dom.emptyState.hidden = true;
  dom.accountBar.hidden = true;
  dom.loginPanel.hidden = true;

  try {
    const [health, accountsResult] = await Promise.all([api("/api/health"), api("/api/accounts")]);
    state.health = health;
    state.accounts = accountsResult.accounts;
    state.services.clear();
    state.servicesCategory = "all";
    state.servicesQuery = "";
    state.servicesAction = null;
    state.unsubscribeBlocked = false;
    if (dom.unsubscribeDialog.open) closeUnsubscribeDialog();
    const stored = readStoredSelection();
    state.selectedId = state.accounts.some((account) => account.id === stored)
      ? stored
      : state.accounts[0]?.id || null;
    rememberSelection(state.selectedId);
    state.booted = true;
    dom.bootPanel.hidden = true;
    dom.emptyState.hidden = state.accounts.length > 0;
    render();
    await ensureCaptcha();
    await ensureServicesLoaded();
  } catch (error) {
    state.health = null;
    state.booted = false;
    renderHealth();
    dom.bootPanel.hidden = false;
    dom.bootSpinner.hidden = true;
    dom.bootMessage.textContent = `${error.message} 请确认后台程序仍在运行，然后重新连接。`;
    dom.bootRetry.hidden = false;
  }
}

function bindEvents() {
  dom.addAccountBtn.addEventListener("click", openAddDialog);
  dom.emptyAddBtn.addEventListener("click", openAddDialog);
  dom.addCancelBtn.addEventListener("click", closeAddDialog);
  dom.addCloseBtn.addEventListener("click", closeAddDialog);
  dom.bootRetry.addEventListener("click", () => void loadInitial());

  dom.addDialog.addEventListener("click", (event) => {
    if (event.target === dom.addDialog) closeAddDialog();
  });
  dom.addDialog.addEventListener("cancel", (event) => {
    if (addSubmitting) event.preventDefault();
  });
  dom.addDialog.addEventListener("close", () => {
    if (!addSubmitting) {
      dom.addPhone.value = "";
      readAddDialogError("");
    }
  });

  dom.addForm.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (addSubmitting) return;
    readAddDialogError("");
    const phone = dom.addPhone.value.replace(/\D/g, "").slice(0, 11);
    dom.addPhone.value = phone;
    if (!/^1[3-9]\d{9}$/.test(phone)) {
      readAddDialogError("请输入正确的 11 位手机号码。");
      dom.addPhone.focus();
      return;
    }
    setAddSubmitting(true);
    let created = null;
    try {
      const result = await api("/api/accounts", {
        method: "POST",
        body: { phone },
      });
      created = result.account;
      replaceAccount(created);
      state.selectedId = created.id;
      rememberSelection(created.id);
      state.captcha = null;
      state.captchaAccountId = null;
      state.form = { phone, captcha: "" };
      state.uiError = null;
      dom.passwordInput.value = "";
      dom.addDialog.close();
      render();
    } catch (error) {
      readAddDialogError(error.message);
    } finally {
      setAddSubmitting(false);
      if (created) dom.addPhone.value = "";
    }
    if (created) {
      await startLoginFlow({ initialPhone: phone });
    }
  });

  dom.startLoginBtn.addEventListener("click", () => void startLoginFlow());
  dom.reloginBtn.addEventListener("click", () =>
    void startLoginFlow({
      confirmMessage: "重新登录会替换当前已保存的会话与 token。确定继续吗？",
    }),
  );
  dom.restartFromErrorBtn.addEventListener("click", () =>
    void startLoginFlow({
      confirmMessage: "重新开始会作废当前图形验证码和已发送的短信随机密码。确定继续吗？",
    }),
  );
  dom.restartFromPasswordBtn.addEventListener("click", () =>
    void startLoginFlow({
      confirmMessage: "重新开始会作废已发送的短信随机密码，并回到手机号与图形验证码步骤。确定继续吗？",
    }),
  );
  dom.removeAccountBtn.addEventListener("click", () => void removeSelectedAccount());
  dom.removeAccountBtnDone.addEventListener("click", () => void removeSelectedAccount());
  dom.logoutBtn.addEventListener("click", () => void logoutSelected());
  dom.captchaRefresh.addEventListener("click", () => void loadCaptcha({ refresh: true }));
  dom.sendSmsBtn.addEventListener("click", () => void handleSendSms());
  dom.verifyBtn.addEventListener("click", () => void handleVerify());
  dom.refreshServicesBtn.addEventListener("click", () => void loadServices());
  dom.retryServicesBtn.addEventListener("click", () => void loadServices());
  dom.renewSessionBtn.addEventListener("click", () => void renewSession());
  dom.servicesSearchInput.addEventListener("input", () => {
    state.servicesQuery = dom.servicesSearchInput.value;
    renderServices();
  });
  dom.clearServicesSearchBtn.addEventListener("click", () => {
    clearServicesSearch();
    renderServices();
    dom.servicesSearchInput.focus();
  });
  dom.unsubscribeConfirmBtn.addEventListener("click", () => void confirmUnsubscribe());
  dom.unsubscribeCancelBtn.addEventListener("click", closeUnsubscribeDialog);
  dom.unsubscribeCloseBtn.addEventListener("click", closeUnsubscribeDialog);
  dom.unsubscribeDialog.addEventListener("click", (event) => {
    if (event.target === dom.unsubscribeDialog) closeUnsubscribeDialog();
  });
  dom.unsubscribeDialog.addEventListener("close", () => {
    state.pendingUnsubscribe = null;
    dom.unsubscribeDialogError.hidden = true;
  });

  dom.addPhone.addEventListener("input", () => {
    const value = dom.addPhone.value.replace(/\D/g, "").slice(0, 11);
    if (dom.addPhone.value !== value) dom.addPhone.value = value;
  });
  dom.phoneInput.addEventListener("input", () => {
    const value = dom.phoneInput.value.replace(/\D/g, "").slice(0, 11);
    if (dom.phoneInput.value !== value) dom.phoneInput.value = value;
    state.form.phone = value;
  });
  dom.captchaInput.addEventListener("input", () => {
    const value = dom.captchaInput.value.replace(/[^0-9A-Za-z]/g, "").slice(0, 6);
    if (dom.captchaInput.value !== value) dom.captchaInput.value = value;
    state.form.captcha = value;
  });
  dom.passwordInput.addEventListener("input", () => {
    const value = dom.passwordInput.value.replace(/\D/g, "").slice(0, 6);
    if (dom.passwordInput.value !== value) dom.passwordInput.value = value;
    updatePasswordCounter();
  });

  dom.phoneInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      dom.captchaInput.focus();
    }
  });
  dom.captchaInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void handleSendSms();
    }
  });
  dom.passwordInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") {
      event.preventDefault();
      void handleVerify();
    }
  });
}

bindEvents();
void loadInitial();
