import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  cleanUrl,
  formatReverseResults,
  MODE_BACKENDS,
  normalizeMode,
  parseSauceNao,
  parseTraceMoe,
  parseYandex,
  parseYandexUpload,
  reverseImageSearch,
} from "../src/features/reverseimage";
import { IMAGE_REFS_FILE, ImageRefStore, normalizeRefId, readRefs, resolveImageRef } from "../src/ai/imagerefs";
import { imageNote } from "../src/ai/prompt";
import { Router } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import type { AiBackend, AiTurn } from "../src/ai/types";
import { findTool } from "../src/yomi/tools";
import { msg, testConfig } from "./helpers";

const FX = path.join(import.meta.dir, "fixtures");
const TRACE = JSON.parse(readFileSync(path.join(FX, "tracemoe.json"), "utf8"));
const SAUCE = readFileSync(path.join(FX, "saucenao.html"), "utf8");
const YANDEX = readFileSync(path.join(FX, "yandex-cbir.html"), "utf8");
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const HOUR = 3600 * 1000;

function tmpData() {
  const dataDir = mkdtempSync(path.join(tmpdir(), "meow-ris-"));
  const imageDir = path.join(dataDir, "images");
  mkdirSync(imageDir);
  return { dataDir, imageDir, refsFile: path.join(dataDir, IMAGE_REFS_FILE) };
}

