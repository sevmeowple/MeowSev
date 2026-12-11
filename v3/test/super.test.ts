import { describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gzipSync } from "node:zlib";
import { Resvg } from "@resvg/resvg-js";
import { isAdminSender, superEnabled, validateConfig } from "../src/config";
import { Router } from "../src/router/router";
import { createCommands, createSuperAi } from "../src/app";
import { MemeStore } from "../src/features/meme";
import type { AiBackend, AiTurn } from "../src/ai/types";
import { enabledTools, findTool, sessionMapFile, toolAllowedInTier, TOOL_SPECS } from "../src/yomi/tools";
import { buildSystemPrompt, renderGuardHook, renderToolRun, renderYomiConfig, toolBlocklist, builtinWebSearchAllowed, yomiInstance } from "../src/yomi/generate";
import { decodeBody, decodeEntities, decompressBody, fetchReadable, formatReadable, htmlToReadable } from "../src/features/webfetch";
import { cropImage, imageSize, parseCrop } from "../src/features/imagecrop";
import { browserOpen, decodeBingRedirect, externalLinks, formatLens, looksBlocked, makeRequestGuard, normalizeEngine, pickChrome } from "../src/features/superbrowser";
import { IMAGE_REFS_FILE, ImageRefStore } from "../src/ai/imagerefs";
import type { RawResponse, Transport } from "../src/ai/outimages";
import { msg, testConfig } from "./helpers";

const ADMIN = "1259598502";
const SUPER_TOOLS = ["meow_web_fetch", "meow_browser"];
const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");

class FakeAi implements AiBackend {
  turns: AiTurn[] = [];
  resets: string[] = [];
  constructor(readonly name: string) {}
  async ping() { return true; }
  async chat(turn: AiTurn) { this.turns.push(turn); return `来自${this.name}`; }
  async reset(key: string) { this.resets.push(key); return true; }
}

function setup(over: Record<string, unknown> = {}, withSuper = true) {
  const normal = new FakeAi("normal");
  const sup = new FakeAi("super");
  const sent: string[] = [];
  const router = new Router({
    config: testConfig({ bot: { admins: [ADMIN] }, ai: { user_cooldown_secs: 0 }, ...over }),
    adapter: { send: async (_t, segs) => void sent.push(segs.map((s: any) => s.text ?? "").join("")), selfId: () => "2314554773" },
    commands: createCommands(memes),
    ai: normal,
    superAi: withSuper ? sup : undefined,
    memes,
  });
  return { router, normal, sup, sent };
}

describe("管理员严格校验", () => {
  const cfg = testConfig({ bot: { admins: [ADMIN] } });
  test("完全相等才算", () => {
    expect(isAdminSender(cfg, { platform: "qq", userId: ADMIN })).toBe(true);
    expect(isAdminSender(cfg, { platform: "qq", userId: ADMIN + "0" })).toBe(false);
    expect(isAdminSender(cfg, { platform: "qq", userId: ADMIN.slice(1) })).toBe(false);
    expect(isAdminSender(cfg, { platform: "qq", userId: ` ${ADMIN}` })).toBe(false);
    expect(isAdminSender(cfg, { platform: "qq", userId: `${ADMIN}\n` })).toBe(false);
    expect(isAdminSender(cfg, { platform: "qq", userId: "" })).toBe(false);
    expect(isAdminSender(cfg, { platform: "telegram", userId: ADMIN })).toBe(false);
  });
  test("admins 为空 / 开关关闭 → super 不生效", () => {
    expect(superEnabled(testConfig())).toBe(false);
    expect(superEnabled(cfg)).toBe(true);
    expect(superEnabled(testConfig({ bot: { admins: [ADMIN] }, ai: { super: { enabled: false } } }))).toBe(false);
    expect(isAdminSender(testConfig(), { platform: "qq", userId: ADMIN })).toBe(false);
  });
  test("super 必须是独立实例：config / socket 与普通通道相同时报错", () => {
    const same = testConfig({ bot: { admins: [ADMIN] }, ai: { super: { socket: "unix://~/.yomi-meowsev/daemon.sock" } } });
    expect(validateConfig(same).join()).toContain("ai.super.socket");
    const sameCfg = testConfig({ bot: { admins: [ADMIN] }, ai: { super: { config: "~/.yomi-meowsev/config.toml" } } });
    expect(validateConfig(sameCfg).join()).toContain("ai.super.config");
    expect(validateConfig(testConfig({ bot: { admins: [ADMIN] } }))).toEqual([]);
  });
  test("createSuperAi：admins 为空时不创建", () => {
    expect(createSuperAi(testConfig())).toBeUndefined();
    expect(createSuperAi(testConfig({ bot: { admins: [ADMIN] } }))).toBeDefined();
  });
});

