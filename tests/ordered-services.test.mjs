import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanServiceName,
  normalizeServiceDate,
  parseOrderedServicePayload,
} from "../src/ordered-services.mjs";

test("已订业务日期、名称、资费与失效时间按页面规则规整", () => {
  assert.equal(normalizeServiceDate("2026年01月01日"), "2026-01-01");
  assert.equal(normalizeServiceDate("生效时间：2026.09.07"), "2026-09-07");
  assert.equal(normalizeServiceDate("2025-12-1"), "2025-12-01");
  assert.equal(normalizeServiceDate("2099年12月31日"), null);
  assert.equal(normalizeServiceDate("长期有效"), null);
  assert.equal(cleanServiceName(" 12. 云宽带主套餐-269元档 "), "云宽带主套餐-269元档");
  assert.equal(cleanServiceName("7.[策划]爱家宽带个人承诺"), "爱家宽带个人承诺");

  const result = parseOrderedServicePayload({
    title: "业务查询",
    sourceUrl: "https://service.bj.10086.cn/nwt/portal/packageQuery",
    phoneMasked: "138****0001",
    sections: [
      {
        label: "基础功能",
        items: [
          {
            name: "1.云宽带主套餐-269元档",
            left: "生效时间：2026年01月01日",
            right: "",
          },
          {
            name: "2.宽带代付",
            left: "生效时间：2025年12月01日",
            right: "失效时间：2099年12月31日",
          },
        ],
      },
      {
        label: "套餐",
        items: [
          {
            name: "1.福利畅看礼",
            left: "生效时间：2026年07月16日",
            right: "失效时间：2026年12月31日",
          },
        ],
      },
      {
        label: "增值业务",
        items: [
          {
            name: "1.北京移动Plus会员纯享年包",
            left: "生效时间：2026.09.07",
            right: "资费：￥188元/年",
            canUnsubscribe: true,
          },
          {
            name: "2.免费彩铃",
            left: "生效时间：2025.12.01",
            right: "资费：￥0元/次",
            canUnsubscribe: true,
          },
        ],
      },
    ],
  });

  assert.equal(result.totalCount, 5);
  assert.deepEqual(
    result.categories.map(({ key, name, count }) => ({ key, name, count })),
    [
      { key: "basic", name: "基础功能", count: 2 },
      { key: "plan", name: "套餐", count: 1 },
      { key: "addon", name: "增值业务", count: 2 },
    ],
  );
  assert.equal(result.categories[0].items[0].name, "云宽带主套餐-269元档");
  assert.equal(result.categories[0].items[0].effectiveDate, "2026-01-01");
  assert.equal(result.categories[0].items[0].expiryDate, null);
  assert.equal(result.categories[0].items[1].effectiveDate, "2025-12-01");
  assert.equal(result.categories[0].items[1].expiryDate, null);
  assert.equal(result.categories[1].items[0].effectiveDate, "2026-07-16");
  assert.equal(result.categories[1].items[0].expiryDate, "2026-12-31");
  assert.equal(result.categories[2].items[0].fee, "￥188元/年");
  assert.equal(result.categories[2].items[0].canUnsubscribe, true);
  assert.equal(result.categories[2].items[1].fee, "￥0元/次");
  assert.equal(result.phoneMasked, "138****0001");
});

test("栏目缺失或顺序异常时拒绝猜测，空栏目仍正常返回 0 项", () => {
  assert.throws(
    () => parseOrderedServicePayload({ sections: [] }),
    /缺少“基础功能”栏目/,
  );
  assert.throws(
    () =>
      parseOrderedServicePayload({
        sections: [
          { label: "套餐", items: [] },
          { label: "基础功能", items: [] },
          { label: "增值业务", items: [] },
        ],
      }),
    /栏目顺序发生变化/,
  );
  const empty = parseOrderedServicePayload({
    sections: [
      { label: "基础功能", items: [] },
      { label: "套餐", items: [] },
      { label: "增值业务", items: [] },
    ],
  });
  assert.equal(empty.totalCount, 0);
  assert.ok(empty.categories.every((category) => category.count === 0));
});
