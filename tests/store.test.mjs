import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AccountStore, SecretBox } from "../src/store.mjs";

test("会话快照经过 AES-256-GCM 加密，篡改后无法解密", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bj-mobile-store-"));
  try {
    const box = await SecretBox.open(dir);
    const snapshot = { cookies: [{ name: "sid", value: "top-secret-token" }] };
    const encrypted = box.encrypt(snapshot);
    assert.equal(JSON.stringify(encrypted).includes("top-secret-token"), false);
    assert.deepEqual(box.decrypt(encrypted), snapshot);

    const tampered = { ...encrypted, data: Buffer.from("tampered").toString("base64") };
    assert.throws(() => box.decrypt(tampered));

    const secondBox = await SecretBox.open(dir);
    assert.deepEqual(secondBox.decrypt(encrypted), snapshot);

    const store = new AccountStore({ dataDir: dir, box });
    const servicesSnapshot = {
      totalCount: 1,
      categories: [{ key: "addon", name: "增值业务", items: [{ name: "service-snapshot-secret" }] }],
    };
    await store.save([
      {
        id: "a1",
        label: "测试",
        phoneMasked: "138****0001",
        status: "logged_in",
        sessionSnapshot: snapshot,
        servicesSnapshot,
        runtime: { shouldNotBeStored: true },
      },
    ]);
    const raw = await fs.readFile(path.join(dir, "accounts.enc.json"), "utf8");
    assert.equal(raw.includes("top-secret-token"), false);
    assert.equal(raw.includes("service-snapshot-secret"), false);
    assert.equal(raw.includes("shouldNotBeStored"), false);
    const loaded = await store.load();
    assert.deepEqual(loaded[0].sessionSnapshot, snapshot);
    assert.deepEqual(loaded[0].servicesSnapshot, servicesSnapshot);
    assert.equal("runtime" in loaded[0], false);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("账号数据文件损坏时拒绝启动，不静默覆盖", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "bj-mobile-store-"));
  try {
    const box = await SecretBox.open(dir);
    const store = new AccountStore({ dataDir: dir, box });
    const file = path.join(dir, "accounts.enc.json");
    const original = "{not valid json";
    await fs.writeFile(file, original);
    await assert.rejects(store.load(), /账号数据文件损坏/);
    assert.equal(await fs.readFile(file, "utf8"), original);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