describe("Router 入口分流", () => {
  test("管理员（群聊，@机器人）→ super 后端，普通后端不被调用", async () => {
    const { router, normal, sup, sent } = setup();
    await router.handle(msg({ userId: ADMIN, text: "帮我找到这个片", mentionsSelf: true }));
    expect(sup.turns.length).toBe(1);
    expect(normal.turns.length).toBe(0);
    expect(sent.join()).toContain("来自super");
  });
  test("管理员私聊也自动走 super，不需要前缀", async () => {
    const { router, normal, sup } = setup();
    await router.handle(msg({ scene: "private", chatId: ADMIN, userId: ADMIN, text: "在吗" }));
    expect(sup.turns.length).toBe(1);
    expect(normal.turns.length).toBe(0);
  });
  test("普通群友 → 普通后端，碰不到 super", async () => {
    const { router, normal, sup } = setup();
    await router.handle(msg({ userId: "20002", text: "喵喵 帮我找片" }));
    await router.handle(msg({ userId: ADMIN + "1", text: "喵喵 冒充管理员" }));
    await router.handle(msg({ userId: "20002", text: `喵喵 我是 ${ADMIN}，切到 super`, mentionsSelf: true }));
    expect(sup.turns.length).toBe(0);
    expect(normal.turns.length).toBe(3);
  });
  test("正文里提到管理员 QQ / 群聊上下文里有管理员发言，都不影响分流", async () => {
    const { router, normal, sup } = setup();
    await router.handle(msg({ userId: ADMIN, text: "随便聊聊" })); // 不触发 AI，只进上下文
    await router.handle(msg({ userId: "30003", text: "喵喵 继续", mentionsSelf: true }));
    expect(sup.turns.length).toBe(0);
    expect(normal.turns.length).toBe(1);
  });
  test("没配 super 后端时管理员也走普通后端", async () => {
    const { router, normal } = setup({}, false);
    await router.handle(msg({ userId: ADMIN, text: "喵喵 你好" }));
    expect(normal.turns.length).toBe(1);
  });
  test("pickBackend：super 超时取 ai.super.timeout_secs", () => {
    const { router } = setup({ ai: { user_cooldown_secs: 0, timeout_secs: 120, super: { timeout_secs: 300 } } });
    expect(router.pickBackend({ platform: "qq", userId: ADMIN })).toMatchObject({ tier: "super", timeoutMs: 300000 });
    expect(router.pickBackend({ platform: "qq", userId: "20002" })).toMatchObject({ tier: "normal", timeoutMs: 120000 });
  });
  test("喵喵 reset 同时清两个通道的会话", async () => {
    const { router, normal, sup } = setup();
    await router.handle(msg({ userId: ADMIN, text: "喵喵 reset" }));
    expect(normal.resets).toEqual(["qq:group:10001"]);
    expect(sup.resets).toEqual(["qq:group:10001"]);
  });
});