describe("图片编号登记与解析（防路径穿越）", () => {
  test("登记 → 按编号/默认最近一张解析", () => {
    const { imageDir, refsFile } = tmpData();
    const a = path.join(imageDir, "1-aaaa.png");
    const b = path.join(imageDir, "2-bbbb.png");
    writeFileSync(a, PNG);
    writeFileSync(b, PNG);
    const store = new ImageRefStore({ file: refsFile, imageDir, keepMs: HOUR, now: () => 1000 });
    const ids = store.register("qq:group:1", [{ path: a, mime: "image/png" }, { path: b, mime: "image/png" }]);
    expect(ids).toHaveLength(2);
    for (const id of ids) expect(id).toMatch(/^[a-f0-9]{6}$/);
    expect(ids[0]).not.toBe(ids[1]);
    // 同一文件再登记复用编号
    expect(store.register("qq:group:1", [{ path: a, mime: "image/png" }])).toEqual([ids[0]]);
    const r = resolveImageRef({ file: refsFile, imageDir, key: "qq:group:1", id: ids[0], keepMs: HOUR, now: 2000 });
    expect(r.path.endsWith("1-aaaa.png")).toBe(true);
    expect(r.mime).toBe("image/png");
    // 编号写法容错：#id / 大写
    expect(resolveImageRef({ file: refsFile, imageDir, key: "qq:group:1", id: `#${ids[0].toUpperCase()}`, keepMs: HOUR, now: 2000 }).id).toBe(ids[0]);
    // 不给编号 = 最近一张
    expect(resolveImageRef({ file: refsFile, imageDir, key: "qq:group:1", keepMs: HOUR, now: 2000 }).id).toBe(ids[1]);
    // 登记文件里只有 basename，没有绝对路径
    expect(readFileSync(refsFile, "utf8")).not.toContain(imageDir);
  });

  test("不在 images 目录里的文件不登记", () => {
    const { dataDir, imageDir, refsFile } = tmpData();
    const outside = path.join(dataDir, "secret.png");
    writeFileSync(outside, PNG);
    const store = new ImageRefStore({ file: refsFile, imageDir, keepMs: HOUR });
    expect(store.register("k", [{ path: outside, mime: "image/png" }, { path: path.join(imageDir, "../secret.png"), mime: "image/png" }])).toEqual(["", ""]);
    expect(readRefs(refsFile)).toEqual({});
  });

  test("别的群的编号、格式不对的编号、过期的编号都拒绝", () => {
    const { imageDir, refsFile } = tmpData();
    const a = path.join(imageDir, "1-aaaa.png");
    writeFileSync(a, PNG);
    const store = new ImageRefStore({ file: refsFile, imageDir, keepMs: HOUR, now: () => 1000 });
    const [id] = store.register("qq:group:1", [{ path: a, mime: "image/png" }]);
    expect(() => resolveImageRef({ file: refsFile, imageDir, key: "qq:group:2", id, keepMs: HOUR, now: 2000 })).toThrow("没有可用的图片");
    expect(() => resolveImageRef({ file: refsFile, imageDir, key: "qq:group:1", id: "../../etc/passwd", keepMs: HOUR, now: 2000 })).toThrow("格式不对");
    expect(() => resolveImageRef({ file: refsFile, imageDir, key: "qq:group:1", id: "abcdef", keepMs: HOUR, now: 2000 })).toThrow("找不到");
    expect(() => resolveImageRef({ file: refsFile, imageDir, key: "qq:group:1", id, keepMs: HOUR, now: 1000 + 2 * HOUR })).toThrow("过期");
  });

  test("登记文件被篡改成穿越路径 / 符号链接指向外面 / 非图片 都拒绝", () => {
    const { dataDir, imageDir, refsFile } = tmpData();
    const secret = path.join(dataDir, "config.toml");
    writeFileSync(secret, "api_key = 'sk-secret'");
    symlinkSync(secret, path.join(imageDir, "9-link.png"));
    writeFileSync(path.join(imageDir, "8-text.png"), "not an image");
    const now = 5000;
    writeFileSync(
      refsFile,
      JSON.stringify({
        k: [
          { id: "aaaaaa", file: "../config.toml", mime: "image/png", at: now },
          { id: "bbbbbb", file: "/etc/passwd", mime: "image/png", at: now },
          { id: "cccccc", file: "9-link.png", mime: "image/png", at: now },
          { id: "dddddd", file: "8-text.png", mime: "image/png", at: now },
        ],
      }),
    );
    const base = { file: refsFile, imageDir, key: "k", keepMs: HOUR, now };
    expect(() => resolveImageRef({ ...base, id: "aaaaaa" })).toThrow("无效");
    expect(() => resolveImageRef({ ...base, id: "bbbbbb" })).toThrow("无效");
    expect(() => resolveImageRef({ ...base, id: "cccccc" })).toThrow("无效");
    expect(() => resolveImageRef({ ...base, id: "dddddd" })).toThrow("不是");
  });

  test("文件已被清理 → 提示过期", () => {
    const { imageDir, refsFile } = tmpData();
    writeFileSync(refsFile, JSON.stringify({ k: [{ id: "abc123", file: "gone.png", mime: "image/png", at: 1 }] }));
    expect(() => resolveImageRef({ file: refsFile, imageDir, key: "k", id: "abc123", keepMs: HOUR, now: 2 })).toThrow("过期");
  });

  test("normalizeRefId", () => {
    expect(normalizeRefId(" #3F9A2C ")).toBe("3f9a2c");
    expect(normalizeRefId("[img_in:3f9a2c]")).toBe("3f9a2c");
  });

  test("imageNote 带上编号", () => {
    const n = imageNote({ own: 2, quoted: 0, skipped: 0, refs: ["3f9a2c", "81bd04"] });
    expect(n).toContain("[附带当前消息的 2 张图片（已附在本条消息后面）]");
    expect(n).toContain("图片编号");
    expect(n).toContain("3f9a2c、81bd04");
    expect(imageNote({ own: 1, quoted: 0, skipped: 0, refs: [""] })).not.toContain("图片编号");
  });
});

