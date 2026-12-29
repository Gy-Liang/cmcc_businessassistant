export const ORDERED_SERVICE_CATEGORIES = [
  { key: "basic", name: "基础功能" },
  { key: "plan", name: "套餐" },
  { key: "addon", name: "增值业务" },
];

function pad2(value) {
  return String(value).padStart(2, "0");
}

export function cleanServiceName(raw) {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^\d+\s*[.．、]\s*/, "")
    .replace(/\[策划\]/g, "")
    .trim();
}

export function normalizeServiceDate(raw) {
  const value = String(raw ?? "")
    .replace(/^(生效时间|失效时间|订购时间)[:：]\s*/, "")
    .trim();
  if (!value) return null;
  const match = value.match(/(\d{4})\s*[年./\-]\s*(\d{1,2})\s*[月./\-]\s*(\d{1,2})/);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[1]}-${pad2(month)}-${pad2(day)}`;
}

function parseSectionItems(section, category) {
  const items = Array.isArray(section?.items) ? section.items : [];
  return items.map((item, index) => {
    const left = String(item?.left ?? "").trim();
    const right = String(item?.right ?? "").trim();
    const effectiveRaw = left.replace(/^(生效时间|订购时间)[:：]\s*/, "").trim();
    const effectiveDate = normalizeServiceDate(effectiveRaw);
    const hasExpiryLabel = /^失效时间[:：]/.test(right);
    const expiryRaw = hasExpiryLabel ? right.replace(/^失效时间[:：]\s*/, "").trim() : "";
    const expiryDate = hasExpiryLabel ? normalizeServiceDate(expiryRaw) : null;
    const feeMatch = right.match(/^资费[:：]\s*(.+)$/);
    return {
      index: index + 1,
      name: cleanServiceName(item?.name) || "未命名业务",
      effectiveDate,
      effectiveText: effectiveDate ? null : effectiveRaw || null,
      expiryDate,
      expiryText: hasExpiryLabel && !expiryDate ? expiryRaw || null : null,
      expiryUnavailable: category?.key === "addon" && !expiryRaw,
      orderDate: null,
      orderText: null,
      state: null,
      fee: feeMatch ? feeMatch[1].trim() || null : null,
      canUnsubscribe: Boolean(item?.canUnsubscribe),
      supplier: null,
      billingType: null,
      remark: null,
    };
  });
}

/**
 * 把官方页面三个列表渲染后的内容规整为只读业务数据。
 * 栏目顺序固定为“基础功能 / 套餐 / 增值业务”，与官方页面三块列表顺序一致。
 */
export function parseOrderedServicePayload(payload) {
  if (!payload || !Array.isArray(payload.sections)) {
    throw new Error("官方页面缺少已订业务列表。");
  }
  const categories = ORDERED_SERVICE_CATEGORIES.map((category, index) => {
    const section = payload.sections[index];
    if (!section) throw new Error(`官方页面缺少“${category.name}”栏目。`);
    if (section.label && section.label !== category.name) {
      throw new Error(`官方页面栏目顺序发生变化：期望“${category.name}”，实际为“${section.label}”。`);
    }
    const items = parseSectionItems(section, category);
    return {
      key: category.key,
      name: category.name,
      count: items.length,
      items,
    };
  });
  return {
    title: String(payload.title || "业务查询").trim(),
    sourceUrl: String(payload.sourceUrl || ""),
    phoneMasked: String(payload.phoneMasked || ""),
    fetchedAt: new Date().toISOString(),
    totalCount: categories.reduce((total, category) => total + category.count, 0),
    categories,
  };
}

function parseRawDate(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return { date: null, text: null };
  const date = normalizeServiceDate(text);
  return { date, text: date ? null : text };
}

function formatFeeDescription(...candidates) {
  for (const candidate of candidates) {
    const text = String(candidate ?? "").trim();
    if (text) return /^[￥¥]/.test(text) ? text : `￥${text}`;
  }
  return null;
}

/**
 * 使用官方业务接口返回的完整数据，弥补旧版页面 DOM 只展示缩短资费、
 * 隐藏 2099 年失效时间等问题。增值业务接口没有失效时间字段，标记为“官方未提供”。
 */
export function parseOrderedServiceApiData(apiData, domSections = null) {
  const basicList = apiData?.ywztShowList;
  const planList = apiData?.tcShowList;
  const addonList = apiData?.mwywList;
  if (!Array.isArray(basicList) || !Array.isArray(planList) || !Array.isArray(addonList)) {
    throw new Error("官方业务接口缺少已订业务列表。");
  }
  const domAddonItems = Array.isArray(domSections) ? domSections[2]?.items : null;
  if (domSections) {
    if (!Array.isArray(domAddonItems) || domAddonItems.length !== addonList.length) {
      throw new Error("官方业务接口与页面渲染的增值业务数量不一致。");
    }
    for (let index = 0; index < addonList.length; index += 1) {
      if (
        cleanServiceName(domAddonItems[index]?.name) !==
        cleanServiceName(addonList[index]?.ywName)
      ) {
        throw new Error("官方业务接口与页面渲染的业务顺序不一致。");
      }
    }
  }

  const basicItems = basicList.map((item, index) => {
    const effective = parseRawDate(item?.effectBeginTime);
    const expiry = parseRawDate(item?.effectEndTime);
    const order = parseRawDate(item?.openTime);
    return {
      index: index + 1,
      name: cleanServiceName(item?.busiName) || "未命名业务",
      effectiveDate: effective.date,
      effectiveText: effective.text,
      expiryDate: expiry.date,
      expiryText: expiry.text,
      expiryUnavailable: false,
      orderDate: order.date,
      orderText: order.text,
      state: String(item?.busiState ?? "").trim() || null,
      fee: null,
      canUnsubscribe: false,
      supplier: null,
      billingType: null,
      remark: null,
    };
  });

  const planItems = planList.map((item, index) => {
    const effective = parseRawDate(item?.effectiveDate);
    const expiry = parseRawDate(item?.expireDate);
    return {
      index: index + 1,
      name: cleanServiceName(item?.offerName) || "未命名业务",
      effectiveDate: effective.date,
      effectiveText: effective.text,
      expiryDate: expiry.date,
      expiryText: expiry.text,
      expiryUnavailable: false,
      orderDate: null,
      orderText: null,
      state: null,
      fee: null,
      canUnsubscribe: false,
      supplier: null,
      billingType: null,
      remark: String(item?.offerRemark ?? "").trim() || null,
    };
  });

  const addonItems = addonList.map((item, index) => {
    const effective = parseRawDate(item?.dgDate);
    const expiry = parseRawDate(
      item?.expireDate ?? item?.expiryDate ?? item?.invalidDate ?? item?.effectEndTime,
    );
    return {
      index: index + 1,
      name: cleanServiceName(item?.ywName) || "未命名业务",
      effectiveDate: effective.date,
      effectiveText: effective.text,
      expiryDate: expiry.date,
      expiryText: expiry.text,
      expiryUnavailable: !expiry.date && !expiry.text,
      orderDate: null,
      orderText: null,
      state: null,
      fee: formatFeeDescription(item?.ywms, item?.fy),
      canUnsubscribe: Boolean(domAddonItems?.[index]?.canUnsubscribe),
      supplier: String(item?.tgs ?? "").trim() || null,
      billingType: String(item?.jfType ?? "").trim() || null,
      remark: null,
    };
  });

  const categories = [
    { key: "basic", name: "基础功能", items: basicItems },
    { key: "plan", name: "套餐", items: planItems },
    { key: "addon", name: "增值业务", items: addonItems },
  ].map((category) => ({ ...category, count: category.items.length }));

  return {
    title: "业务查询",
    sourceUrl: "",
    phoneMasked: "",
    fetchedAt: new Date().toISOString(),
    totalCount: categories.reduce((total, category) => total + category.count, 0),
    categories,
  };
}

export function normalizeUnsubscribeTarget(raw) {
  const name = cleanServiceName(raw?.name);
  if (!name) throw new Error("缺少要退订的业务名称。");
  const effectiveDate = raw?.effectiveDate
    ? String(raw.effectiveDate).trim() || null
    : null;
  return {
    name,
    fee: raw?.fee ? String(raw.fee).trim() || null : null,
    effectiveDate,
    effectiveText: effectiveDate
      ? null
      : raw?.effectiveText
        ? String(raw.effectiveText).trim() || null
        : null,
  };
}

function isSameUnsubscribeTarget(item, target) {
  if (!item.canUnsubscribe || item.name !== target.name) return false;
  if ((item.fee || null) !== (target.fee || null)) return false;
  if (target.effectiveDate) return item.effectiveDate === target.effectiveDate;
  return item.effectiveDate === null && (item.effectiveText || null) === (target.effectiveText || null);
}

/**
 * 只允许匹配官方页面上确实显示“退订”按钮的增值业务。
 * 使用名称、资费与生效日期联合匹配，避免官方列表顺序变动导致退错业务。
 */
export function findUnsubscribeCandidate(services, rawTarget) {
  const target = normalizeUnsubscribeTarget(rawTarget);
  const addon = services?.categories?.find((category) => category.name === "增值业务");
  if (!addon) return { status: "missing-category", target };
  const matches = addon.items.filter((item) => isSameUnsubscribeTarget(item, target));
  if (matches.length === 0) return { status: "not-found", target };
  if (matches.length > 1) return { status: "ambiguous", target, count: matches.length };
  return { status: "ok", target, item: matches[0] };
}
