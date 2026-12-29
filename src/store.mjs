import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

const KEY_BYTES = 32;
const IV_BYTES = 12;

async function readFileIfExists(file) {
  try {
    return await fs.readFile(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

export class SecretBox {
  constructor(key) {
    if (!Buffer.isBuffer(key) || key.length !== KEY_BYTES) {
      throw new Error("加密密钥格式不正确。");
    }
    this.key = key;
  }

  static async open(dataDir) {
    await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
    const keyFile = path.join(dataDir, ".data-key");
    let raw = await readFileIfExists(keyFile);
    if (!raw) {
      const key = crypto.randomBytes(KEY_BYTES);
      await fs.writeFile(keyFile, key.toString("base64"), { mode: 0o600, flag: "wx" });
      raw = Buffer.from(key.toString("base64"), "utf8");
    }
    const key = Buffer.from(raw.toString("utf8").trim(), "base64");
    if (key.length !== KEY_BYTES) {
      throw new Error(`会话密钥文件损坏：${keyFile}`);
    }
    try {
      await fs.chmod(keyFile, 0o600);
    } catch {
      // Windows 上 chmod 可能只设置只读位，实际访问控制由用户目录 ACL 提供。
    }
    return new SecretBox(key);
  }

  encrypt(value) {
    const iv = crypto.randomBytes(IV_BYTES);
    const cipher = crypto.createCipheriv("aes-256-gcm", this.key, iv);
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(value), "utf8"),
      cipher.final(),
    ]);
    return {
      v: 1,
      alg: "aes-256-gcm",
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: ciphertext.toString("base64"),
    };
  }

  decrypt(box) {
    if (!box || box.v !== 1 || box.alg !== "aes-256-gcm") {
      throw new Error("会话密文格式不受支持。");
    }
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      this.key,
      Buffer.from(box.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(box.tag, "base64"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(box.data, "base64")),
      decipher.final(),
    ]);
    return JSON.parse(plaintext.toString("utf8"));
  }
}

export class AccountStore {
  constructor({ dataDir, box }) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, "accounts.enc.json");
    this.box = box;
  }

  async load() {
    const raw = await readFileIfExists(this.file);
    if (!raw) return [];
    let parsed;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch (error) {
      throw new Error(`账号数据文件损坏，未做任何覆盖：${this.file}（${error.message}）`);
    }
    if (parsed?.version !== 1 || !Array.isArray(parsed.accounts)) {
      throw new Error(`账号数据文件版本不受支持：${this.file}`);
    }
    return parsed.accounts.map((row) => {
      let sessionSnapshot = null;
      let servicesSnapshot = null;
      if (row.sessionEnc) {
        try {
          sessionSnapshot = this.box.decrypt(row.sessionEnc);
        } catch {
          throw new Error(`账号会话密文校验失败：${row.id}`);
        }
      }
      if (row.servicesEnc) {
        try {
          servicesSnapshot = this.box.decrypt(row.servicesEnc);
        } catch {
          throw new Error(`账号业务快照密文校验失败：${row.id}`);
        }
      }
      const { sessionEnc: _sessionEnc, servicesEnc: _servicesEnc, ...meta } = row;
      return { ...meta, sessionSnapshot, servicesSnapshot };
    });
  }

  async save(accounts) {
    await fs.mkdir(this.dataDir, { recursive: true, mode: 0o700 });
    const payload = {
      version: 1,
      savedAt: new Date().toISOString(),
      accounts: accounts.map((account) => {
        const {
          runtime,
          sessionSnapshot,
          servicesSnapshot,
          captchaImage,
          lastCaptchaAt,
          ...meta
        } = account;
        return {
          ...meta,
          sessionEnc: sessionSnapshot ? this.box.encrypt(sessionSnapshot) : null,
          servicesEnc: servicesSnapshot ? this.box.encrypt(servicesSnapshot) : null,
        };
      }),
    };
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    await fs.writeFile(temp, JSON.stringify(payload, null, 2), { mode: 0o600 });
    await fs.rename(temp, this.file);
    try {
      await fs.chmod(this.file, 0o600);
    } catch {
      // 见 SecretBox.open 中的说明。
    }
  }
}
