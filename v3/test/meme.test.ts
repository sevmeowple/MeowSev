import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { parse } from "smol-toml";
import { Router } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore, MEME_ID_RE, normalizeTags, queryTerms, saveMeme } from "../src/features/meme";
import { extractMemeMarkers } from "../src/ai/prompt";
import { IMAGE_REFS_FILE, ImageRefStore } from "../src/ai/imagerefs";
import { enabledTools, findTool, toolAllowedInTier } from "../src/yomi/tools";
import { buildSystemPrompt, renderGuardHook } from "../src/yomi/generate";
import type { AiBackend, AiTurn } from "../src/ai/types";
import type { ChatTarget, OutSegment } from "../src/adapter/types";
import { msg, testConfig } from "./helpers";

const ADMIN = "1259598502";
const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const GIF = Uint8Array.from([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0x3b]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46]);
const WEBP = Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const TXT = new TextEncoder().encode("not an image at all");

function lib() {
  const dir = mkdtempSync(path.join(tmpdir(), "meow-memelib-"));
  return { dir, toml: path.join(dir, "memes.toml"), img: path.join(dir, "img") };
}

describe("saveMeme：写图 + 原子更新 memes.toml", () => {
  test("PNG / GIF / WebP / JPEG 都能存，扩展名按真实格式", () => {
    const l = lib();
    const r1 = saveMeme(l.toml, l.img, { id: "p1", tags: ["无语"], data: PNG });
    const r2 = saveMeme(l.toml, l.img, { id: "g1", tags: ["笑死"], data: GIF });
    const r3 = saveMeme(l.toml, l.img, { id: "w1", tags: ["卖萌"], data: WEBP });
    const r4 = saveMeme(l.toml, l.img, { id: "j1", tags: ["附和"], data: JPG });
    expect([r1, r2, r3, r4].map((r) => r.meme.filePath)).toEqual(["p1.png", "g1.gif", "w1.webp", "j1.jpg"]);
    expect(readdirSync(l.img).sort()).toEqual(["g1.gif", "j1.jpg", "p1.png", "w1.webp"]);
    expect(new Uint8Array(readFileSync(path.join(l.img, "g1.gif")))).toEqual(GIF);
    const all = new MemeStore(l.toml, l.img).all();
    expect(all.map((m) => m.id)).toEqual(["p1", "g1", "w1", "j1"]);
    expect(all.every((m) => m.allowAI === true)).toBe(true);
    expect(readdirSync(l.dir).filter((f) => f.endsWith(".tmp") || f.endsWith(".lock"))).toEqual([]);
    expect(readdirSync(l.img).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });

  test("保留已有条目（含注释和旧字段），新条目追加；特殊字符正确转义", () => {
    const l = lib();
    mkdirSync(l.img, { recursive: true });
    writeFileSync(l.toml, `# 我的表情包\n[[memes]]\nid = "old1"\nname = "旧的"\ndescription = "带\\"引号\\"和\\\\"\nfilePath = "old.png"\nkeywords = ["哭"]\ncategory = "哭"\nallowAI = true\n`);
    saveMeme(l.toml, l.img, { id: "new1", name: '名"字', description: 'a "b" \\ c\n换行', tags: ["x", "y z"], data: PNG });
    const text = readFileSync(l.toml, "utf8");
    expect(text.startsWith("# 我的表情包")).toBe(true);
    const ms = (parse(text) as any).memes;
    expect(ms).toHaveLength(2);
    expect(ms[0]).toMatchObject({ id: "old1", description: '带"引号"和\\', category: "哭", filePath: "old.png" });
    expect(ms[1]).toMatchObject({ id: "new1", name: '名"字', filePath: "new1.png", keywords: ["x", "y z"], allowAI: true });
    expect(ms[1].description).not.toContain("\n");
  });

  test("拒绝非图片 / 没有 tags / 非法或路径穿越 id", () => {
    const l = lib();
    expect(() => saveMeme(l.toml, l.img, { id: "a", tags: ["x"], data: TXT })).toThrow("png/jpeg/gif/webp");
    expect(() => saveMeme(l.toml, l.img, { id: "a", tags: [], data: PNG })).toThrow("tags");
    for (const bad of ["../evil", "a/b", "a\\b", "..", ".", "a.png", "x]y", "[meme:x]", "带 空格", "a".repeat(49), "a\nb", "/etc/passwd", "😀"]) {
      expect(() => saveMeme(l.toml, l.img, { id: bad, tags: ["x"], data: PNG })).toThrow("id");
    }
    expect(existsSync(l.toml)).toBe(false);
    expect(readdirSync(l.img)).toEqual([]);
    expect(MEME_ID_RE.test("笑死-1_a")).toBe(true);
  });

  test("重复 id 默认拒绝（原图原条目不变）；overwrite=true 才更新并清掉换格式后的旧文件", () => {
    const l = lib();
    saveMeme(l.toml, l.img, { id: "dup", tags: ["旧"], description: "旧图", data: PNG });
    saveMeme(l.toml, l.img, { id: "other", tags: ["别的"], data: PNG });
    expect(() => saveMeme(l.toml, l.img, { id: "dup", tags: ["新"], data: GIF })).toThrow("overwrite=true");
    expect(new MemeStore(l.toml, l.img).byId("dup")).toMatchObject({ filePath: "dup.png", keywords: ["旧"] });
    expect(readdirSync(l.img).sort()).toEqual(["dup.png", "other.png"]);
    const r = saveMeme(l.toml, l.img, { id: "dup", tags: ["新", "标签"], description: "新图", data: GIF, overwrite: true });
    expect(r.overwritten).toBe(true);
    const s = new MemeStore(l.toml, l.img);
    expect(s.all().map((m) => m.id)).toEqual(["dup", "other"]);
    expect(s.byId("dup")).toMatchObject({ filePath: "dup.gif", keywords: ["新", "标签"], description: "新图" });
    expect(readdirSync(l.img).sort()).toEqual(["dup.gif", "other.png"]);
  });

  test("不传 id 自动生成安全 slug，不会撞已有 id", () => {
    const l = lib();
    const ids = new Set<string>();
    for (let i = 0; i < 5; i++) ids.add(saveMeme(l.toml, l.img, { tags: ["笑死 lol!/../x"], data: PNG }).meme.id);
    expect(ids.size).toBe(5);
    for (const id of ids) expect(MEME_ID_RE.test(id)).toBe(true);
    expect(saveMeme(l.toml, l.img, { tags: ["../../"], data: PNG }).meme.id).toMatch(/^meme-[0-9a-f]{4}$/);
  });

  test("memes.toml 已损坏时中止，不覆盖也不留下图片", () => {
    const l = lib();
    mkdirSync(l.img, { recursive: true });
    writeFileSync(l.toml, "[[memes\nbroken");
    expect(() => saveMeme(l.toml, l.img, { id: "a", tags: ["x"], data: PNG })).toThrow("解析失败");
    expect(readFileSync(l.toml, "utf8")).toBe("[[memes\nbroken");
    expect(readdirSync(l.img)).toEqual([]);
  });

  test("normalizeTags：字符串 / 数组 / 去重 / 截断", () => {
    expect(normalizeTags("无语, 笑死，卖萌、无语")).toEqual(["无语", "笑死", "卖萌"]);
    expect(normalizeTags(["a", " a ", "B", "b", ""])).toEqual(["a", "B"]);
    expect(normalizeTags(Array.from({ length: 30 }, (_, i) => `t${i}`))).toHaveLength(12);
    expect(normalizeTags(undefined)).toEqual([]);
  });
});

describe("MemeStore：热加载 + 通配搜索", () => {
  test("memes.toml 被别的进程改写后立刻可见（不用重启）", () => {
    const l = lib();
    const store = new MemeStore(l.toml, l.img);
    expect(store.all()).toEqual([]);
    saveMeme(l.toml, l.img, { id: "a1", tags: ["无语"], data: PNG });
    expect(store.byId("a1")?.id).toBe("a1");
    saveMeme(l.toml, l.img, { id: "b1", tags: ["笑死"], data: GIF });
    expect(store.find("笑死", { aiOnly: true }).map((m) => m.id)).toEqual(["b1"]);
    // 即使 mtime 被刻意还原，大小变了也会重读
    const mt = new Date(Date.now() - 5000);
    saveMeme(l.toml, l.img, { id: "c1", tags: ["卖萌"], data: GIF });
    utimesSync(l.toml, mt, mt);
    expect(store.all()).toHaveLength(3);
  });
  test("文件临时写坏时保留上一份可用列表", () => {
    const l = lib();
    saveMeme(l.toml, l.img, { id: "a1", tags: ["无语"], data: PNG });
    const store = new MemeStore(l.toml, l.img);
    expect(store.all()).toHaveLength(1);
    writeFileSync(l.toml, "[[memes\nbroken-and-longer-than-before");
    expect(store.all().map((m) => m.id)).toEqual(["a1"]);
  });
  test("空 / * / all / 全部 = 列出全部；多个词任一命中、命中多的靠前", () => {
    const l = lib();
    saveMeme(l.toml, l.img, { id: "a1", tags: ["无语", "吐槽"], data: PNG });
    saveMeme(l.toml, l.img, { id: "b1", tags: ["无语"], data: PNG });
    saveMeme(l.toml, l.img, { id: "c1", tags: ["笑死"], data: PNG });
    const s = new MemeStore(l.toml, l.img);
    for (const q of [undefined, "", "  ", "*", "all", "全部"]) expect(s.find(q, { aiOnly: true })).toHaveLength(3);
    expect(queryTerms("*")).toEqual([]);
    expect(s.find("无语 吐槽").map((m) => m.id)).toEqual(["a1", "b1"]);
    expect(s.find("笑死，吐槽").map((m) => m.id).sort()).toEqual(["a1", "c1"]);
    expect(s.find("不存在")).toEqual([]);
  });
  test("[meme:中文id] 标记能被提取", () => {
    expect(extractMemeMarkers("好 [meme:笑死-1a2b]")).toEqual({ text: "好", memeIds: ["笑死-1a2b"] });
  });
});

describe("meow_meme_search 工具", () => {
  const run = (cfg: any, args: any) => findTool("meow_meme_search")!.run(args, cfg, { sessionId: "x" });
  test("空库给提示；通配列出并有上限提示；关键词无结果给提示", async () => {
    const l = lib();
    const cfg = testConfig({ features: { meme_config: l.toml, meme_dir: l.img } });
    expect(await run(cfg, {})).toContain("还没有可用的表情包");
    for (let i = 0; i < 35; i++) saveMeme(l.toml, l.img, { id: `m${i}`, tags: [i % 2 ? "无语" : "笑死"], data: PNG });
    const all = (await run(cfg, { query: "*" })).split("\n");
    expect(all).toHaveLength(31);
    expect(all[30]).toContain("共 35 个");
    expect((await run(cfg, { query: "" })).split("\n")).toHaveLength(31);
    const some = (await run(cfg, { query: "无语" })).split("\n");
    expect(some).toHaveLength(17);
    expect(some[0]).toMatch(/^m\d+: /);
    expect(await run(cfg, { query: "外星人" })).toContain("没有找到匹配");
  });
});

describe("meow_meme_save：super 专属", () => {
  const SESS = "sess_super_1";
  function env() {
    const root = mkdtempSync(path.join(tmpdir(), "meow-msave-"));
    const dataDir = path.join(root, "data");
    const imageDir = path.join(dataDir, "images");
    mkdirSync(imageDir, { recursive: true });
    const store = new ImageRefStore({ file: path.join(dataDir, IMAGE_REFS_FILE), imageDir, keepMs: 3600_000 });
    const put = (key: string, name: string, data: Uint8Array) => {
      const f = path.join(imageDir, name);
      writeFileSync(f, data);
      return store.register(key, [{ path: f, mime: "image/png" }])[0];
    };
    writeFileSync(path.join(dataDir, "yomi-sessions-super.json"), JSON.stringify({ "qq:group:1": SESS }));
    const toml = path.join(root, "memes", "memes.toml");
    const img = path.join(root, "memes", "img");
    const cfg = testConfig({ bot: { admins: [ADMIN] }, storage: { data_dir: dataDir }, features: { meme_config: toml, meme_dir: img } });
    return { cfg, put, toml, img, root };
  }
  const tool = () => findTool("meow_meme_save")!;
  const ctx = { sessionId: SESS, tier: "super" as const };

  test("tier=super：只在 super 的 tools / system prompt / 白名单 hook，tool-cli 在 normal 拒绝", () => {
    const cfg = testConfig({ bot: { admins: [ADMIN] } });
    expect(tool().tier).toBe("super");
    const normalNames = enabledTools(cfg, "normal").map((t) => t.name);
    const superNames = enabledTools(cfg, "super").map((t) => t.name);
    expect(normalNames).not.toContain("meow_meme_save");
    expect(normalNames).toContain("meow_meme_search");
    expect(superNames).toContain("meow_meme_save");
    expect(enabledTools(testConfig(), "super").map((t) => t.name)).not.toContain("meow_meme_save");
    expect(toolAllowedInTier(tool(), "normal")).toBe(false);
    expect(toolAllowedInTier(tool(), "super")).toBe(true);
    const rules = "{{#meow_meme_save}}\n- 用 meow_meme_save 存表情包\n{{/meow_meme_save}}\n";
    expect(buildSystemPrompt(cfg, "人设", rules, "normal")).not.toContain("meow_meme_save");
    expect(buildSystemPrompt(cfg, "人设", rules, "super")).toContain("meow_meme_save");
    const real = readFileSync(path.join(import.meta.dir, "..", "yomi", "output-rules.md"), "utf8");
    expect(buildSystemPrompt(cfg, "人设", real, "normal")).not.toContain("meow_meme_save");
    expect(buildSystemPrompt(cfg, "人设", real, "super")).toContain("meow_meme_save");
    expect(renderGuardHook(false, normalNames)).not.toContain("meow_meme_save");
    expect(renderGuardHook(false, superNames)).toContain("meow_meme_save");
    const dir = mkdtempSync(path.join(tmpdir(), "meow-msave-hook-"));
    const hook = (names: string[]) => {
      const f = path.join(dir, `h${names.length}`);
      writeFileSync(f, renderGuardHook(false, names));
      chmodSync(f, 0o755);
      return (t: string) => spawnSync("sh", [f], { input: JSON.stringify({ hook_event_name: "pre_tool_use", tool_name: t, tool_input: {} }) }).status;
    };
    expect(hook(normalNames)("meow_meme_save")).toBe(2);
    expect(hook(superNames)("meow_meme_save")).toBe(0);
    expect(hook(normalNames)("meow_meme_search")).toBe(0);
  });
  test("tool-cli 实跑：普通 tier 调用 → 退出码 2", () => {
    const cli = path.join(import.meta.dir, "..", "src", "yomi", "tool-cli.ts");
    for (const tier of ["normal", ""]) {
      const r = spawnSync(process.execPath, [cli, "meow_meme_save"], { input: JSON.stringify({ args: { tags: ["x"] } }), env: { ...process.env, MEOWSEV_TOOL_TIER: tier } });
      expect(r.status).toBe(2);
      expect(r.stderr.toString()).toContain("只在管理员通道可用");
    }
  });
  test("保存：用本轮最近一张图 / 指定编号；写入 memes.toml 并回报 id", async () => {
    const e = env();
    e.put("qq:group:1", "1-a.png", PNG);
    const gifId = e.put("qq:group:1", "2-b.gif", GIF);
    const out = await tool().run({ id: "笑死", tags: ["笑死", "吐槽"], description: "笑到打滚", image: gifId }, e.cfg, ctx);
    expect(out).toContain("[meme:笑死]");
    const s = new MemeStore(e.toml, e.img);
    expect(s.byId("笑死")).toMatchObject({ filePath: "笑死.gif", keywords: ["笑死", "吐槽"], description: "笑到打滚", allowAI: true });
    const out2 = await tool().run({ id: "latest", tags: "无语,摆烂" }, e.cfg, ctx);
    expect(out2).toContain("已保存");
    expect(s.byId("latest")).toMatchObject({ filePath: "latest.gif", keywords: ["无语", "摆烂"] });
  });
  test("重复 id 需 overwrite=true；非法 id / 缺 tags / 乱编号被拒", async () => {
    const e = env();
    const id = e.put("qq:group:1", "1-a.png", PNG);
    await tool().run({ id: "x1", tags: ["a"], image: id }, e.cfg, ctx);
    await expect(tool().run({ id: "x1", tags: ["b"], image: id }, e.cfg, ctx)).rejects.toThrow("overwrite=true");
    expect(await tool().run({ id: "x1", tags: ["b"], image: id, overwrite: true }, e.cfg, ctx)).toContain("已更新");
    expect(await tool().run({ id: "x1", tags: ["c"], image: id, overwrite: "true" }, e.cfg, ctx).catch((x) => String(x))).toContain("overwrite=true");
    for (const bad of ["../x", "a/b", "a.png", "[meme:x]"]) await expect(tool().run({ id: bad, tags: ["a"], image: id }, e.cfg, ctx)).rejects.toThrow("id");
    await expect(tool().run({ id: "ok", tags: [], image: id }, e.cfg, ctx)).rejects.toThrow("tags");
    for (const bad of ["../../etc/passwd", "/etc/passwd", "zzzzzz"]) await expect(tool().run({ id: "ok2", tags: ["a"], image: bad }, e.cfg, ctx)).rejects.toThrow(/编号|找不到/);
    expect(readdirSync(e.img)).toEqual(["x1.png"]);
  });
  test("只能取本会话登记过的图；找不到会话时拒绝", async () => {
    const e = env();
    const other = e.put("qq:group:2", "1-a.png", PNG);
    await expect(tool().run({ id: "x", tags: ["a"], image: other }, e.cfg, ctx)).rejects.toThrow(/没有可用的图片|找不到/);
    await expect(tool().run({ id: "x", tags: ["a"] }, e.cfg, { sessionId: "", tier: "super" })).rejects.toThrow("找不到当前会话");
  });
  test("schema：tags 必填，id/description/image/overwrite 可选", () => {
    const s = tool().schema as any;
    expect(s.required).toEqual(["tags"]);
    expect(Object.keys(s.properties)).toEqual(expect.arrayContaining(["id", "tags", "description", "image", "overwrite"]));
  });

  // ── 端到端：super 保存后，普通群友的一轮 AI 回复无需重启、无权限门槛就能发出 ──
  class FakeAi implements AiBackend {
    name = "fake";
    turns: AiTurn[] = [];
    constructor(public answer: string) {}
    async ping() { return true; }
    async chat(turn: AiTurn) { this.turns.push(turn); return this.answer; }
    async reset() { return true; }
  }
  const imgs = (segs: OutSegment[]) => segs.filter((s) => s.type === "image") as Extract<OutSegment, { type: "image" }>[];
  test("保存 → 长驻进程里的 MemeStore 立刻可搜、可发：普通用户 + 一条已删图片不会拖垮回复", async () => {
    const e = env();
    const refId = e.put("qq:group:1", "1-a.gif", GIF);
    const store = new MemeStore(e.toml, e.img); // 先于 memes.toml 存在就创建，模拟 meowsev-v3 长驻进程
    const memes = () => store;
    const sent: { target: ChatTarget; segs: OutSegment[] }[] = [];
    const ai = new FakeAi("哈哈哈 [meme:笑死-1]");
    const router = new Router({
      config: testConfig({ ai: { user_cooldown_secs: 0 }, bot: { admins: [ADMIN] } }),
      adapter: { send: async (target, segs) => void sent.push({ target, segs }), selfId: () => "2314554773" },
      commands: createCommands(memes),
      ai,
      memes,
    });
    // 保存前：库里没有 → 只发文字
    await router.handle(msg({ userId: "20002", text: "喵喵 好好笑" }));
    expect(imgs(sent[0].segs)).toHaveLength(0);
    // super 保存（独立的工具进程路径：直接跑工具）
    await tool().run({ id: "笑死-1", tags: ["笑死", "吐槽"], description: "笑出猪叫", image: refId }, e.cfg, ctx);
    // 普通用户（非管理员）的同一类回复：立刻能搜到、能发
    const found = await findTool("meow_meme_search")!.run({ query: "笑死" }, e.cfg, { sessionId: "n" });
    expect(found).toContain("笑死-1");
    await router.handle(msg({ userId: "20003", text: "喵喵 再来一个" }));
    const segs = sent[1].segs;
    expect(segs.filter((s) => s.type === "text").map((s: any) => s.text).join("")).toBe("哈哈哈");
    expect(imgs(segs)).toHaveLength(1);
    expect(imgs(segs)[0].file).toBe(path.join(path.resolve(e.img), "笑死-1.gif"));
    expect(new Uint8Array(readFileSync(imgs(segs)[0].file!))).toEqual(GIF);
    // 图片文件被人手动删了：照发文字，不报「脑子卡住」
    require("node:fs").unlinkSync(imgs(segs)[0].file!);
    await router.handle(msg({ userId: "20003", text: "喵喵 再来" }));
    expect(sent).toHaveLength(3);
    expect(imgs(sent[2].segs)).toHaveLength(0);
    expect(sent[2].segs.some((s: any) => s.text === "哈哈哈")).toBe(true);
  });
  test("不触发 AI 的普通群消息不会走 AI（没有被动监听）", async () => {
    const ai = new FakeAi("x [meme:a]");
    const sent: unknown[] = [];
    const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");
    const router = new Router({
      config: testConfig({ ai: { user_cooldown_secs: 0 } }),
      adapter: { send: async (_t, segs) => void sent.push(segs), selfId: () => "2314554773" },
      commands: createCommands(memes),
      ai,
      memes,
    });
    await router.handle(msg({ text: "哈哈哈哈笑死我了" }));
    await router.handle(msg({ text: "[图片]", imageUrls: ["http://x/y.png"] }));
    expect(ai.turns).toHaveLength(0);
    expect(sent).toHaveLength(0);
  });
});
