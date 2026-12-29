import { PublicError } from "./errors.mjs";

export function normalizePhone(raw) {
  const phone = String(raw ?? "").replace(/[\s-]/g, "");
  if (!/^1[3-9]\d{9}$/.test(phone)) {
    throw new PublicError("请输入正确的 11 位手机号码。", {
      code: "INVALID_PHONE",
      status: 400,
    });
  }
  return phone;
}

export function maskPhone(phone) {
  const value = String(phone ?? "");
  return value.length === 11 ? `${value.slice(0, 3)}****${value.slice(-4)}` : "";
}

export function validateCaptcha(raw) {
  const value = String(raw ?? "").trim();
  if (!/^[0-9A-Za-z]{1,6}$/.test(value)) {
    throw new PublicError("请填写图片中的验证码；如果是算式，请填写计算结果。", {
      code: "INVALID_CAPTCHA",
      status: 400,
    });
  }
  return value;
}

export function validateRandomPassword(raw) {
  const value = String(raw ?? "").trim();
  if (!/^\d{6}$/.test(value)) {
    throw new PublicError("请输入短信中的 6 位数字随机密码。", {
      code: "INVALID_RANDOM_PASSWORD",
      status: 400,
    });
  }
  return value;
}

export function normalizeLabel(raw, fallback) {
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    return fallback;
  }
  const value = String(raw)
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 24);
  return value || fallback;
}
