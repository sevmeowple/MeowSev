import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanupImages, collectTurnImages, downloadImage, sniffImage, thumbnailCandidateUrl, type ImageFetchOptions } from "../src/ai/images";
import { buildTurnText, imageNote } from "../src/ai/prompt";
import { parseMilkyEvent } from "../src/adapter/milkyParse";
import { YomiBackend, type Exec } from "../src/ai/yomi";
import { Router } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import type { AiBackend, AiTurn } from "../src/ai/types";
import type { OutSegment } from "../src/adapter/types";
import { msg, testConfig } from "./helpers";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2]);
const GIF = new TextEncoder().encode("GIF89a....");
const WEBP = new TextEncoder().encode("RIFF\0\0\0\0WEBPVP8 ");

function fakeFetch(routes: Record<string, { body?: Uint8Array; type?: string; status?: number; len?: number }>, seen: { url: string; proxy?: unknown }[] = []): typeof fetch {
  return (async (input: any, init?: any) => {
    const url = String(input);
    seen.push({ url, proxy: init?.proxy });
    const r = routes[url];
    if (!r) throw new Error("connect failed");
    const headers: Record<string, string> = {};
    if (r.type) headers["content-type"] = r.type;
    if (r.len !== undefined) headers["content-length"] = String(r.len);
    return new Response(r.body ? new Blob([r.body as BlobPart]) : null, { status: r.status ?? 200, headers });
  }) as unknown as typeof fetch;
}

function opts(over: Partial<ImageFetchOptions> = {}): ImageFetchOptions {
  return { dir: mkdtempSync(path.join(tmpdir(), "meow-img-")), maxBytes: 1024, maxCount: 4, timeoutMs: 1000, ...over };
}

describe("sniffImage", () => {
  test("按文件头识别格式", () => {
    expect(sniffImage(PNG)?.mime).toBe("image/png");
    expect(sniffImage(JPG)?.mime).toBe("image/jpeg");
    expect(sniffImage(GIF)?.mime).toBe("image/gif");
    expect(sniffImage(WEBP)?.mime).toBe("image/webp");
    expect(sniffImage(new TextEncoder().encode("<html>"))).toBeNull();
  });
});

