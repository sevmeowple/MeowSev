import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Router } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import { ChatHistory } from "../src/ai/history";
import { YomiBackend, type Exec } from "../src/ai/yomi";
import { DEFAULT_CONFIG, validateConfig } from "../src/config";
import type { AiBackend, AiTurn } from "../src/ai/types";
import type { OutSegment } from "../src/adapter/types";
import { msg, testConfig } from "./helpers";

const KEY = "qq:group:10001";
const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");

class FakeAi implements AiBackend {
  name = "fake";
  turns: AiTurn[] = [];
  resets: string[] = [];
  fail: ((turn: AiTurn, n: number) => boolean) | null = null;
  constructor(public answer = "好的") {}
  async ping() { return true; }
  async chat(turn: AiTurn) {
    this.turns.push(turn);
    if (this.fail?.(turn, this.turns.length)) throw new Error("model rejected image");
    return this.answer;
  }
  async reset(key: string) { this.resets.push(key); return true; }
}

function setup(aiCfg: Record<string, unknown> = {}, extra: Record<string, unknown> = {}, ai = new FakeAi()) {
  const sent: OutSegment[][] = [];
  let t = 1765400000;
  const history = new ChatHistory({ capacity: 60 });
  const router = new Router({
    config: testConfig({ ai: { user_cooldown_secs: 0, ...aiCfg }, ...extra }),
    adapter: { send: async (_t, segs) => void sent.push(segs), selfId: () => "2314554773" },
    commands: createCommands(memes),
    ai,
    memes,
    history,
    now: () => (t += 1000),
  });
  return { router, ai, history, sent };
}
const ctxLines = (text: string) => (text.match(/<group_chat>[\s\S]*?<\/group_chat>/)?.[0] ?? "").split("\n").filter((l) => l.startsWith("["));

describe("配置", () => {
  test("默认 per_turn + 15 条", () => {
    expect(DEFAULT_CONFIG.ai.session_mode).toBe("per_turn");
    expect(DEFAULT_CONFIG.ai.history_lines).toBe(15);
    expect(validateConfig(testConfig())).toEqual([]);
  });
  test("校验 session_mode / history_lines", () => {
    expect(validateConfig(testConfig({ ai: { session_mode: "forever" } })).join()).toContain("ai.session_mode");
    expect(validateConfig(testConfig({ ai: { history_lines: 0 } })).join()).toContain("ai.history_lines");
    expect(validateConfig(testConfig({ ai: { history_lines: 2.5 } })).join()).toContain("ai.history_lines");
    expect(validateConfig(testConfig({ ai: { history_lines: 61 } })).join()).toContain("history_capacity");
    expect(validateConfig(testConfig({ ai: { session_mode: "persistent", history_lines: 60 } }))).toEqual([]);
  });
});

describe("ChatHistory.recent", () => {
  const l = (i: number, fromBot = false) => ({ time: 1000 + i, userId: `u${i}`, userName: `n${i}`, text: `t${i}`, ...(fromBot ? { fromBot: true } : {}) });
  test("固定取最近 N 条，含 bot，排除最后一条，重复取不变（不动游标）", () => {
    const h = new ChatHistory({ capacity: 60 });
    for (let i = 1; i <= 6; i++) h.push("k", l(i, i === 4));
    const t = (xs: { text: string }[]) => xs.map((x) => x.text);
    expect(t(h.recent("k", 3, true))).toEqual(["t3", "t4", "t5"]);
    expect(t(h.recent("k", 3, true))).toEqual(["t3", "t4", "t5"]);
    expect(h.recent("k", 3, true)[1].fromBot).toBe(true);
    expect(t(h.recent("k", 99, false))).toEqual(["t1", "t2", "t3", "t4", "t5", "t6"]);
    expect(h.recent("none", 5)).toEqual([]);
    h.push("one", l(1));
    expect(h.recent("one", 5, true)).toEqual([]);
    h.close();
  });
});

