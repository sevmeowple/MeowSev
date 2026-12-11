import { describe, expect, test } from "bun:test";
import { Router, decide } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import type { AiBackend, AiTurn } from "../src/ai/types";
import type { ChatTarget, OutSegment } from "../src/adapter/types";
import { msg, testConfig } from "./helpers";

const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");
const commands = createCommands(memes);

class FakeAi implements AiBackend {
  name = "fake";
  turns: AiTurn[] = [];
  constructor(private answer = "晚上好啊 (･_･)") {}
  async ping() { return true; }
  async chat(turn: AiTurn) { this.turns.push(turn); return this.answer; }
  async reset() { return true; }
}

function setup(over: Record<string, unknown> = {}, ai = new FakeAi()) {
  const sent: { target: ChatTarget; segs: OutSegment[] }[] = [];
  const cards: string[] = [];
  const router = new Router({
    config: testConfig({ ai: { user_cooldown_secs: 0 }, ...over }),
    adapter: { send: async (target, segs) => void sent.push({ target, segs }), selfId: () => "2314554773" },
    commands,
    ai,
    memes,
    renderCard: async (ref) => {
      cards.push(`${ref.kind}:${ref.id}`);
      return [{ type: "text", text: `card ${ref.id}` }];
    },
  });
  return { router, sent, cards, ai };
}

const texts = (segs: OutSegment[]) => segs.filter((s) => s.type === "text").map((s: any) => s.text).join("");

describe("decide", () => {
  const cfg = testConfig();
  test("已知命令", () => expect(decide(msg({ text: "喵喵 weather 合肥 蜀山" }), cfg, commands, false)).toEqual({ kind: "command", name: "weather", args: ["合肥", "蜀山"], argText: "合肥 蜀山" }));
  test("别名", () => expect(decide(msg({ text: "喵喵 天气 上海" }), cfg, commands, false)).toMatchObject({ kind: "command", name: "天气" }));
  test("未知命令交给 AI（带原文）", () => expect(decide(msg({ text: "喵喵 今天吃什么" }), cfg, commands, false)).toEqual({ kind: "ai", content: "今天吃什么" }));
  test("只叫名字也交给 AI", () => expect(decide(msg({ text: "喵喵" }), cfg, commands, false)).toEqual({ kind: "ai", content: "喵喵" }));
  test("@机器人 → AI", () => expect(decide(msg({ text: "在吗", mentionsSelf: true }), cfg, commands, false)).toEqual({ kind: "ai", content: "在吗" }));
  test("普通群聊不回", () => expect(decide(msg({ text: "哈哈哈" }), cfg, commands, false)).toEqual({ kind: "none" }));
  test("私聊 → AI；私聊只发链接时只出卡片", () => {
    expect(decide(msg({ scene: "private", text: "在吗" }), cfg, commands, false).kind).toBe("ai");
    expect(decide(msg({ scene: "private", text: "BV1xx411c7mD" }), cfg, commands, true).kind).toBe("none");
  });
  test("屏蔽用户 / 非白名单群", () => {
    expect(decide(msg({ text: "喵喵 help" }), testConfig({ bot: { blocked_users: ["20002"] } }), commands, false).kind).toBe("ignore");
    expect(decide(msg({ text: "喵喵 help" }), testConfig({ bot: { allowed_groups: ["999"] } }), commands, false).kind).toBe("ignore");
  });
});