describe("downloadImage", () => {
  test("下载并按真实格式命名", async () => {
    const o = opts({ fetchImpl: fakeFetch({ "https://x/a": { body: PNG, type: "image/jpeg" } }) });
    const img = await downloadImage("https://x/a", o);
    expect(img?.mime).toBe("image/png");
    expect(img?.path.endsWith(".png")).toBe(true);
    expect(existsSync(img!.path)).toBe(true);
  });
  test("拒绝：非图片类型 / 非图片内容 / 过大 / HTTP 错误 / 非 http", async () => {
    const big = new Uint8Array(2000).fill(1);
    big.set(PNG);
    const o = opts({
      fetchImpl: fakeFetch({
        "https://x/html": { body: new TextEncoder().encode("<html>"), type: "text/html" },
        "https://x/fake": { body: new TextEncoder().encode("not an image"), type: "image/png" },
        "https://x/big": { body: big, type: "image/png" },
        "https://x/biglen": { body: PNG, type: "image/png", len: 99999 },
        "https://x/404": { status: 404 },
      }),
    });
    for (const u of ["https://x/html", "https://x/fake", "https://x/big", "https://x/biglen", "https://x/404", "file:///etc/passwd", "ftp://x/y"]) {
      expect(await downloadImage(u, o)).toBeNull();
    }
    expect(readdirSync(o.dir)).toHaveLength(0);
  });
  test("直连失败后走代理", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    let n = 0;
    const f = (async (input: any, init?: any) => {
      seen.push({ url: String(input), proxy: init?.proxy });
      if (++n === 1) throw new Error("timeout");
      return new Response(new Blob([JPG as BlobPart]), { headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    const img = await downloadImage("https://x/a", opts({ fetchImpl: f, proxy: "http://127.0.0.1:7890" }));
    expect(img?.mime).toBe("image/jpeg");
    expect(seen.map((s) => s.proxy)).toEqual([undefined, "http://127.0.0.1:7890"]);
  });
});

describe("thumbnailCandidateUrl", () => {
  const nt = "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=EhSBWe4G0TQW&spec=0&rkey=CAISMNp-JwRb7xzE";
  test("NT 原图 spec=0 改成 spec=720，其它参数原样保留", () => {
    expect(thumbnailCandidateUrl(nt)).toBe(nt.replace("spec=0", "spec=720"));
    const first = "https://multimedia.nt.qq.com.cn/download?spec=0&appid=1407";
    expect(thumbnailCandidateUrl(first)).toBe("https://multimedia.nt.qq.com.cn/download?spec=720&appid=1407");
  });
  test("已经不是 spec=0 的 NT 链接不改", () => {
    expect(thumbnailCandidateUrl(nt.replace("spec=0", "spec=720"))).toBeNull();
    expect(thumbnailCandidateUrl(nt.replace("spec=0", "spec=198"))).toBeNull();
    expect(thumbnailCandidateUrl(nt.replace("&spec=0", ""))).toBeNull();
  });
  test("gchat.qpic.cn 末尾 /0 改成 /720，非 /0 不改", () => {
    const g = "https://gchat.qpic.cn/gchatpic_new/1/2-3-ABC/0?term=255&is_origin=0";
    expect(thumbnailCandidateUrl(g)).toBe("https://gchat.qpic.cn/gchatpic_new/1/2-3-ABC/720?term=255&is_origin=0");
    expect(thumbnailCandidateUrl(g.replace("/0?", "/720?"))).toBeNull();
  });
  test("非 QQ 链接、伪造域名、非法 URL 不改", () => {
    for (const u of [
      "https://x/a?spec=0",
      "https://multimedia.nt.qq.com.cn.evil.com/download?spec=0",
      "https://example.com/gchat.qpic.cn/a/0",
      "file:///multimedia.nt.qq.com.cn/a?spec=0",
      "not a url",
    ]) {
      expect(thumbnailCandidateUrl(u)).toBeNull();
    }
  });
});

describe("downloadImage 缩略图优先", () => {
  const nt = "https://multimedia.nt.qq.com.cn/download?appid=1407&fileid=abc&spec=0&rkey=r";
  const thumb = nt.replace("spec=0", "spec=720");
  test("缩略图成功时只下载缩略图", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    const o = opts({ fetchImpl: fakeFetch({ [thumb]: { body: JPG, type: "image/jpeg" }, [nt]: { body: PNG, type: "image/png" } }, seen) });
    const img = await downloadImage(nt, o);
    expect(img?.mime).toBe("image/jpeg");
    expect(seen.map((s) => s.url)).toEqual([thumb]);
  });
  test("缩略图 HTTP 错误时回退原图", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    const o = opts({ fetchImpl: fakeFetch({ [thumb]: { status: 400 }, [nt]: { body: PNG, type: "image/png" } }, seen) });
    const img = await downloadImage(nt, o);
    expect(img?.mime).toBe("image/png");
    expect(seen.map((s) => s.url)).toEqual([thumb, nt]);
  });
  test("缩略图超时 / 网络错误时回退原图", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    const o = opts({ fetchImpl: fakeFetch({ [nt]: { body: PNG, type: "image/png" } }, seen) });
    const img = await downloadImage(nt, o);
    expect(img?.mime).toBe("image/png");
    expect(seen.map((s) => s.url)).toEqual([thumb, nt]);
  });
  test("缩略图返回非图片内容时回退原图", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    const o = opts({
      fetchImpl: fakeFetch({
        [thumb]: { body: new TextEncoder().encode('{"retcode":-5503037}'), type: "application/json" },
        [nt]: { body: PNG, type: "image/png" },
      }, seen),
    });
    expect((await downloadImage(nt, o))?.mime).toBe("image/png");
    expect(seen.map((s) => s.url)).toEqual([thumb, nt]);
    const o2 = opts({ fetchImpl: fakeFetch({ [thumb]: { body: new TextEncoder().encode("junk"), type: "image/jpeg" }, [nt]: { body: PNG } }) });
    expect((await downloadImage(nt, o2))?.mime).toBe("image/png");
  });
  test("缩略图失败后回退原图，原图仍保留代理重试", async () => {
    const seen: { url: string; proxy?: unknown }[] = [];
    const f = (async (input: any, init?: any) => {
      const url = String(input);
      seen.push({ url, proxy: init?.proxy });
      if (url === thumb || !init?.proxy) throw new Error("timeout");
      return new Response(new Blob([JPG as BlobPart]), { headers: { "content-type": "image/jpeg" } });
    }) as unknown as typeof fetch;
    const img = await downloadImage(nt, opts({ fetchImpl: f, proxy: "http://127.0.0.1:7890" }));
    expect(img?.mime).toBe("image/jpeg");
    expect(seen).toEqual([
      { url: thumb, proxy: undefined },
      { url: thumb, proxy: "http://127.0.0.1:7890" },
      { url: nt, proxy: undefined },
      { url: nt, proxy: "http://127.0.0.1:7890" },
    ]);
  });
  test("缩略图和原图都失败时返回 null", async () => {
    const o = opts({ fetchImpl: fakeFetch({}) });
    expect(await downloadImage(nt, o)).toBeNull();
    expect(readdirSync(o.dir)).toHaveLength(0);
  });
  test("gchat 链接同样先试 /720", async () => {
    const g = "https://gchat.qpic.cn/gchatpic_new/1/2-3-ABC/0?term=2";
    const seen: { url: string; proxy?: unknown }[] = [];
    const o = opts({ fetchImpl: fakeFetch({ [g.replace("/0?", "/720?")]: { body: PNG, type: "image/png" } }, seen) });
    expect((await downloadImage(g, o))?.mime).toBe("image/png");
    expect(seen.map((s) => s.url)).toEqual([g.replace("/0?", "/720?")]);
  });
});