describe("后端解析（真实返回的裁剪样本）", () => {
  test("trace.moe：中文名优先、同作品去重、集数时间", () => {
    const hits = parseTraceMoe(TRACE);
    expect(hits).toHaveLength(1);
    expect(hits[0].title).toContain("請問您今天要來點兔子嗎");
    expect(hits[0].title).toContain("ご注文はうさぎですか");
    expect(hits[0].similarity).toBe(99.2);
    expect(hits[0].detail).toContain("第 1 集");
    expect(hits[0].detail).toContain("4:32");
    expect(hits[0].url).toBe("https://anilist.co/anime/21034");
  });

  test("trace.moe：error 字段 / 空结果", () => {
    expect(() => parseTraceMoe({ error: "Search quota depleted" })).toThrow("quota");
    expect(parseTraceMoe({ result: [] })).toEqual([]);
  });

  test("SauceNAO：相似度、索引名、出处链接", () => {
    const hits = parseSauceNao(SAUCE);
    expect(hits.length).toBeGreaterThanOrEqual(3);
    expect(hits[0].similarity).toBe(82.2);
    expect(hits[0].title).toStartWith("[Anime] Gochuumon wa Usagi Desuka?? - 1");
    expect(hits[0].url).toBe("https://anidb.net/anime/11049");
    expect(hits[0].detail).toContain("00:04:40");
    expect(hits.every((h) => !h.url || !h.url.includes("saucenao.com"))).toBe(true);
  });

  test("SauceNAO：次数用完", () => {
    expect(() => parseSauceNao("<html>Daily Search Limit Exceeded.</html>")).toThrow("次数用完");
  });

  test("Yandex：识别标签 + 网页，去掉 utm 参数和尺寸标签", () => {
    const r = parseYandex(YANDEX);
    expect(r.tags).toContain("мона лиза");
    expect(r.tags.some((t) => /^\d+×\d+$/.test(t))).toBe(false);
    expect(r.hits.length).toBeGreaterThanOrEqual(3);
    expect(r.hits[0].title).toBe("Мона Лиза - Википедия");
    expect(r.hits.every((h) => !h.url?.includes("utm_"))).toBe(true);
  });

  test("Yandex：验证码 / 地区不可用 / 上传失败", () => {
    expect(() => parseYandex("<html>showcaptcha</html>")).toThrow("验证码");
    expect(() => parseYandex("<h1>The service is under construction.</h1>")).toThrow("不可用");
    expect(() => parseYandexUpload({})).toThrow("上传");
    expect(parseYandexUpload({ cbir_id: "1/x", sizes: { orig: { path: "https://avatars.mds.yandex.net/x/orig" } } })).toEqual({ cbirId: "1/x", url: "https://avatars.mds.yandex.net/x/orig" });
  });

  test("cleanUrl", () => {
    expect(cleanUrl("https://a.com/x?utm_source=y&id=1")).toBe("https://a.com/x?id=1");
    expect(cleanUrl("javascript:alert(1)")).toBeUndefined();
    expect(cleanUrl("//danbooru.donmai.us/posts/1", "https://iqdb.org/")).toBe("https://danbooru.donmai.us/posts/1");
  });

  test("normalizeMode / 模式对应后端", () => {
    expect(normalizeMode("ANIME")).toBe("anime");
    expect(normalizeMode("whatever")).toBe("auto");
    expect(MODE_BACKENDS.anime).toContain("tracemoe");
    expect(MODE_BACKENDS.auto).not.toContain("tracemoe"); // trace.moe 匿名额度少，只在 anime 模式用
  });
});

/** 按 URL 路由的假 fetch */
function fakeFetch(routes: Record<string, (init?: RequestInit) => Response | Promise<Response>>): typeof fetch {
  return (async (u: string | URL, init?: RequestInit) => {
    const url = String(u);
    for (const [k, h] of Object.entries(routes)) if (url.includes(k)) return h(init);
    throw new Error(`unexpected ${url}`);
  }) as unknown as typeof fetch;
}

const ROUTES = {
  "api.trace.moe": () => new Response(JSON.stringify(TRACE)),
  "saucenao.com": () => new Response(SAUCE),
  "images-apphost": () => new Response(JSON.stringify({ cbir_id: "1/x", sizes: { orig: { path: "https://avatars.mds.yandex.net/x/orig" } } })),
  "yandex.ru/images/search": () => new Response(YANDEX),
};

describe("reverseImageSearch 编排", () => {
  test("anime：trace.moe + SauceNAO 都成功", async () => {
    const r = await reverseImageSearch(PNG, "image/png", "anime", { timeoutMs: 1000, fetchImpl: fakeFetch(ROUTES) });
    expect(r.map((x) => x.backend)).toEqual(["tracemoe", "saucenao"]);
    expect(r.every((x) => x.ok)).toBe(true);
    const out = formatReverseResults(r, "3f9a2c", "anime");
    expect(out).toContain("图片 3f9a2c");
    expect(out).toContain("99.2% 請問您今天要來點兔子嗎");
    expect(out).toContain("不可信");
  });

  test("auto：一个后端失败不影响另一个", async () => {
    const r = await reverseImageSearch(PNG, "image/png", "auto", {
      timeoutMs: 1000,
      fetchImpl: fakeFetch({ ...ROUTES, "saucenao.com": () => new Response("busy", { status: 503 }) }),
    });
    const y = r.find((x) => x.backend === "yandex")!;
    const s = r.find((x) => x.backend === "saucenao")!;
    expect(y.ok).toBe(true);
    expect(y.tags).toContain("мона лиза");
    expect(s.ok).toBe(false);
    expect(s.error).toContain("503");
    const out = formatReverseResults(r, "abcdef", "auto");
    expect(out).toContain("失败：SauceNAO 返回 HTTP 503");
    expect(out).toContain("图片上可能是（Yandex 标签");
  });

  test("网络异常 / 限流", async () => {
    const r = await reverseImageSearch(PNG, "image/png", "anime", {
      timeoutMs: 50,
      fetchImpl: fakeFetch({ "api.trace.moe": () => { throw new Error("ECONNRESET"); }, "saucenao.com": () => new Response("", { status: 429 }) }),
    });
    expect(r[0].error).toContain("ECONNRESET");
    expect(r[1].error).toContain("次数用完");
  });

  test("trace.moe 额度用完（402）", async () => {
    const r = await reverseImageSearch(PNG, "image/png", "anime", {
      timeoutMs: 1000,
      fetchImpl: fakeFetch({ ...ROUTES, "api.trace.moe": () => new Response(JSON.stringify({ error: "quota" }), { status: 402 }) }),
    });
    expect(r[0].ok).toBe(false);
    expect(r[0].error).toContain("额度");
  });
});