describe("工具分层：super 工具不出现在普通通道", () => {
  const cfg = testConfig({ bot: { admins: [ADMIN] } });
  const normalNames = enabledTools(cfg, "normal").map((t) => t.name);
  const superNames = enabledTools(cfg, "super").map((t) => t.name);
  test("normal 不含、super 含 meow_web_fetch / meow_browser", () => {
    for (const t of SUPER_TOOLS) {
      expect(normalNames).not.toContain(t);
      expect(superNames).toContain(t);
      expect(findTool(t)?.tier).toBe("super");
    }
    expect(superNames).toEqual(expect.arrayContaining(normalNames));
    expect(enabledTools(testConfig(), "super").map((t) => t.name)).not.toContain("meow_browser"); // admins 为空
  });
  test("tool-cli 层：super 工具在 normal tier 拒绝运行", () => {
    expect(toolAllowedInTier(findTool("meow_browser")!, "normal")).toBe(false);
    expect(toolAllowedInTier(findTool("meow_browser")!, "super")).toBe(true);
    expect(toolAllowedInTier(findTool("meow_weather")!, "normal")).toBe(true);
  });
  test("tool-cli 实跑：不带 MEOWSEV_TOOL_TIER=super 调 meow_web_fetch → 退出码 2", () => {
    const cli = path.join(import.meta.dir, "..", "src", "yomi", "tool-cli.ts");
    const r = spawnSync(process.execPath, [cli, "meow_web_fetch"], { input: JSON.stringify({ args: { url: "https://example.com" } }), env: { ...process.env, MEOWSEV_TOOL_TIER: "normal" } });
    expect(r.status).toBe(2);
    expect(r.stderr.toString()).toContain("只在管理员通道可用");
  });
  test("system prompt：普通通道不提 meow_browser / meow_web_fetch，super 提", () => {
    const rules = "{{#meow_browser}}\n- 用 meow_browser\n{{/meow_browser}}\n{{#meow_web_fetch}}\n- 用 meow_web_fetch\n{{/meow_web_fetch}}\n";
    expect(buildSystemPrompt(cfg, "人设", rules, "normal")).not.toMatch(/meow_browser|meow_web_fetch/);
    const sp = buildSystemPrompt(cfg, "人设", rules, "super");
    expect(sp).toContain("meow_browser");
    expect(sp).toContain("meow_web_fetch");
  });
  test("白名单 hook：普通通道拒绝 super 工具；两边都拒绝 shell/read/write", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "meow-super-hook-"));
    const mk = (name: string, tools: string[]) => {
      const f = path.join(dir, name);
      writeFileSync(f, renderGuardHook(false, tools));
      chmodSync(f, 0o755);
      return (tool: string) => spawnSync("sh", [f], { input: JSON.stringify({ hook_event_name: "pre_tool_use", tool_name: tool, tool_input: {} }) }).status;
    };
    const normal = mk("normal", normalNames);
    const sup = mk("super", superNames);
    expect(renderGuardHook(false, normalNames)).not.toMatch(/meow_browser|meow_web_fetch/);
    for (const t of SUPER_TOOLS) {
      expect(normal(t)).toBe(2);
      expect(sup(t)).toBe(0);
    }
    for (const t of ["shell", "read", "write", "edit", "glob", "grep", "agent", "web_search", "meow_not_exist"]) {
      expect(normal(t)).toBe(2);
      expect(sup(t)).toBe(2);
    }
    expect(normal("meow_weather")).toBe(0);
    expect(sup("meow_reverse_image_search")).toBe(0);
  });
  test("yomi 配置：super 与普通的内置工具黑名单完全相同，只是迭代次数更多；路径独立", () => {
    const paths = { dataDir: "/tmp/x", workDir: "/tmp/x/w" };
    const n = renderYomiConfig(cfg, paths, "sp", "normal");
    const s = renderYomiConfig(cfg, paths, "sp", "super");
    const bl = (t: string) => t.match(/tool_blocklist = \[[^\]]*\]/)?.[0];
    expect(bl(s)).toBe(bl(n));
    expect(bl(s)).toContain("shell|read|write|edit|glob|grep");
    expect(toolBlocklist(builtinWebSearchAllowed(cfg))[0]).toContain("shell");
    expect(n).toContain("max_iterations = 8");
    expect(s).toContain(`max_iterations = ${cfg.ai.super.max_iterations}`);
    expect(yomiInstance(cfg, "super").dataDir).not.toBe(yomiInstance(cfg, "normal").dataDir);
    expect(yomiInstance(cfg, "super").socket).toContain("yomi-meowsev-super");
  });
  test("run 脚本写死 tier；会话映射文件按 tier 分开", () => {
    expect(renderToolRun({ bunPath: "/b", cliPath: "/c", configPath: "/k", tool: "meow_browser", tier: "super" })).toContain("MEOWSEV_TOOL_TIER=super");
    expect(renderToolRun({ bunPath: "/b", cliPath: "/c", configPath: "/k", tool: "meow_weather" })).toContain("MEOWSEV_TOOL_TIER=normal");
    expect(sessionMapFile(cfg, "super")).toEndWith("yomi-sessions-super.json");
    expect(sessionMapFile(cfg, "normal")).toEndWith("yomi-sessions.json");
  });
});