describe("collectTurnImages", () => {
  const routes = Object.fromEntries(
    ["a", "b", "c", "d", "e", "q1", "q2"].map((k) => [`https://x/${k}`, { body: PNG, type: "image/png" }]),
  );
  test("当前消息优先，总数不超过上限，去重", async () => {
    const o = opts({ maxCount: 4, fetchImpl: fakeFetch(routes) });
    const r = await collectTurnImages(["https://x/a", "https://x/b", "https://x/a", "https://x/c"], ["https://x/q1", "https://x/c", "https://x/q2"], o);
    expect(r.own).toHaveLength(3);
    expect(r.quoted).toHaveLength(1);
    expect(r.skipped).toBe(1); // q2 超出名额；重复的 a 和 c 不算
  });
  test("下载失败计入 skipped，不影响其他图", async () => {
    const o = opts({ fetchImpl: fakeFetch({ "https://x/a": { body: PNG, type: "image/png" } }) });
    const r = await collectTurnImages(["https://x/a", "https://x/missing"], [], o);
    expect(r.own).toHaveLength(1);
    expect(r.skipped).toBe(1);
  });
});

describe("cleanupImages", () => {
  test("只删超过保留时间的文件", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "meow-img-"));
    writeFileSync(path.join(dir, "old.png"), "x");
    writeFileSync(path.join(dir, "new.png"), "x");
    const old = new Date(Date.now() - 10 * 3600 * 1000);
    utimesSync(path.join(dir, "old.png"), old, old);
    expect(cleanupImages(dir, 6 * 3600 * 1000)).toBe(1);
    expect(readdirSync(dir)).toEqual(["new.png"]);
    expect(cleanupImages("/nonexistent-dir", 1)).toBe(0);
  });
});

const ev = (segments: any[]) => ({
  time: 1765400000, self_id: 2314554773, event_type: "message_receive",
  data: { message_scene: "group", peer_id: 10001, message_seq: 9, sender_id: 20002, time: 1765400000, segments, group_member: { nickname: "小明" } },
});

describe("Milky 图片解析", () => {
  test("当前消息和被回复消息里的图片分开收集", () => {
    const m = parseMilkyEvent(ev([
      { type: "reply", data: { message_seq: 1, sender_id: 2314554773, time: 1, segments: [
        { type: "text", data: { text: "看这个" } },
        { type: "image", data: { resource_id: "r1", temp_url: "https://multimedia.nt.qq.com.cn/q1", sub_type: "normal" } },
      ] } },
      { type: "text", data: { text: "这是啥" } },
      { type: "image", data: { resource_id: "r2", temp_url: "https://multimedia.nt.qq.com.cn/own1", sub_type: "sticker" } },
    ]));
    expect(m?.imageUrls).toEqual(["https://multimedia.nt.qq.com.cn/own1"]);
    expect(m?.quotedImageUrls).toEqual(["https://multimedia.nt.qq.com.cn/q1"]);
    expect(m?.text).toBe("这是啥[动画表情]");
    expect(m?.quotedText).toBe("看这个[图片]");
  });
  test("没有图片时是空数组；回复段里缺 segments 也不报错", () => {
    const m = parseMilkyEvent(ev([{ type: "reply", data: { message_seq: 1, sender_id: 5, time: 1, segments: [] } }, { type: "text", data: { text: "x" } }]));
    expect(m?.imageUrls).toEqual([]);
    expect(m?.quotedImageUrls).toEqual([]);
  });
});

