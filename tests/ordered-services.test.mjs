import assert from "node:assert/strict";
import test from "node:test";
import {
  cleanServiceName,
  findUnsubscribeCandidate,
  normalizeUnsubscribeTarget,
  normalizeServiceDate,
  parseOrderedServiceApiData,
  parseOrderedServicePayload,
} from "../src/ordered-services.mjs";

test("已订业务日期、名称、资费与失效时间按页面规则规整", () => {
  assert.equal(normalizeServiceDate("2026年01月01日"), "2026-01-01");
  assert.equal(normalizeServiceDate("生效时间：2026.09.07"), "2026-09-07");
  assert.equal(normalizeServiceDate("2025-12-1"), "2025-12-01");
  assert.equal(normalizeServiceDate("2099年12月31日"), "2099-12-31");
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
  assert.equal(result.categories[0].items[1].expiryDate, "2099-12-31");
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

test("退订目标按名称、资费和生效日期联合匹配，只允许有退订按钮的增值业务", () => {
  const services = parseOrderedServicePayload({
    sections: [
      { label: "基础功能", items: [] },
      { label: "套餐", items: [] },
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
            name: "2.同名不同资费业务",
            left: "生效时间：2026.09.07",
            right: "资费：￥9元/月",
            canUnsubscribe: true,
          },
          {
            name: "3.同名不同资费业务",
            left: "生效时间：2026.09.07",
            right: "资费：￥19元/月",
            canUnsubscribe: true,
          },
          {
            name: "4.同价同日期重复业务",
            left: "生效时间：2026.09.07",
            right: "资费：￥5元/月",
            canUnsubscribe: true,
          },
          {
            name: "5.同价同日期重复业务",
            left: "生效时间：2026.09.07",
            right: "资费：￥5元/月",
            canUnsubscribe: true,
          },
          {
            name: "6.没有退订按钮",
            left: "生效时间：2026.09.07",
            right: "资费：￥5元/月",
            canUnsubscribe: false,
          },
        ],
      },
    ],
  });

  assert.deepEqual(
    normalizeUnsubscribeTarget({
      name: " 1.北京移动Plus会员纯享年包 ",
      fee: " ￥188元/年 ",
      effectiveDate: "2026-09-07",
      effectiveText: "2026年09月07日",
    }),
    {
      name: "北京移动Plus会员纯享年包",
      fee: "￥188元/年",
      effectiveDate: "2026-09-07",
      effectiveText: null,
    },
  );

  const matched = findUnsubscribeCandidate(services, {
    name: "北京移动Plus会员纯享年包",
    fee: "￥188元/年",
    effectiveDate: "2026-09-07",
  });
  assert.equal(matched.status, "ok");
  assert.equal(matched.item.index, 1);
  assert.equal(matched.item.canUnsubscribe, true);

  const byFee = findUnsubscribeCandidate(services, {
    name: "同名不同资费业务",
    fee: "￥19元/月",
    effectiveDate: "2026-09-07",
  });
  assert.equal(byFee.status, "ok");
  assert.equal(byFee.item.index, 3);

  const wrongFee = findUnsubscribeCandidate(services, {
    name: "同名不同资费业务",
    fee: "￥29元/月",
    effectiveDate: "2026-09-07",
  });
  assert.equal(wrongFee.status, "not-found");

  const ambiguous = findUnsubscribeCandidate(services, {
    name: "同价同日期重复业务",
    fee: "￥5元/月",
    effectiveDate: "2026-09-07",
  });
  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.count, 2);

  const noButton = findUnsubscribeCandidate(services, {
    name: "没有退订按钮",
    fee: "￥5元/月",
    effectiveDate: "2026-09-07",
  });
  assert.equal(noButton.status, "not-found");

  // 基础功能/套餐即使名称对得上，也不进入退订匹配集合。
  const nonAddon = findUnsubscribeCandidate(services, {
    name: "套餐",
    fee: null,
    effectiveDate: null,
  });
  assert.equal(nonAddon.status, "not-found");
});

test("原始接口数据补全完整资费说明、提供商、计费方式与缺失的增值业务失效时间", () => {
  const raw = {
    ywztShowList: [
      {
        busiName: "云宽带主套餐-269元档",
        busiState: "活动",
        openTime: "2025年12月01日",
        effectBeginTime: "2026年01月01日",
        effectEndTime: "2099年12月31日",
      },
    ],
    tcShowList: [
      {
        offerName: "福利畅看礼",
        effectiveDate: "2026年07月16日",
        expireDate: "2026年12月31日",
        offerRemark: "第一行合约说明\n第二行合约说明",
      },
    ],
    mwywList: [
      {
        xh: "21",
        ywName: "语音服务",
        tgs: "中国移动",
        ywCode: "111002000106",
        fy: "0元/月功能费（通信费以您拨打国家/地",
        dgDate: "2025.12.01",
        jfType: "包地",
        ywms: "0元/月功能费（通信费以您拨打国家/地区的长途资费为准）",
      },
      {
        xh: "23",
        ywName: "主叫视频彩铃",
        tgs: "中国移动",
        ywCode: "111602028845",
        fy: "0元/月",
        dgDate: "2025.12.01",
        jfType: "包月",
        ywms: "0元/月",
      },
    ],
  };
  const domSections = [
    { label: "基础功能", items: [] },
    { label: "套餐", items: [] },
    {
      label: "增值业务",
      items: [
        { name: "21.语音服务", canUnsubscribe: true },
        { name: "23.主叫视频彩铃", canUnsubscribe: false },
      ],
    },
  ];

  const result = parseOrderedServiceApiData(raw, domSections);
  assert.equal(result.totalCount, 4);

  const basic = result.categories[0].items[0];
  assert.equal(basic.expiryDate, "2099-12-31");
  assert.equal(basic.orderDate, "2025-12-01");
  assert.equal(basic.state, "活动");
  assert.equal(basic.expiryUnavailable, false);

  const plan = result.categories[1].items[0];
  assert.equal(plan.remark, "第一行合约说明\n第二行合约说明");
  assert.equal(plan.expiryDate, "2026-12-31");

  const addon = result.categories[2].items[0];
  assert.equal(addon.name, "语音服务");
  assert.equal(
    addon.fee,
    "￥0元/月功能费（通信费以您拨打国家/地区的长途资费为准）",
  );
  assert.equal(addon.supplier, "中国移动");
  assert.equal(addon.billingType, "包地");
  assert.equal(addon.effectiveDate, "2025-12-01");
  assert.equal(addon.expiryDate, null);
  assert.equal(addon.expiryText, null);
  assert.equal(addon.expiryUnavailable, true);
  assert.equal(addon.canUnsubscribe, true);

  const secondAddon = result.categories[2].items[1];
  assert.equal(secondAddon.expiryUnavailable, true);
  assert.equal(secondAddon.canUnsubscribe, false);

  assert.throws(
    () => parseOrderedServiceApiData(raw, [{ items: [] }]),
    /栏目|列表|数量/,
  );
});