describe("Router", () => {
  test("help 命令回复并引用原消息", async () => {
    const { router, sent } = setup();
    await router.handle(msg({ text: "喵喵 help" }));
    expect(sent).toHaveLength(1);
    expect(sent[0].segs[0]).toEqual({ type: "reply", messageId: "42" });
    expect(texts(sent[0].segs)).toContain("weather");
  });
  test("help 不显示管理员命令给普通人", async () => {
    const { router, sent } = setup();
    await router.handle(msg({ text: "喵喵 help" }));
    expect(texts(sent[0].segs)).not.toContain("reset");
  });
  test("未知命令走 AI，带上之前的群聊记录", async () => {
    const { router, sent, ai } = setup();
    await router.handle(msg({ text: "今天好冷", userName: "小红", userId: "3" }));
    await router.handle(msg({ text: "喵喵 你觉得呢" }));
    expect(ai.turns).toHaveLength(1);
    expect(ai.turns[0].key).toBe("qq:group:10001");
    expect(ai.turns[0].text).toContain("小红(3): 今天好冷");
    expect(ai.turns[0].text).toContain("你觉得呢");
    expect(ai.turns[0].sessionRules).toContain("QQ 群 10001");
    expect(texts(sent[0].segs)).toBe("晚上好啊 (･_･)");
  });
  test("群聊记录只发「上次之后」的新消息", async () => {
    const { router, ai } = setup({ ai: { user_cooldown_secs: 0, session_mode: "persistent" } });
    await router.handle(msg({ text: "第一句" }));
    await router.handle(msg({ text: "喵喵 a" }));
    await router.handle(msg({ text: "第二句" }));
    await router.handle(msg({ text: "喵喵 b" }));
    expect(ai.turns[1].text).toContain("第二句");
    expect(ai.turns[1].text).not.toContain("第一句");
  });
  test("链接出卡片且同群去重", async () => {
    const { router, sent, cards } = setup();
    await router.handle(msg({ text: "https://www.bilibili.com/video/BV1xx411c7mD" }));
    await router.handle(msg({ text: "BV1xx411c7mD 再发一次" }));
    expect(cards).toEqual(["bilibili:BV1xx411c7mD"]);
    expect(sent).toHaveLength(1);
  });
  test("关闭 B 站卡片", async () => {
    const { router, cards } = setup({ links: { bilibili: false } });
    await router.handle(msg({ text: "BV1xx411c7mD" }));
    expect(cards).toEqual([]);
  });
  test("AI 冷却", async () => {
    const { router, ai } = setup({ ai: { user_cooldown_secs: 60 } });
    await router.handle(msg({ text: "喵喵 一" }));
    await router.handle(msg({ text: "喵喵 二" }));
    expect(ai.turns).toHaveLength(1);
  });
  test("AI 回复中的 Markdown 被去掉", async () => {
    const { router, sent } = setup({}, new FakeAi("## 标题\n**重点**"));
    await router.handle(msg({ text: "喵喵 x" }));
    expect(texts(sent[0].segs)).toBe("标题\n重点");
  });
  test("AI 出错时给出友好提示", async () => {
    const bad: AiBackend = { name: "bad", ping: async () => true, chat: async () => { throw new Error("boom"); }, reset: async () => false };
    const { router, sent } = setup({}, bad as any);
    await router.handle(msg({ text: "喵喵 x" }));
    expect(texts(sent[0].segs)).toContain("稍后再试");
  });
  test("reset 仅管理员", async () => {
    const { router, sent } = setup({ bot: { admins: ["20002"] } });
    await router.handle(msg({ text: "喵喵 reset" }));
    await router.handle(msg({ text: "喵喵 reset", userId: "999" }));
    expect(texts(sent[0].segs)).toContain("忘掉");
    expect(texts(sent[1].segs)).toContain("只有管理员");
  });
  test("cat 命令发图片", async () => {
    const { router, sent } = setup();
    await router.handle(msg({ text: "喵喵 猫猫" }));
    expect(sent[0].segs.some((s) => s.type === "image")).toBe(true);
    expect(texts(sent[0].segs)).toContain("小明 的专属猫猫");
  });
});

describe("Router 历史", () => {
  test("命令消息不进入群聊上下文", async () => {
    const { router, ai } = setup();
    await router.handle(msg({ text: "喵喵 help" }));
    await router.handle(msg({ text: "喵喵 聊聊" }));
    expect(ai.turns[0].text).not.toContain("喵喵 help");
  });
});
