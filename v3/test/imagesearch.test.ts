import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  clampLimit,
  formatImageResults,
  parseBingImages,
  parseCommons,
  searchImages,
} from "../src/features/imagesearch";
import { findTool, TOOL_SPECS } from "../src/yomi/tools";
import { testConfig } from "./helpers";

const BING_HTML = readFileSync(path.join(import.meta.dir, "fixtures", "bing-images.html"), "utf8");

const COMMONS = {
  query: {
    pages: {
      "22": {
        title: "File:Tifa.jpg",
        index: 2,
        imageinfo: [{ thumburl: "https://upload.wikimedia.org/thumb/Tifa.jpg/800px-Tifa.jpg", thumbwidth: 800, thumbheight: 450, width: 1536, height: 864, mime: "image/jpeg", descriptionurl: "https://commons.wikimedia.org/wiki/File:Tifa.jpg" }],
      },
      "11": {
        title: "File:Drum.png",
        index: 1,
        imageinfo: [{ url: "https://upload.wikimedia.org/Drum.png", width: 300, height: 200, mime: "image/png" }],
      },
      "33": { title: "File:Logo.svg", index: 3, imageinfo: [{ url: "https://upload.wikimedia.org/Logo.svg", mime: "image/svg+xml" }] },
      "44": { title: "File:NoInfo.jpg", index: 4 },
    },
  },
};

function fetchOf(routes: (url: string, init: any) => Response | Promise<Response>, seen: { url: string; proxy?: unknown }[] = []): typeof fetch {
  return (async (input: any, init?: any) => {
    seen.push({ url: String(input), proxy: init?.proxy });
    return routes(String(input), init);
  }) as unknown as typeof fetch;
}
const html = (s: string) => new Response(s, { status: 200 });
const json = (o: unknown) => new Response(JSON.stringify(o), { status: 200 });

describe("parseBingImages", () => {
  const items = parseBingImages(BING_HTML);
  test("解析 murl、标题、尺寸、来源页；跳过 svg / 坏 JSON / 非 http / 重复", () => {
    expect(items.length).toBe(4); // 3 张真实 + 1 张合成；svg、坏 JSON、javascript:、重复 都被丢掉
    expect(items[0].url).toStartWith("https://");
    expect(items[0].title.length).toBeGreaterThan(3);
    expect(items[0].width).toBeGreaterThan(0);
    expect(items[0].height).toBeGreaterThan(0);
    expect(items[0].page).toStartWith("https://");
    expect(items.some((i) => i.url.endsWith(".svg"))).toBe(false);
    expect(items.some((i) => i.url.startsWith("javascript:"))).toBe(false);
    expect(new Set(items.map((i) => i.url)).size).toBe(items.length);
  });
  test("HTML 实体被还原（&amp; → &），标题空白被压缩", () => {
    const last = items[items.length - 1];
    expect(last.url).toBe("https://pic.example.com/a.png?x=1&y=2");
    expect(last.title).toBe("多余 空白 & 标题");
    expect(last.width).toBeUndefined();
  });
  test("超长（带 token 的防盗链）直链被跳过", () => {
    const long = "https://cdn.example.com/a.jpg?token=" + "x".repeat(700);
    const tag = `<a class="iusc" m="{&quot;murl&quot;:&quot;${long}&quot;,&quot;t&quot;:&quot;long&quot;}" href="/x"></a><a class="iusc" m="{&quot;murl&quot;:&quot;https://ok.example.com/b.jpg&quot;,&quot;t&quot;:&quot;ok&quot;}" href="/x"></a>`;
    expect(parseBingImages(tag).map((i) => i.url)).toEqual(["https://ok.example.com/b.jpg"]);
  });
  test("空页面 → 空数组", () => expect(parseBingImages("<html></html>")).toEqual([]));
});

describe("parseCommons", () => {
  test("按 index 排序，优先缩略图，丢掉 svg 和无 imageinfo 的页面", () => {
    const items = parseCommons(COMMONS);
    expect(items.map((i) => i.title)).toEqual(["Drum", "Tifa"]);
    expect(items[1].url).toBe("https://upload.wikimedia.org/thumb/Tifa.jpg/800px-Tifa.jpg");
    expect(items[1]).toMatchObject({ width: 800, height: 450, page: "https://commons.wikimedia.org/wiki/File:Tifa.jpg" });
    expect(items[0].url).toBe("https://upload.wikimedia.org/Drum.png");
  });
  test("异常输入不抛", () => {
    expect(parseCommons(null)).toEqual([]);
    expect(parseCommons({})).toEqual([]);
  });
});

