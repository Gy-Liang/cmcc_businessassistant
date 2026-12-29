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
  if (!value || value.includes("2099年")) return null;
  const match = value.match(/(\d{4})\s*[年./\-]\s*(\d{1,2})\s*[月./\-]\s*(\d{1,2})/);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${match[1]}-${pad2(month)}-${pad2(day)}`;
}

function parseSectionItems(section) {
  const items = Array.isArray(section?.items) ? section.items : [];
  return items.map((item, index) => {
    const left = String(item?.left ?? "").trim();
    const right = String(item?.right ?? "").trim();
    const effectiveRaw = left.replace(/^(生效时间|订购时间)[:：]\s*/, "").trim();
    const effectiveDate = normalizeServiceDate(effectiveRaw);
    const hasExpiryLabel = /^失效时间[:：]/.test(right);
    const expiryRaw = hasExpiryLabel ? right.replace(/^失效时间[:：]\s*/, "").trim() : "";
    const expiryHidden = !expiryRaw || expiryRaw.includes("2099年");
    const expiryDate = expiryHidden ? null : normalizeServiceDate(expiryRaw);
    const feeMatch = right.match(/^资费[:：]\s*(.+)$/);
    return {
      index: index + 1,
      name: cleanServiceName(item?.name) || "未命名业务",
      effectiveDate,
      effectiveText: effectiveDate ? null : effectiveRaw || null,
      expiryDate,
      expiryText: expiryHidden ? null : expiryRaw || null,
      fee: feeMatch ? feeMatch[1].trim() || null : null,
      canUnsubscribe: Boolean(item?.canUnsubscribe),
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
    const items = parseSectionItems(section);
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
