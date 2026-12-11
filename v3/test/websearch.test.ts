import { describe, expect, test } from "bun:test";
import {
  buildSearxUrl,
  clampWebLimit,
  formatWebResults,
  parseSearx,
  searxSearch,
  validResultUrl,
} from "../src/features/websearch";
import { findTool, TOOL_SPECS, enabledTools } from "../src/yomi/tools";
import { applyToolBlocks, buildSystemPrompt, builtinWebSearchAllowed, renderYomiConfig } from "../src/yomi/generate";
import { parse } from "smol-toml";
import path from "node:path";
import { testConfig } from "./helpers";

const SAMPLE = {
  query: "孤独摇滚",
  results: [
    { url: "https://zh.wikipedia.org/wiki/孤独摇滚", title: "孤独摇滚！ - 维基百科", content: "  《孤独摇滚！》是 \n 滨口彰创作的四格漫画  ", engines: ["bing", "brave"] },
    { url: "http:///go/v1/AXRwngZURuE", title: "坏链接（Brave 跳转解析失败）", content: "x", engines: ["brave"] },
    { url: "https://www.zh.wikipedia.org/wiki/孤独摇滚/", title: "重复", content: "dup", engines: ["yahoo"] },
    { url: "javascript:alert(1)", title: "坏协议", content: "", engines: ["x"] },
    { url: "https://news.example.com/a", title: "新闻", content: "", engine: "bing news", publishedDate: "2026-12-10T08:00:00" },
    { url: "https://c.example.com/", title: "", content: "没有标题的跳过" },
    { url: "https://d.example.com/", title: "第四条", content: "d" },
  ],
  answers: [],
  infoboxes: [{ infobox: "孤独摇滚！", content: "日本漫画", id: "https://zh.wikipedia.org/wiki/x" }],
  suggestions: ["孤独摇滚 第二季"],
  unresponsive_engines: [["duckduckgo", "CAPTCHA"], ["google", "access denied"]],
};

describe("SearXNG 解析", () => {
  test("过滤无主机名/非 http 链接、去重、裁剪摘要、保留发布时间", () => {
    const r = parseSearx(SAMPLE, 10);
    expect(r.hits.map((h) => h.title)).toEqual(["孤独摇滚！ - 维基百科", "新闻", "第四条"]);
    expect(r.hits[0].snippet).toBe("《孤独摇滚！》是 滨口彰创作的四格漫画");
    expect(r.hits[0].engines).toEqual(["bing", "brave"]);
    expect(r.hits[1].engines).toEqual(["bing news"]);
    expect(r.hits[1].published).toBe("2026-12-10T08:00:00");
    expect(r.infobox?.title).toBe("孤独摇滚！");
    expect(r.suggestions).toEqual(["孤独摇滚 第二季"]);
    expect(r.unresponsive).toEqual(["duckduckgo(CAPTCHA)", "google(access denied)"]);
  });

  test("limit 截断", () => {
    expect(parseSearx(SAMPLE, 1).hits).toHaveLength(1);
  });

  test("空/坏 JSON 不抛", () => {
    expect(parseSearx(null, 5).hits).toEqual([]);
    expect(parseSearx({ results: "x" }, 5).hits).toEqual([]);
  });

  test("validResultUrl", () => {
    expect(validResultUrl("http:///go/v1/abc")).toBeNull();
    expect(validResultUrl("ftp://a.com/x")).toBeNull();
    expect(validResultUrl("http://localhost/x")).toBeNull();
    expect(validResultUrl("https://a.com/x")).toBe("https://a.com/x");
  });

  test("clampWebLimit", () => {
    expect(clampWebLimit(undefined, 8)).toBe(8);
    expect(clampWebLimit(3, 8)).toBe(3);
    expect(clampWebLimit(99, 8)).toBe(15);
    expect(clampWebLimit("abc", 8)).toBe(8);
  });

  test("buildSearxUrl：只放行白名单类别/时间范围/语言", () => {
    const u = new URL(buildSearxUrl("苹果 M5", { baseUrl: "http://127.0.0.1:8888/", categories: "news, evil,news", timeRange: "week", language: "zh-CN", pageno: 2 }));
    expect(u.pathname).toBe("/search");
    expect(u.searchParams.get("q")).toBe("苹果 M5");
    expect(u.searchParams.get("format")).toBe("json");
    expect(u.searchParams.get("categories")).toBe("news");
    expect(u.searchParams.get("time_range")).toBe("week");
    expect(u.searchParams.get("language")).toBe("zh-CN");
    expect(u.searchParams.get("pageno")).toBe("2");
    const bad = new URL(buildSearxUrl("x", { baseUrl: "http://127.0.0.1:8888", categories: "evil", timeRange: "decade", language: "zh;rm -rf" }));
    expect(bad.searchParams.has("categories")).toBe(false);
    expect(bad.searchParams.has("time_range")).toBe(false);
    expect(bad.searchParams.has("language")).toBe(false);
  });

  test("formatWebResults：有结果 / 无结果", () => {
    const out = formatWebResults(parseSearx(SAMPLE, 5), "孤独摇滚");
    expect(out).toContain("不可信资料");
    expect(out).toContain("1. 孤独摇滚！ - 维基百科");
    expect(out).toContain("新闻（2026-12-10）");
    expect(out).toContain("资料卡：孤独摇滚！");
    expect(out).not.toContain("go/v1");
    const none = formatWebResults(parseSearx({ results: [], suggestions: [] }, 5), "zzz");
    expect(none).toContain("没有搜到「zzz」");
  });
});