describe("meow_reverse_image_search 工具（端到端，假网络）", () => {
  test("用会话映射找到群 → 按编号读图 → 搜索", async () => {
    const { dataDir, imageDir, refsFile } = tmpData();
    writeFileSync(path.join(dataDir, "yomi-sessions.json"), JSON.stringify({ "qq:group:1": "sess_A", "qq:group:2": "sess_B" }));
    const f = path.join(imageDir, "1-aaaa.png");
    writeFileSync(f, PNG);
    const [id] = new ImageRefStore({ file: refsFile, imageDir, keepMs: 6 * HOUR }).register("qq:group:1", [{ path: f, mime: "image/png" }]);
    const cfg = testConfig({ storage: { data_dir: dataDir } });
    const tool = findTool("meow_reverse_image_search")!;
    const orig = globalThis.fetch;
    globalThis.fetch = fakeFetch(ROUTES);
    try {
      const out = await tool.run({ image: id, mode: "anime" }, cfg, { sessionId: "sess_A" });
      expect(out).toContain(`图片 ${id}`);
      expect(out).toContain("請問您今天要來點兔子嗎");
      // 别的群拿同一个编号搜不到
      await expect(tool.run({ image: id }, cfg, { sessionId: "sess_B" })).rejects.toThrow("没有可用的图片");
      // 未知会话
      await expect(tool.run({ image: id }, cfg, { sessionId: "sess_X" })).rejects.toThrow("找不到当前会话");
      // 想读任意文件
      await expect(tool.run({ image: "/etc/passwd" }, cfg, { sessionId: "sess_A" })).rejects.toThrow("格式不对");
    } finally {
      globalThis.fetch = orig;
    }
  });
});

class FakeAi implements AiBackend {
  name = "fake";
  turns: AiTurn[] = [];
  async ping() { return true; }
  async chat(turn: AiTurn) {
    this.turns.push(turn);
    return "好";
  }
  async reset() { return true; }
}

describe("Router 给本轮图片登记编号", () => {
  test("[附带…] 后面带上编号，且编号可解析回本轮图片", async () => {
    const { imageDir, refsFile } = tmpData();
    const a = path.join(imageDir, "10-a.png");
    writeFileSync(a, PNG);
    const ai = new FakeAi();
    const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");
    const router = new Router({
      config: testConfig({ ai: { user_cooldown_secs: 0 } }),
      adapter: { send: async () => {}, selfId: () => "1" },
      commands: createCommands(memes),
      ai,
      memes,
      fetchImages: async () => ({ own: [{ path: a, mime: "image/png", bytes: PNG.length }], quoted: [], skipped: 0 }),
      imageRefs: new ImageRefStore({ file: refsFile, imageDir, keepMs: HOUR }),
    });
    await router.handle(msg({ text: "喵喵 这是哪部番[图片]", imageUrls: ["https://x/a"] }));
    const text = ai.turns[0].text;
    const id = text.match(/图片编号[^：]*：([a-f0-9]{6})/)?.[1];
    expect(id).toBeDefined();
    expect(text).not.toContain(imageDir);
    expect(resolveImageRef({ file: refsFile, imageDir, key: "qq:group:10001", id: id!, keepMs: HOUR }).path.endsWith("10-a.png")).toBe(true);
  });
});