describe("turn 文本里的图片说明", () => {
  test("imageNote", () => {
    expect(imageNote()).toBe("");
    expect(imageNote({ own: 0, quoted: 0, skipped: 0 })).toBe("");
    expect(imageNote({ own: 2, quoted: 0, skipped: 0 })).toBe("[附带当前消息的 2 张图片（已附在本条消息后面）]");
    expect(imageNote({ own: 1, quoted: 1, skipped: 1 })).toContain("当前消息的 1 张图片、被回复消息里的 1 张图片（按这个顺序附在本条消息后面）");
    expect(imageNote({ own: 1, quoted: 1, skipped: 1 })).toContain("另有 1 张图片没能读取");
  });
  test("只有图片、没有文字时不再写「只 @ 了你」", () => {
    const t = buildTurnText(msg({ userName: "小明" }), "", [], { own: 1, quoted: 0, skipped: 0 });
    expect(t).not.toContain("只 @ 了你");
    expect(t).toContain("[附带当前消息的 1 张图片");
    expect(buildTurnText(msg(), "", [])).toContain("只 @ 了你");
  });
});

describe("YomiBackend 带图", () => {
  test("非 unix:// socket 无法直连时：send_message 的 image_url data URL 走 stdin（小载荷）", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "meow-yomi-img-"));
    const file = path.join(dir, "a.png");
    writeFileSync(file, PNG);
    const calls: { args: string[]; stdin?: string }[] = [];
    let sent = false;
    const exec: Exec = async (args, o) => {
      calls.push({ args, stdin: o.stdin });
      const ok = (x: unknown) => ({ code: 0, stdout: JSON.stringify(x), stderr: "" });
      if (args[2] === "create_session") return ok({ session_id: "s1" });
      if (args[2] === "list_messages")
        return ok(sent ? [{ kind: "user" }, { kind: "assistant", content: [{ type: "text", text: "一张图" }] }] : []);
      if (args[2] === "get_session") return ok({ phase: "idle" });
      if (args[2] === "send_message") { sent = true; return ok(null); }
      return ok(null);
    };
    const b = new YomiBackend({ bin: "yomi", config: "/c", socket: "ws://127.0.0.1:1", dataDir: path.join(dir, "y"), workDir: path.join(dir, "w"), mapFile: path.join(dir, "m.json"), pollIntervalMs: 1, exec });
    const reply = await b.chat({ key: "g", text: "看图", images: [{ path: file, mime: "image/png" }] }, 3000);
    expect(reply).toBe("一张图");
    const send = calls.find((c) => c.args[2] === "send_message")!;
    expect(send.args).toEqual(["rpc", "--compact", "send_message"]);
    const body = JSON.parse(send.stdin!);
    expect(body.session_id).toBe("s1");
    expect(body.blocks[0]).toEqual({ type: "text", text: "看图" });
    expect(body.blocks[1].type).toBe("image_url");
    expect(body.blocks[1].image_url.url).toBe(`data:image/png;base64,${Buffer.from(PNG).toString("base64")}`);
    expect(calls.some((c) => c.args[0] === "session" && c.args[1] === "send")).toBe(false);
  });
});

const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");
class FakeAi implements AiBackend {
  name = "fake";
  turns: AiTurn[] = [];
  failWithImages = false;
  async ping() { return true; }
  async chat(turn: AiTurn) {
    this.turns.push(turn);
    if (this.failWithImages && turn.images?.length) throw new Error("model rejected image");
    return "这是一只猫";
  }
  async reset() { return true; }
}

