import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createCommands } from "../src/app";
import { Router } from "../src/router/router";
import { MemeStore } from "../src/features/meme";
import { OUT_IMAGES_DIRNAME } from "../src/ai/outimages";
import type { AiBackend, AiTurn } from "../src/ai/types";
import type { ChatTarget, OutSegment } from "../src/adapter/types";
import { buildSystemPrompt } from "../src/yomi/generate";
import { readFileSync } from "node:fs";
import { msg, testConfig } from "./helpers";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");

class FakeAi implements AiBackend {
  name = "fake";
  turns: AiTurn[] = [];
  constructor(public answer: string) {}
  async ping() { return true; }
  async chat(turn: AiTurn) { this.turns.push(turn); return this.answer; }
  async reset() { return true; }
}

function setup(answer: string, over: Record<string, unknown> = {}, withDir = true) {
  const root = mkdtempSync(path.join(tmpdir(), "meow-rt-"));
  const outDir = path.join(root, OUT_IMAGES_DIRNAME);
  mkdirSync(outDir);
  const put = (id: string) => {
    writeFileSync(path.join(outDir, `${id}.png`), PNG);
    return path.join(require("node:fs").realpathSync(outDir), `${id}.png`);
  };
  const sent: { target: ChatTarget; segs: OutSegment[] }[] = [];
  const router = new Router({
    config: testConfig({ ai: { user_cooldown_secs: 0 }, ...over }),
    adapter: { send: async (target, segs) => void sent.push({ target, segs }), selfId: () => "2314554773" },
    commands: createCommands(memes),
    ai: new FakeAi(answer),
    memes,
    outImagesDir: withDir ? outDir : undefined,
  });
  return { router, sent, put, root, outDir };
}

const images = (segs: OutSegment[]) => segs.filter((s) => s.type === "image") as Extract<OutSegment, { type: "image" }>[];
const text = (segs: OutSegment[]) => segs.filter((s) => s.type === "text").map((s: any) => s.text).join("");
const ask = (r: Router) => r.handle(msg({ text: "喵喵 发张蒂法的图" }));