describe("clampLimit", () => {
  test("默认 6，最多 10", () => {
    expect(clampLimit(undefined)).toBe(6);
    expect(clampLimit("abc")).toBe(6);
    expect(clampLimit(0)).toBe(6);
    expect(clampLimit(3)).toBe(3);
    expect(clampLimit(99)).toBe(10);
    expect(clampLimit("4")).toBe(4);
  });
});

describe("searchImages（假网络）", () => {
  test("Bing 成功：只返回 limit 条，不碰 Commons", async () => {
    const seen: { url: string }[] = [];
    const r = await searchImages("tifa", 2, { fetchImpl: fetchOf(() => html(BING_HTML), seen) });
    expect(r.backend).toBe("bing");
    expect(r.items.length).toBe(2);
    expect(seen).toHaveLength(1);
    expect(seen[0].url).toContain("bing.com/images/async");
    expect(seen[0].url).toContain("q=tifa");
  });
  test("中文关键词被正确编码", async () => {
    const seen: { url: string }[] = [];
    await searchImages("崩铁 蒂法", undefined, { fetchImpl: fetchOf(() => html(BING_HTML), seen) });
    expect(seen[0].url).toContain("q=%E5%B4%A9%E9%93%81%20%E8%92%82%E6%B3%95");
  });
  test("Bing 报错 → 回退 Commons", async () => {
    const r = await searchImages("tifa", 6, {
      fetchImpl: fetchOf((u) => (u.includes("bing.com") ? new Response("no", { status: 503 }) : json(COMMONS))),
    });
    expect(r.backend).toBe("commons");
    expect(r.items.length).toBe(2);
    expect(r.notes[0]).toContain("bing: HTTP 503");
  });
  test("Commons 请求带可识别的 User-Agent（避免 429）", async () => {
    const uas: string[] = [];
    await searchImages("tifa", 6, { fetchImpl: fetchOf((u, init) => { uas.push(`${u.includes("wikimedia") ? "commons" : "bing"}:${init?.headers?.["user-agent"]}`); return u.includes("bing.com") ? html("") : json(COMMONS); }) });
    expect(uas[0]).toStartWith("bing:Mozilla/5.0");
    expect(uas[1]).toStartWith("commons:MeowSevBot/");
  });
  test("Bing 0 条结果 → 回退 Commons", async () => {
    const r = await searchImages("tifa", 6, { fetchImpl: fetchOf((u) => (u.includes("bing.com") ? html("<html></html>") : json(COMMONS))) });
    expect(r.backend).toBe("commons");
    expect(r.notes[0]).toContain("0 条");
  });
  test("两个后端都失败 → 抛错并带原因", async () => {
    await expect(
      searchImages("tifa", 6, { fetchImpl: fetchOf(() => { throw new Error("offline"); }) }),
    ).rejects.toThrow(/bing: offline.*commons: offline/);
  });
  test("空 query 抛错", async () => {
    await expect(searchImages("  ", 6, { fetchImpl: fetchOf(() => html("")) })).rejects.toThrow("query");
  });
  test("直连失败后用代理重试", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    const r = await searchImages("tifa", 6, {
      proxy: "http://127.0.0.1:7890",
      fetchImpl: fetchOf((_u, init) => (init?.proxy ? html(BING_HTML) : (() => { throw new Error("blocked"); })()), seen),
    });
    expect(r.backend).toBe("bing");
    expect(seen.map((s) => s.proxy)).toEqual([undefined, "http://127.0.0.1:7890"]);
  });
});

describe("formatImageResults", () => {
  test("编号列表 + 不可信提示 + 直链", () => {
    const out = formatImageResults({ backend: "bing", notes: [], items: parseBingImages(BING_HTML).slice(0, 2) }, "tifa");
    expect(out).toContain("不可信");
    expect(out).toContain("meow_image_send");
    expect(out).toMatch(/\n1\. .* \| \d+x\d+ \| /);
    expect(out).toMatch(/\n2\. /);
    expect(out).toContain("\n   https://");
  });
});

describe("meow_image_search 工具", () => {
  test("已注册，schema 要求 query，描述标明不可信数据", () => {
    const t = findTool("meow_image_search")!;
    expect(t).toBeTruthy();
    expect((t.schema as any).required).toEqual(["query"]);
    expect(t.desc).toContain("不可信");
    expect(TOOL_SPECS.filter((x) => x.name === "meow_image_search")).toHaveLength(1);
  });
  test("缺 query 抛错", async () => {
    await expect(findTool("meow_image_search")!.run({}, testConfig(), { sessionId: "s" })).rejects.toThrow("query");
  });
});