function setup(ai = new FakeAi()) {
  const sent: OutSegment[][] = [];
  const fetched: { own: string[]; quoted: string[] }[] = [];
  const router = new Router({
    config: testConfig({ ai: { user_cooldown_secs: 0 } }),
    adapter: { send: async (_t, segs) => void sent.push(segs), selfId: () => "2314554773" },
    commands: createCommands(memes),
    ai,
    memes,
    fetchImages: async (own, quoted) => {
      fetched.push({ own, quoted });
      return {
        own: own.map((u) => ({ path: `/tmp/${u.split("/").pop()}.png`, mime: "image/png", bytes: 1 })),
        quoted: quoted.map((u) => ({ path: `/tmp/${u.split("/").pop()}.png`, mime: "image/png", bytes: 1 })),
        skipped: 0,
      };
    },
  });
  return { router, ai, sent, fetched };
}

describe("Router 图片", () => {
  test("喵喵 + 图片 → 取图并附在 AI 轮次上", async () => {
    const { router, ai, fetched } = setup();
    await router.handle(msg({ text: "喵喵 这是啥[图片]", imageUrls: ["https://x/a"], quotedImageUrls: ["https://x/q"] }));
    expect(fetched).toEqual([{ own: ["https://x/a"], quoted: ["https://x/q"] }]);
    expect(ai.turns[0].images?.map((i) => i.path)).toEqual(["/tmp/a.png", "/tmp/q.png"]);
    expect(ai.turns[0].text).toContain("[附带当前消息的 1 张图片、被回复消息里的 1 张图片");
  });
  test("只发「喵喵」+ 一张图也能触发", async () => {
    const { router, ai, sent } = setup();
    await router.handle(msg({ text: "喵喵[图片]", imageUrls: ["https://x/a"] }));
    expect(ai.turns).toHaveLength(1);
    expect(ai.turns[0].images).toHaveLength(1);
    expect(sent).toHaveLength(1);
  });
  test("普通群聊（不触发 AI）的图片不会被下载", async () => {
    const { router, ai, fetched } = setup();
    await router.handle(msg({ text: "[图片]", imageUrls: ["https://x/a"] }));
    expect(fetched).toHaveLength(0);
    expect(ai.turns).toHaveLength(0);
  });
  test("回复机器人的图片消息（@ 逻辑）触发 AI 并带图", async () => {
    const { router, ai } = setup();
    await router.handle(msg({ text: "[图片]", imageUrls: ["https://x/a"], mentionsSelf: true }));
    expect(ai.turns[0].images).toHaveLength(1);
  });
  test("带图失败时退回纯文字重试", async () => {
    const ai = new FakeAi();
    ai.failWithImages = true;
    const { router, sent } = setup(ai);
    await router.handle(msg({ text: "喵喵 这是啥", imageUrls: ["https://x/a"] }));
    expect(ai.turns).toHaveLength(2);
    expect(ai.turns[1].images).toBeUndefined();
    expect(ai.turns[1].text).toContain("另有 1 张图片没能读取");
    expect(sent).toHaveLength(1);
    expect((sent[0].find((s) => s.type === "text") as any).text).toBe("这是一只猫");
  });
  test("ai.images.enabled=false 时不取图", async () => {
    const sent: OutSegment[][] = [];
    const fetched: string[] = [];
    const ai = new FakeAi();
    const router = new Router({
      config: testConfig({ ai: { user_cooldown_secs: 0, images: { enabled: false } } }),
      adapter: { send: async (_t, s) => void sent.push(s), selfId: () => "1" },
      commands: createCommands(memes), ai, memes,
      fetchImages: async (o) => { fetched.push(...o); return { own: [], quoted: [], skipped: 0 }; },
    });
    await router.handle(msg({ text: "喵喵 看", imageUrls: ["https://x/a"] }));
    expect(fetched).toHaveLength(0);
    expect(ai.turns[0].images).toEqual([]);
  });
});

import { parseCommand } from "../src/router/parse";
describe("parseCommand 与图片", () => {
  test("「喵喵」紧跟图片占位也算叫它；「喵喵叫」仍然不算", () => {
    expect(parseCommand("喵喵[图片]", ["喵喵"])?.rest).toBe("[图片]");
    expect(parseCommand("喵喵 [图片]", ["喵喵"])?.rest).toBe("[图片]");
    expect(parseCommand("喵喵[动画表情]", ["喵喵"])?.rest).toBe("[动画表情]");
    expect(parseCommand("喵喵叫", ["喵喵"])).toBeNull();
  });
});