describe("Router 发网络图片（[img:…]）", () => {
  test("标记 → 文字 + 本地图片段；标记不出现在文字里", async () => {
    const { router, sent, put } = setup("喏，蒂法 [img:0123456789abcdef]");
    const file = put("0123456789abcdef");
    await ask(router);
    const segs = sent[0].segs;
    expect(text(segs)).toBe("喏，蒂法");
    expect(images(segs).map((i) => i.file)).toEqual([file]);
    expect(segs[0].type).toBe("reply");
  });
  test("只有标记没有文字 → 只发图", async () => {
    const { router, sent, put } = setup("[img:0123456789abcdef]");
    put("0123456789abcdef");
    await ask(router);
    expect(sent[0].segs.filter((s) => s.type === "text")).toHaveLength(0);
    expect(images(sent[0].segs)).toHaveLength(1);
  });
  test("一条回复最多 3 张（默认），多的丢弃但仍从文字里去掉", async () => {
    const ids = ["a1a1a1a1a1a1a1a1", "b2b2b2b2b2b2b2b2", "c3c3c3c3c3c3c3c3", "d4d4d4d4d4d4d4d4", "e5e5e5e5e5e5e5e5"];
    const { router, sent, put } = setup("全都给你 " + ids.map((i) => `[img:${i}]`).join(" "));
    const files = ids.map(put);
    await ask(router);
    expect(images(sent[0].segs).map((i) => i.file)).toEqual(files.slice(0, 3));
    expect(text(sent[0].segs)).toBe("全都给你");
  });
  test("max_send_per_reply 可配", async () => {
    const { router, sent, put } = setup("[img:a1a1a1a1a1a1a1a1][img:b2b2b2b2b2b2b2b2]", { ai: { images: { max_send_per_reply: 1 } } });
    put("a1a1a1a1a1a1a1a1");
    put("b2b2b2b2b2b2b2b2");
    await ask(router);
    expect(images(sent[0].segs)).toHaveLength(1);
  });
  test("同一个 id 写多次只发一张", async () => {
    const { router, sent, put } = setup("[img:a1a1a1a1a1a1a1a1] 再来一次 [img:a1a1a1a1a1a1a1a1]");
    put("a1a1a1a1a1a1a1a1");
    await ask(router);
    expect(images(sent[0].segs)).toHaveLength(1);
  });
  test("不存在的 id / 路径穿越 / 大写 / 目录外的符号链接 → 都不发图，文字照发", async () => {
    const { router, sent, root, outDir } = setup("看这个 [img:ffffffffffffffff] [img:../secret] [img:0123456789ABCDEF] [img:eeeeeeeeeeeeeeee] [img:/etc/passwd]");
    writeFileSync(path.join(root, "secret.png"), PNG);
    symlinkSync(path.join(root, "secret.png"), path.join(outDir, "eeeeeeeeeeeeeeee.png"));
    await ask(router);
    expect(images(sent[0].segs)).toHaveLength(0);
    expect(text(sent[0].segs)).toBe("看这个");
  });
  test("无效标记占掉的名额不影响后面有效的图", async () => {
    const { router, sent, put } = setup("[img:ffffffffffffffff][img:a1a1a1a1a1a1a1a1]");
    const f = put("a1a1a1a1a1a1a1a1");
    await ask(router);
    expect(images(sent[0].segs).map((i) => i.file)).toEqual([f]);
  });
  test("Markdown 包裹的标记（**[img:…]**、[x](url) 旁边）仍能提取且不留残渣", async () => {
    const { router, sent, put } = setup("**这是图** [详情](https://example.com/p) **[img:a1a1a1a1a1a1a1a1]**");
    put("a1a1a1a1a1a1a1a1");
    await ask(router);
    expect(images(sent[0].segs)).toHaveLength(1);
    expect(text(sent[0].segs)).toBe("这是图 详情 https://example.com/p");
  });
  test("没配 outImagesDir → 忽略标记（不发图，也不把标记发出去）", async () => {
    const { router, sent, put } = setup("喏 [img:a1a1a1a1a1a1a1a1]", {}, false);
    put("a1a1a1a1a1a1a1a1");
    await ask(router);
    expect(images(sent[0].segs)).toHaveLength(0);
    expect(text(sent[0].segs)).toBe("喏");
  });
  test("max_send_per_reply = 0 → 不发网络图", async () => {
    const { router, sent, put } = setup("喏 [img:a1a1a1a1a1a1a1a1]", { ai: { images: { max_send_per_reply: 0 } } });
    put("a1a1a1a1a1a1a1a1");
    await ask(router);
    expect(images(sent[0].segs)).toHaveLength(0);
  });
  test("[meme:] 和 [img:] 可以同时存在，互不影响（表情包不存在时不报错）", async () => {
    const { router, sent, put } = setup("哈哈 [meme:happy] [img:a1a1a1a1a1a1a1a1]");
    const f = put("a1a1a1a1a1a1a1a1");
    await ask(router);
    expect(text(sent[0].segs)).toBe("哈哈");
    expect(images(sent[0].segs).map((i) => i.file)).toEqual([f]);
  });
  test("普通回复（无标记）行为不变", async () => {
    const { router, sent } = setup("晚上好啊 (･_･)");
    await ask(router);
    expect(sent[0].segs.map((s) => s.type)).toEqual(["reply", "text"]);
  });
  test("回复里的标记不会进入聊天历史", async () => {
    const { router, put } = setup("喏 [img:a1a1a1a1a1a1a1a1]");
    put("a1a1a1a1a1a1a1a1");
    await ask(router);
    const lines = router.history.takeSince("qq:group:10001", 20, false);
    expect(lines.some((l) => l.text.includes("img:"))).toBe(false);
  });
});

describe("提示词 / 输出规则", () => {
  const rules = readFileSync(path.join(import.meta.dir, "..", "yomi", "output-rules.md"), "utf8");
  test("规则里写明搜图 → 发图 → 原样带标记，并限制张数", () => {
    expect(rules).toContain("meow_image_search");
    expect(rules).toContain("meow_image_send");
    expect(rules).toContain("[img:");
    expect(rules).toContain("最多 3 张");
    const prompt = buildSystemPrompt(testConfig(), "人设", rules);
    expect(prompt).toContain("meow_image_send");
  });
});