describe("Router per_turn", () => {
  test("每轮 fresh=true，上下文是最近 15 条（含 bot 回复），不含当前消息，也不会重复", async () => {
    const { router, ai } = setup();
    for (let i = 1; i <= 20; i++) await router.handle(msg({ text: `闲聊${i}`, userId: "9", userName: "路人" }));
    await router.handle(msg({ text: "喵喵 现在几点" }));
    const t1 = ai.turns[0];
    expect(t1.fresh).toBe(true);
    const lines1 = ctxLines(t1.text);
    expect(lines1).toHaveLength(15);
    expect(lines1[0]).toContain("闲聊6");
    expect(lines1[14]).toContain("闲聊20");
    expect(t1.text.match(/现在几点/g)).toHaveLength(1);

    // 第二轮：bot 上一句回复要出现在上下文里，且上下文不会因为「上次回复之后」被截断
    await router.handle(msg({ text: "哈哈", userId: "8", userName: "小红" }));
    await router.handle(msg({ text: "喵喵 再说一遍" }));
    const t2 = ai.turns[1];
    expect(t2.fresh).toBe(true);
    const lines2 = ctxLines(t2.text);
    expect(lines2).toHaveLength(15);
    expect(lines2.some((l) => l.includes("喵喵(2314554773): 好的"))).toBe(true);
    expect(lines2.some((l) => l.includes("小红(8): 哈哈"))).toBe(true);
    expect(lines2.some((l) => l.includes("现在几点"))).toBe(true); // 上一轮的触发消息仍在窗口里
    expect(t2.text.match(/再说一遍/g)).toHaveLength(1);
  });

  test("history_lines 可配", async () => {
    const { router, ai } = setup({ history_lines: 3 });
    for (let i = 1; i <= 6; i++) await router.handle(msg({ text: `m${i}` }));
    await router.handle(msg({ text: "喵喵 ?" }));
    expect(ctxLines(ai.turns[0].text).map((l) => l.replace(/^.*: /, ""))).toEqual(["m4", "m5", "m6"]);
  });

  test("没有文字的触发消息（纯图片 @）不会误删上一条上下文", async () => {
    const { router, ai } = setup();
    await router.handle(msg({ text: "上一句" }));
    await router.handle(msg({ text: "", mentionsSelf: true }));
    expect(ctxLines(ai.turns[0].text)).toHaveLength(1);
    expect(ai.turns[0].text).toContain("上一句");
  });

  test("bot 回复同时进短期上下文和 chat_log 归档（from_bot），自己的话不会重复记录", async () => {
    const { router, history } = setup({}, {}, new FakeAi("在呢"));
    await router.handle(msg({ text: "喵喵 在吗" }));
    const hits = history.search(KEY, { query: "在呢" });
    expect(hits.total).toBe(1);
    const ctx = history.recent(KEY, 10, false);
    expect(ctx.map((c) => [c.userName, c.text, !!c.fromBot])).toEqual([["小明", "喵喵 在吗", false], ["喵喵", "在呢", true]]);
  });

  test("带图失败重试：重试也是 fresh，并重带会话规则", async () => {
    const ai = new FakeAi();
    ai.fail = (turn) => !!turn.images?.length;
    const router = new Router({
      config: testConfig({ ai: { user_cooldown_secs: 0 } }),
      adapter: { send: async () => {}, selfId: () => "1" },
      commands: createCommands(memes),
      ai,
      history: new ChatHistory({ capacity: 60 }),
      fetchImages: async () => ({ own: [{ path: "/tmp/a.png", mime: "image/png", bytes: 1 }], quoted: [], skipped: 0 }),
    });
    await router.handle(msg({ text: "喵喵 看图", imageUrls: ["http://x/a.png"] }));
    expect(ai.turns).toHaveLength(2);
    expect(ai.turns.map((t) => t.fresh)).toEqual([true, true]);
    expect(ai.turns[1].images).toBeUndefined();
    expect(ai.turns[1].sessionRules).toContain("QQ 群 10001");
  });

  test("persistent 模式：fresh 不置位，沿用「上次回复之后」", async () => {
    const { router, ai } = setup({ session_mode: "persistent" });
    await router.handle(msg({ text: "旧闲话AAA" }));
    await router.handle(msg({ text: "喵喵 a" }));
    await router.handle(msg({ text: "新闲话BBB" }));
    await router.handle(msg({ text: "喵喵 b" }));
    expect(ai.turns[1].fresh).toBe(false);
    expect(ai.turns[1].text).toContain("新闲话BBB");
    expect(ai.turns[1].text).not.toContain("旧闲话AAA");
  });

  test("喵喵 reset：清 AI 会话 + 短期上下文，但不动 chat_log 归档", async () => {
    const { router, ai, history } = setup({}, { bot: { admins: ["20002"] } });
    await router.handle(msg({ text: "reset前的闲聊" }));
    await router.handle(msg({ text: "喵喵 在吗" }));
    await router.handle(msg({ text: "喵喵 reset" }));
    expect(ai.resets).toEqual([KEY]);
    expect(history.recent(KEY, 20, false)).toEqual([]);
    expect(history.search(KEY, { query: "reset前的闲聊" }).total).toBe(1);
    await router.handle(msg({ text: "喵喵 重新开始" }));
    expect(ctxLines(ai.turns[ai.turns.length - 1].text)).toEqual([]);
  });
});

