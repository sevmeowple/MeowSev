import { describe, expect, test } from "bun:test";
import { extractLinks } from "../src/router/links";

describe("extractLinks", () => {
  test("BV 号与 av 号", () => {
    const r = extractLinks("看这个 https://www.bilibili.com/video/BV1GJ411x7h7?p=1 还有 bilibili.com/video/av170001");
    expect(r).toEqual([
      { kind: "bilibili", id: "BV1GJ411x7h7", bvid: "BV1GJ411x7h7" },
      { kind: "bilibili", id: "av170001", aid: "170001" },
    ]);
  });
  test("b23 短链", () => {
    expect(extractLinks("https://b23.tv/abc123X")).toEqual([{ kind: "bilibili", id: "https://b23.tv/abc123X", shortUrl: "https://b23.tv/abc123X" }]);
  });
  test("QQ 小程序卡片里的转义链接", () => {
    const payload = JSON.stringify({ meta: { detail_1: { title: "哔哩哔哩", qqdocurl: "https://b23.tv/XyZ12ab?share_medium=android" } } }).replace(/\//g, "\\/");
    expect(extractLinks("[卡片:com.tencent.miniapp_01]", [payload])[0]).toMatchObject({ kind: "bilibili", shortUrl: "https://b23.tv/XyZ12ab" });
  });
  test("卡片同时有 BV 和短链时只保留 BV", () => {
    const r = extractLinks("", ['{"url":"https:\\/\\/b23.tv\\/q1w2e3","jump":"https:\\/\\/www.bilibili.com\\/video\\/BV1xx411c7mD"}']);
    expect(r).toEqual([{ kind: "bilibili", id: "BV1xx411c7mD", bvid: "BV1xx411c7mD" }]);
  });
  test("小黑盒帖子链接与分享参数", () => {
    expect(extractLinks("https://www.xiaoheihe.cn/app/bbs/link/170530005")).toEqual([{ kind: "xhh", id: "170530005", linkId: "170530005" }]);
    const card = '{"jumpUrl":"https:\\/\\/api.xiaoheihe.cn\\/v3\\/bbs\\/app\\/api\\/web\\/share?h_src=x\\u0026link_id=41c57140d966"}';
    expect(extractLinks("", [card])).toEqual([{ kind: "xhh", id: "41c57140d966", linkId: "41c57140d966" }]);
  });
  test("去重", () => {
    expect(extractLinks("BV1xx411c7mD BV1xx411c7mD")).toHaveLength(1);
  });
  test("普通文本没有链接", () => {
    expect(extractLinks("晚上好")).toEqual([]);
  });
});