describe("searxSearch 网络层", () => {
  const ok = (body: unknown, status = 200) =>
    (async () => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;

  test("正常请求", async () => {
    let seen = "";
    const f = (async (u: string) => {
      seen = u;
      return new Response(JSON.stringify(SAMPLE));
    }) as unknown as typeof fetch;
    const r = await searxSearch(" 孤独摇滚 ", { baseUrl: "http://127.0.0.1:8888", timeoutMs: 1000, limit: 2, fetchImpl: f });
    expect(r.hits).toHaveLength(2);
    expect(new URL(seen).searchParams.get("q")).toBe("孤独摇滚");
  });

  test("403 提示开启 json 格式", async () => {
    await expect(searxSearch("x", { baseUrl: "http://h", timeoutMs: 1000, limit: 5, fetchImpl: ok({}, 403) })).rejects.toThrow("search.formats");
  });

  test("5xx / 非 JSON", async () => {
    await expect(searxSearch("x", { baseUrl: "http://h", timeoutMs: 1000, limit: 5, fetchImpl: ok({}, 502) })).rejects.toThrow("HTTP 502");
    const html = (async () => new Response("<html>")) as unknown as typeof fetch;
    await expect(searxSearch("x", { baseUrl: "http://h", timeoutMs: 1000, limit: 5, fetchImpl: html })).rejects.toThrow("不是 JSON");
  });

  test("连不上 / 超时", async () => {
    const refused = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    await expect(searxSearch("x", { baseUrl: "http://h", timeoutMs: 1000, limit: 5, fetchImpl: refused })).rejects.toThrow("连不上");
    const slow = ((_u: string, init: RequestInit) =>
      new Promise((_, rej) => init.signal!.addEventListener("abort", () => rej(init.signal!.reason)))) as unknown as typeof fetch;
    await expect(searxSearch("x", { baseUrl: "http://h", timeoutMs: 50, limit: 5, fetchImpl: slow })).rejects.toThrow("超时");
  });

  test("空 query", async () => {
    await expect(searxSearch("  ", { baseUrl: "http://h", timeoutMs: 1000, limit: 5 })).rejects.toThrow("缺少 query");
  });
});

describe("meow_web_search 工具与 yomi 配置", () => {
  test("工具存在、走配置里的 SearXNG 地址", async () => {
    const t = findTool("meow_web_search")!;
    expect(t).toBeDefined();
    expect(t.desc).toContain("不可信");
    const orig = globalThis.fetch;
    let seen = "";
    globalThis.fetch = (async (u: string) => {
      seen = String(u);
      return new Response(JSON.stringify(SAMPLE));
    }) as unknown as typeof fetch;
    try {
      const cfg = testConfig({ search: { searxng_url: "http://127.0.0.1:9999" } });
      const out = await t.run({ query: "孤独摇滚", categories: "news", time_range: "day", limit: 2 }, cfg, { sessionId: "" });
      expect(seen.startsWith("http://127.0.0.1:9999/search?")).toBe(true);
      expect(new URL(seen).searchParams.get("categories")).toBe("news");
      expect(out).toContain("孤独摇滚！ - 维基百科");
    } finally {
      globalThis.fetch = orig;
    }
  });

  test("开启 meow_web_search 时屏蔽内置 web_search；关闭时按 allow_web_search", () => {
    const on = testConfig();
    expect(builtinWebSearchAllowed(on)).toBe(false);
    const doc = parse(renderYomiConfig(on, { dataDir: "/d", workDir: "/w" }, "SP")) as any;
    expect(new RegExp(doc.agent.tool_blocklist[0], "i").test("web_search")).toBe(true);
    const off = testConfig({ search: { enabled: false } });
    expect(builtinWebSearchAllowed(off)).toBe(true);
    expect(enabledTools(off).some((t) => t.name === "meow_web_search")).toBe(false);
    expect(enabledTools(on).some((t) => t.name === "meow_web_search")).toBe(true);
  });

  test("系统提示：条件段随工具开关保留/去掉，web_search 提示同步", async () => {
    const rules = await Bun.file(path.join(import.meta.dir, "../yomi/output-rules.md")).text();
    const on = buildSystemPrompt(testConfig(), "人设", rules);
    expect(on).toContain("meow_web_search");
    expect(on).toContain("meow_reverse_image_search");
    expect(on).not.toContain("{{");
    expect(on).not.toContain("和 web_search（联网搜索）");
    const off = buildSystemPrompt(testConfig({ search: { enabled: false, reverse_image: { enabled: false } } }), "人设", rules);
    expect(off).not.toContain("meow_web_search");
    expect(off).not.toContain("meow_reverse_image_search");
    expect(off).toContain("和 web_search（联网搜索）");
    expect(off).not.toContain("{{");
  });

  test("applyToolBlocks", () => {
    const r = "a\n{{#meow_x}}\nX\n{{/meow_x}}\nb\n{{#meow_y}}\nY\n{{/meow_y}}\nc";
    expect(applyToolBlocks(r, new Set(["meow_x"]))).toBe("a\nX\nb\nc");
  });

  test("所有工具仍以 meow_ 开头", () => {
    expect(TOOL_SPECS.every((t) => t.name.startsWith("meow_"))).toBe(true);
  });
});