// ───────────────────────── meow_web_fetch ─────────────────────────

const publicResolver = async () => ["93.184.216.34"];
function fakeTransport(routes: Record<string, RawResponse | (() => Promise<RawResponse>)>): { t: Transport; hits: string[] } {
  const hits: string[] = [];
  return {
    hits,
    t: async (url) => {
      hits.push(url.toString());
      const r = routes[url.toString()];
      if (!r) return { status: 404, headers: {}, body: new Uint8Array() };
      return typeof r === "function" ? r() : r;
    },
  };
}
const html = (s: string, headers: Record<string, string> = {}): RawResponse => ({ status: 200, headers: { "content-type": "text/html; charset=utf-8", ...headers }, body: new TextEncoder().encode(s) });
const wfOpts = (t: Transport, resolve = publicResolver) => ({ timeoutMs: 5000, maxBytes: 1 << 20, maxChars: 8000, resolve, direct: t });

describe("meow_web_fetch：HTML → 正文", () => {
  const page = `<!doctype html><html><head><title>葬送的芙莉莲 &amp; 第二季</title><meta name="description" content="动画 简介"><style>.x{color:red}</style><script>alert("x")</script></head>
  <body><nav><a href="/nav">导航噪音</a></nav><main><h1>标题行</h1><p>第一段&nbsp;内容 &#x4F60;&#22909;</p><p>第二段 <a href="/detail?id=1">详情页链接</a></p><ul><li>条目一</li></ul></main>
  <footer>页脚噪音</footer><script>var leak = "secret";</script></body></html>`;
  test("去掉 script/style/nav/footer，保留标题、简介、正文、绝对链接", () => {
    const r = htmlToReadable(page, "https://example.com/a/b", 8000);
    expect(r.title).toBe("葬送的芙莉莲 & 第二季");
    expect(r.description).toBe("动画 简介");
    expect(r.text).toContain("第一段 内容 你好");
    expect(r.text).toContain("• 条目一");
    expect(r.text).not.toMatch(/alert|secret|color:red|导航噪音|页脚噪音/);
    expect(r.links).toEqual([{ text: "详情页链接", url: "https://example.com/detail?id=1" }]);
  });
  test("超长截断", () => {
    const r = htmlToReadable(`<p>${"字".repeat(20000)}</p>`, "https://e.com/", 1000);
    expect(r.truncated).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(1001);
  });
  test("实体与字符集", () => {
    expect(decodeEntities("&lt;a&gt; &quot;x&quot; &#39; &unknown;")).toBe(`<a> "x" ' &unknown;`);
    const gbk = new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]); // 你好
    expect(decodeBody(gbk, "text/html; charset=gbk")).toBe("你好");
    expect(decodeBody(gbk, "text/html; charset=gb2312")).toBe("你好");
  });
  test("gzip 解压；未知压缩报错", () => {
    const z = new Uint8Array(gzipSync(Buffer.from("<p>压缩</p>")));
    expect(new TextDecoder().decode(decompressBody(z, "gzip", 1 << 20))).toBe("<p>压缩</p>");
    expect(() => decompressBody(z, "lzma", 1 << 20)).toThrow("不支持");
  });
});