describe("YomiBackend fresh", () => {
  function fake(opts: { clearFails?: boolean } = {}) {
    const calls: string[][] = [];
    const sessions = new Map<string, any[]>();
    let n = 0;
    let busy = 0;
    const exec: Exec = async (args, o) => {
      calls.push(args);
      const ok = (x: unknown) => ({ code: 0, stdout: JSON.stringify(x), stderr: "" });
      if (args[0] === "rpc") {
        const method = args[2];
        const p = JSON.parse(args[3] ?? "{}");
        if (method === "create_session") { const id = `s${++n}`; sessions.set(id, []); return ok({ session_id: id }); }
        if (method === "get_session") return sessions.has(p.session_id) ? ok({ phase: busy-- > 0 ? "streaming" : "idle" }) : { code: 1, stdout: "", stderr: "nf" };
        if (method === "list_messages") return ok(sessions.get(p.session_id) ?? []);
        if (method === "clear_session") {
          if (opts.clearFails) return { code: 1, stdout: "", stderr: "boom" };
          sessions.set(p.session_id, []);
          return ok(null);
        }
      }
      if (args[0] === "session" && args[1] === "send") {
        const list = sessions.get(args[3])!;
        list.push({ id: "u", kind: "user", content: [{ type: "text", text: o.stdin }] }, { id: "a", kind: "assistant", content: [{ type: "text", text: `echo:${o.stdin}` }] });
        busy = 1;
        return { code: 0, stdout: "sent", stderr: "" };
      }
      return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
    };
    const dir = mkdtempSync(path.join(tmpdir(), "meow-fresh-"));
    const b = new YomiBackend({ bin: "yomi", config: "/c", socket: "unix:///s", dataDir: path.join(dir, "y"), workDir: path.join(dir, "w"), mapFile: path.join(dir, "m.json"), pollIntervalMs: 1, exec });
    const rpcs = () => calls.filter((a) => a[0] === "rpc").map((a) => a[2]);
    return { b, calls, sessions, dir, rpcs };
  }

  test("fresh 每轮在发送前 clear_session，复用同一个 session，规则每轮重写", async () => {
    const f = fake();
    expect(await f.b.chat({ key: "g", text: "1", sessionRules: "R1", fresh: true }, 5000)).toBe("echo:1");
    expect(await f.b.chat({ key: "g", text: "2", sessionRules: "R2", fresh: true }, 5000)).toBe("echo:2");
    expect(f.rpcs().filter((m) => m === "create_session")).toHaveLength(1);
    expect(f.rpcs().filter((m) => m === "clear_session")).toHaveLength(2);
    // 每次 clear 都发生在对应 send 之前
    const seq = f.calls.map((a) => (a[0] === "session" ? "send" : a[2])).filter((x) => x === "clear_session" || x === "send");
    expect(seq).toEqual(["clear_session", "send", "clear_session", "send"]);
    expect(f.sessions.get("s1")!.length).toBe(2); // 只有最后这一轮的 user+assistant
    expect(readFileSync(path.join(f.dir, "y/sessions/rules/s1.md"), "utf8")).toBe("R2");
  });

  test("不带 fresh 不会 clear（persistent 行为不变）", async () => {
    const f = fake();
    await f.b.chat({ key: "g", text: "1" }, 5000);
    await f.b.chat({ key: "g", text: "2" }, 5000);
    expect(f.rpcs()).not.toContain("clear_session");
    expect(f.sessions.get("s1")!.length).toBe(4);
  });

  test("clear_session 失败 → 丢掉旧映射、新建会话继续", async () => {
    const f = fake({ clearFails: true });
    expect(await f.b.chat({ key: "g", text: "x", sessionRules: "R", fresh: true }, 5000)).toBe("echo:x");
    expect(f.rpcs().filter((m) => m === "create_session")).toHaveLength(2);
    expect(JSON.parse(readFileSync(path.join(f.dir, "m.json"), "utf8"))).toEqual({ g: "s2" });
    expect(readFileSync(path.join(f.dir, "y/sessions/rules/s2.md"), "utf8")).toBe("R");
  });

  test("旧会话已被删：fresh 也能重建", async () => {
    const f = fake();
    await f.b.chat({ key: "g", text: "1", fresh: true }, 5000);
    f.sessions.delete("s1");
    expect(await f.b.chat({ key: "g", text: "2", fresh: true }, 5000)).toBe("echo:2");
  });
});