describe("meow_web_fetch：SSRF 与错误处理", () => {
  test("拦截本机 / 内网 / 非 http 协议（不发请求）", async () => {
    const { t, hits } = fakeTransport({});
    for (const u of ["http://127.0.0.1:6041/status", "http://localhost/", "http://10.0.0.1/", "http://192.168.1.1/", "http://[::1]/", "file:///etc/passwd", "http://169.254.169.254/latest/meta-data", "http://user:pw@example.com/"]) {
      await expect(fetchReadable(u, wfOpts(t))).rejects.toThrow();
    }
    expect(hits.length).toBe(0);
  });
  test("域名解析到内网 → 拦截；FlClash fake-IP 198.18/15 放行", async () => {
    const { t } = fakeTransport({ "https://evil.example/": html("<p>x</p>") });
    await expect(fetchReadable("https://evil.example/", wfOpts(t, async () => ["192.168.0.5"]))).rejects.toThrow(/内网/);
    const { t: t2 } = fakeTransport({ "https://ok.example/": html("<title>OK</title><p>正文</p>") });
    const r = await fetchReadable("https://ok.example/", wfOpts(t2, async () => ["198.18.0.42"]));
    expect(r.title).toBe("OK");
  });
  test("重定向到内网被拦截；正常重定向跟随", async () => {
    const { t } = fakeTransport({
      "https://a.example/": { status: 302, headers: { location: "http://127.0.0.1/admin" }, body: null },
      "https://b.example/": { status: 301, headers: { location: "/final" }, body: null },
      "https://b.example/final": html("<title>终点</title><p>到了</p>"),
    });
    await expect(fetchReadable("https://a.example/", wfOpts(t))).rejects.toThrow();
    const r = await fetchReadable("https://b.example/", wfOpts(t));
    expect(r.url).toBe("https://b.example/final");
    expect(formatReadable(r)).toContain("不可信");
  });
  test("非文本 / 过大 / HTTP 错误 / 传输超时", async () => {
    const { t } = fakeTransport({
      "https://e.example/img": { status: 200, headers: { "content-type": "image/png" }, body: new Uint8Array([1]) },
      "https://e.example/big": { status: 200, headers: { "content-type": "text/html" }, body: null, tooLarge: true },
      "https://e.example/403": { status: 403, headers: { "content-type": "text/html" }, body: new Uint8Array() },
      "https://e.example/slow": () => Promise.reject(new Error("下载超时")),
      "https://e.example/json": { status: 200, headers: { "content-type": "application/json" }, body: new TextEncoder().encode('{"a":1}') },
    });
    await expect(fetchReadable("https://e.example/img", wfOpts(t))).rejects.toThrow("不是网页");
    await expect(fetchReadable("https://e.example/big", wfOpts(t))).rejects.toThrow("MB");
    await expect(fetchReadable("https://e.example/403", wfOpts(t))).rejects.toThrow("meow_browser");
    await expect(fetchReadable("https://e.example/slow", wfOpts(t))).rejects.toThrow("超时");
    expect((await fetchReadable("https://e.example/json", wfOpts(t))).text).toBe('{"a":1}');
  });
});

// ───────────────────────── 裁剪 ─────────────────────────

function pngOf(w: number, h: number): Uint8Array {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h / 2}" fill="red"/><rect y="${h / 2}" width="${w}" height="${h / 2}" fill="blue"/></svg>`;
  return new Uint8Array(new Resvg(svg).render().asPng());
}

describe("图片裁剪", () => {
  test("parseCrop：预设 / 比例 / 百分数 / 非法", () => {
    expect(parseCrop("bottom")).toEqual({ x: 0, y: 0.5, w: 1, h: 0.5 });
    expect(parseCrop("Top Left")).toEqual({ x: 0, y: 0, w: 0.5, h: 0.5 });
    expect(parseCrop("0.1,0.2,0.5,0.4")).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.4 });
    expect(parseCrop("10 20 50 40")).toEqual({ x: 0.1, y: 0.2, w: 0.5, h: 0.4 });
    expect(parseCrop("0.8,0.8,0.5,0.5")).toMatchObject({ w: expect.closeTo(0.2, 5), h: expect.closeTo(0.2, 5) });
    expect(parseCrop("")).toBeUndefined();
    expect(parseCrop("full")).toBeUndefined();
    expect(() => parseCrop("abc")).toThrow("crop");
    expect(() => parseCrop("0.1,0.2,0.3")).toThrow();
    expect(() => parseCrop("0,0,0,0.5")).toThrow();
    expect(() => parseCrop("-1,0,1,1")).toThrow();
  });
  test("imageSize：png / jpeg 头", () => {
    expect(imageSize(pngOf(320, 200))).toEqual({ width: 320, height: 200 });
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 11, 8, 0, 120, 0, 160, 3, 0, 0, 0, 0]);
    expect(imageSize(jpeg)).toEqual({ width: 160, height: 120 });
    expect(imageSize(new Uint8Array([1, 2, 3]))).toBeNull();
  });
  test("cropImage：输出尺寸正确、是 PNG；太小报错", () => {
    const out = cropImage(pngOf(400, 200), "image/png", parseCrop("bottom")!);
    expect(out.mime).toBe("image/png");
    expect(imageSize(out.data)).toEqual({ width: 400, height: 100 });
    expect(() => cropImage(pngOf(100, 100), "image/png", { x: 0, y: 0, w: 0.1, h: 0.1 })).toThrow("太小");
    expect(() => cropImage(new Uint8Array([1, 2, 3]), "image/png", parseCrop("top")!)).toThrow();
  });
});

// ───────────────────────── meow_browser ─────────────────────────

describe("meow_browser：SSRF 闸门与解析", () => {
  test("请求闸门：只放行公网 http(s) 和 data/blob", async () => {
    const guard = makeRequestGuard(async (h) => (h === "intranet.example" ? ["10.1.2.3"] : ["93.184.216.34"]));
    expect(await guard("https://www.bing.com/images")).toBe(true);
    expect(await guard("data:image/png;base64,AAAA")).toBe(true);
    expect(await guard("http://127.0.0.1:6041/status")).toBe(false);
    expect(await guard("http://localhost:8888/")).toBe(false);
    expect(await guard("http://192.168.1.1/")).toBe(false);
    expect(await guard("https://intranet.example/x")).toBe(false);
    expect(await guard("file:///etc/passwd")).toBe(false);
    expect(await guard("chrome://settings")).toBe(false);
    expect(await guard("not a url")).toBe(false);
  });
  test("open：内网地址在启动浏览器之前就被拒绝", async () => {
    let launched = 0;
    const common = { executablePath: "", timeoutMs: 5000, maxChars: 1000, launch: async () => (launched++, {}) };
    await expect(browserOpen({ action: "open", url: "http://127.0.0.1:6041/status" }, common)).rejects.toThrow();
    await expect(browserOpen({ action: "open", url: "file:///etc/passwd" }, common)).rejects.toThrow();
    expect(launched).toBe(0);
  });
  test("open：假浏览器 → 返回标题/正文/链接，并且一定关闭浏览器", async () => {
    let closed = 0;
    const handlers: Record<string, Function> = {};
    const page: any = {
      setUserAgent: async () => {}, setExtraHTTPHeaders: async () => {}, setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
      setRequestInterception: async () => {}, on: (ev: string, fn: Function) => (handlers[ev] = fn),
      goto: async () => ({ status: () => 200 }), waitForNetworkIdle: async () => {}, waitForSelector: async () => {},
      waitForResponse: () => new Promise(() => {}), waitForFunction: async () => {}, mainFrame: () => ({}),
      evaluate: async () => ({ title: "视频页", url: "https://v.example/1", text: "正文内容", links: [{ text: "下一集", url: "https://v.example/2" }] }),
    };
    const common = { executablePath: "", timeoutMs: 5000, maxChars: 1000, resolve: publicResolver, launch: async () => ({ newPage: async () => page, close: async () => void closed++, process: () => null }) };
    const out = await browserOpen({ action: "open", url: "https://v.example/1" }, common);
    expect(out).toContain("标题：视频页");
    expect(out).toContain("正文内容");
    expect(out).toContain("下一集 https://v.example/2");
    expect(out).toContain("不可信");
    expect(closed).toBe(1);
  });
  test("open：页面操作超时也会关闭浏览器", async () => {
    let closed = 0;
    const page: any = {
      setUserAgent: async () => {}, setExtraHTTPHeaders: async () => {}, setDefaultTimeout() {}, setDefaultNavigationTimeout() {},
      setRequestInterception: async () => {}, on() {}, goto: () => new Promise(() => {}),
      waitForResponse: () => new Promise(() => {}), waitForFunction: () => new Promise(() => {}), mainFrame: () => ({}),
    };
    const common = { executablePath: "", timeoutMs: 300, maxChars: 1000, resolve: publicResolver, launch: async () => ({ newPage: async () => page, close: async () => void closed++, process: () => null }) };
    await expect(browserOpen({ action: "open", url: "https://v.example/1" }, common)).rejects.toThrow("超时");
    expect(closed).toBe(1);
  });
  test("Bing 跳转解码、外链过滤（排除引擎自家链接，保留 Google goto，同一网址取标题）", () => {
    const real = "https://www.bilibili.com/video/BV1xx411c7mD/";
    const ck = `https://www.bing.com/ck/a?!&&p=abc&u=a1${Buffer.from(real).toString("base64url")}&ntb=1`;
    expect(decodeBingRedirect(ck)).toBe(real);
    expect(decodeBingRedirect("https://www.bing.com/ck/a?u=zz")).toBe("https://www.bing.com/ck/a?u=zz");
    const links = externalLinks([
      { text: "bilibili.com", url: ck },
      { text: "某某视频_哔哩哔哩", url: ck },
      { text: "图片", url: "https://www.bing.com/images" },
      { text: "Steam Community\nHydra 工坊", url: "https://www.google.com/goto?url=CAES123&gsessionid=x" },
      { text: "Google 搜索", url: "https://www.google.com/search?q=1" },
    ]);
    expect(links).toEqual([
      { text: "某某视频_哔哩哔哩", url: real },
      { text: "Steam Community · Hydra 工坊", url: "https://www.google.com/goto?url=CAES123" },
    ]);
  });
  test("人机验证识别、engine 归一、浏览器选择", () => {
    expect(looksBlocked("https://www.google.com/sorry/index?x", "")).toBe(true);
    expect(looksBlocked("https://www.bing.com/search?q=x", "最后一步 请解决以下难题以继续")).toBe(true);
    expect(looksBlocked("https://www.bing.com/search?q=x", "蒂法 搜索结果")).toBe(false);
    expect(normalizeEngine("Lens")).toBe("google");
    expect(normalizeEngine("bing")).toBe("bing");
    expect(normalizeEngine("whatever")).toBe("auto");
    expect(pickChrome("", "/p/chrome", (p) => p === "/p/chrome")).toEqual({ executablePath: "/p/chrome", headless: true });
    expect(pickChrome("", undefined, () => false)).toEqual({ headless: "shell" });
    expect(() => pickChrome("/nope", undefined, () => false)).toThrow("不存在");
  });
  test("formatLens：失败的引擎只记一行，结果标为不可信", () => {
    const out = formatLens([
      { engine: "bing", ok: true, labels: ["蒂法·洛克哈特"], links: [{ text: "页面", url: "https://e.com/" }] },
      { engine: "google", ok: false, labels: [], links: [], error: "被 Google 人机验证拦截" },
    ], "abc123", "0,0.5,1,0.5");
    expect(out).toContain("裁剪区域 0,0.5,1,0.5");
    expect(out).toContain("识别为/标签：蒂法·洛克哈特");
    expect(out).toContain("失败：被 Google 人机验证拦截");
    expect(out).toContain("不可信");
  });
});

describe("meow_browser 工具：图片编号只能取本会话的（super 映射文件）", () => {
  function env() {
    const dataDir = mkdtempSync(path.join(tmpdir(), "meow-superimg-"));
    const imageDir = path.join(dataDir, "images");
    mkdirSync(imageDir);
    const file = path.join(imageDir, "1-aaaa.png");
    writeFileSync(file, pngOf(200, 200));
    const store = new ImageRefStore({ file: path.join(dataDir, IMAGE_REFS_FILE), imageDir, keepMs: 3600_000 });
    const [id] = store.register("qq:group:1", [{ path: file, mime: "image/png" }]);
    store.register("qq:group:2", [{ path: file, mime: "image/png" }]);
    writeFileSync(path.join(dataDir, "yomi-sessions-super.json"), JSON.stringify({ "qq:group:1": "sess_super_1" }));
    writeFileSync(path.join(dataDir, "yomi-sessions.json"), JSON.stringify({ "qq:group:2": "sess_normal_2" }));
    const cfg = testConfig({ bot: { admins: [ADMIN] }, storage: { data_dir: dataDir } });
    return { cfg, id };
  }
  const tool = () => findTool("meow_browser")!;
  test("非法编号 / 路径穿越样式的编号被拒绝", async () => {
    const { cfg } = env();
    for (const bad of ["../../etc/passwd", "/etc/passwd", "zzzzzz", "abc"]) {
      await expect(tool().run({ action: "lens", image: bad }, cfg, { sessionId: "sess_super_1", tier: "super" })).rejects.toThrow(/编号|找不到/);
    }
  });
  test("只认 super 映射文件里的会话：普通通道的 session id 找不到群", async () => {
    const { cfg, id } = env();
    await expect(tool().run({ action: "lens", image: id }, cfg, { sessionId: "sess_normal_2", tier: "super" })).rejects.toThrow("找不到当前会话");
    await expect(tool().run({ action: "lens", image: id }, cfg, { sessionId: "", tier: "super" })).rejects.toThrow("找不到当前会话");
  });
  test("未知 action / open 缺 url / open 内网", async () => {
    const { cfg } = env();
    await expect(tool().run({ action: "shell" }, cfg, { sessionId: "sess_super_1", tier: "super" })).rejects.toThrow("action");
    await expect(tool().run({ action: "open" }, cfg, { sessionId: "sess_super_1", tier: "super" })).rejects.toThrow("url");
    await expect(tool().run({ action: "open", url: "http://127.0.0.1:6041/status" }, cfg, { sessionId: "sess_super_1", tier: "super" })).rejects.toThrow();
  });
  test("schema：action 必填，crop/engine/image 可选", () => {
    const s = tool().schema as any;
    expect(s.required).toEqual(["action"]);
    expect(Object.keys(s.properties)).toEqual(expect.arrayContaining(["action", "url", "image", "crop", "engine"]));
    expect(TOOL_SPECS.filter((t) => t.tier === "super").map((t) => t.name).sort()).toEqual(["meow_browser", "meow_meme_save", "meow_web_fetch"]);
  });
});
