import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ChatHistory } from "../src/ai/history";
import { Router } from "../src/router/router";
import { createApp, createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import type { AiBackend, AiTurn } from "../src/ai/types";
import { msg, testConfig } from "./helpers";

const dirs: string[] = [];
function tmpDb() {
  const d = mkdtempSync(path.join(tmpdir(), "meowsev-history-"));
  dirs.push(d);
  return { dir: d, file: path.join(d, "meowsev.db") };
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const line = (i: number, fromBot = false) => ({ time: 1000 + i, userId: `u${i}`, userName: `n${i}`, text: `t${i}`, ...(fromBot ? { fromBot: true } : {}) });
const texts = (ls: { text: string }[]) => ls.map((l) => l.text);

describe("ChatHistory (SQLite)", () => {
  test("默认内存模式", () => {
    const h = new ChatHistory();
    expect(h.dbPath).toBe(":memory:");
    h.push("k", line(1));
    expect(texts(h.takeSince("k", 10, false))).toEqual(["t1"]);
    h.close();
  });

  test("takeSince：上次 take 之后的消息，排除当前触发消息，过滤机器人", () => {
    const h = new ChatHistory({ capacity: 60 });
    const k = "qq:group:1";
    h.push(k, line(1));
    h.push(k, line(2));
    h.push(k, line(3, true)); // 机器人回复
    h.push(k, line(4));
    h.push(k, line(5)); // 当前触发
    expect(texts(h.takeSince(k, 12, true))).toEqual(["t1", "t2", "t4"]);
    // 再来一条触发
    h.push(k, line(6));
    expect(texts(h.takeSince(k, 12, true))).toEqual([]);
    h.push(k, line(7));
    h.push(k, line(8));
    expect(h.takeSince(k, 12, false).map((l) => l.text)).toEqual(["t7", "t8"]);
    h.close();
  });

  test("limit 取最后几条", () => {
    const h = new ChatHistory();
    for (let i = 1; i <= 5; i++) h.push("k", line(i));
    expect(texts(h.takeSince("k", 2, true))).toEqual(["t3", "t4"]);
    h.close();
  });

  test("每个会话最多保留 capacity 条", () => {
    const { file } = tmpDb();
    const h = new ChatHistory({ capacity: 3, dbPath: file });
    for (let i = 1; i <= 10; i++) h.push("k", line(i));
    expect(texts(h.takeSince("k", 99, false))).toEqual(["t8", "t9", "t10"]);
    const db = new Database(file, { readonly: true });
    expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM chat_history").get()?.c).toBe(3);
    db.close();
    h.close();
  });

  test("会话之间相互独立", () => {
    const h = new ChatHistory();
    h.push("a", line(1));
    h.push("b", line(2));
    expect(texts(h.takeSince("a", 9, false))).toEqual(["t1"]);
    expect(texts(h.takeSince("b", 9, false))).toEqual(["t2"]);
    h.close();
  });

  test("重启（重新打开 DB）后历史和已消费游标都还在", () => {
    const { file } = tmpDb();
    let h = new ChatHistory({ capacity: 60, dbPath: file });
    h.push("k", line(1));
    h.push("k", line(2)); // 触发 AI
    expect(texts(h.takeSince("k", 12, true))).toEqual(["t1"]);
    h.push("k", line(3, true)); // AI 回复
    h.close();

    h = new ChatHistory({ capacity: 60, dbPath: file });
    h.push("k", line(4));
    h.push("k", line(5)); // 重启后的触发消息
    // 只应看到上次回复之后的 t4（触发消息 t2 已消费，机器人 t3 被过滤）
    expect(texts(h.takeSince("k", 12, true))).toEqual(["t4"]);
    h.close();

    // 再重启一次：没有新消息 → 空
    h = new ChatHistory({ capacity: 60, dbPath: file });
    expect(h.takeSince("k", 12, true)).toEqual([]);
    h.push("k", line(6));
    expect(h.takeSince("k", 12, false).map((l) => l.text)).toEqual(["t6"]);
    h.close();
  });

  test("重启后裁剪仍然生效", () => {
    const { file } = tmpDb();
    let h = new ChatHistory({ capacity: 4, dbPath: file });
    for (let i = 1; i <= 3; i++) h.push("k", line(i));
    h.close();
    h = new ChatHistory({ capacity: 4, dbPath: file });
    for (let i = 4; i <= 7; i++) h.push("k", line(i));
    expect(texts(h.takeSince("k", 99, false))).toEqual(["t4", "t5", "t6", "t7"]);
    h.close();
  });

  test("clear 删除该会话的记录和游标，不影响其他会话", () => {
    const { file } = tmpDb();
    let h = new ChatHistory({ dbPath: file });
    h.push("a", line(1));
    h.push("b", line(2));
    h.takeSince("a", 9, false);
    h.clear("a");
    h.close();
    h = new ChatHistory({ dbPath: file });
    h.push("a", line(3));
    expect(texts(h.takeSince("a", 9, false))).toEqual(["t3"]);
    expect(texts(h.takeSince("b", 9, false))).toEqual(["t2"]);
    const db = new Database(file, { readonly: true });
    expect(db.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM chat_history_cursor WHERE session_key = 'b'").get()?.c).toBe(1);
    db.close();
    h.close();
  });

  test("磁盘 DB 开启 WAL", () => {
    const { file } = tmpDb();
    const h = new ChatHistory({ dbPath: file });
    h.push("k", line(1));
    h.close();
    expect(existsSync(file)).toBe(true);
    const db = new Database(file, { readonly: true });
    expect((db.query("PRAGMA journal_mode").get() as any).journal_mode).toBe("wal");
    db.close();
  });
});

class FakeAi implements AiBackend {
  name = "fake";
  turns: AiTurn[] = [];
  async ping() { return true; }
  async chat(turn: AiTurn) { this.turns.push(turn); return "喵"; }
  async reset() { return true; }
}

describe("Router + SQLite 历史", () => {
  test("重启后 AI 仍能看到上次回复之后群里的新消息", async () => {
    const { file } = tmpDb();
    const run = async (fn: (router: Router, ai: FakeAi) => Promise<void>) => {
      const history = new ChatHistory({ capacity: 60, dbPath: file });
      const ai = new FakeAi();
      const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");
      const router = new Router({
        config: testConfig({ ai: { user_cooldown_secs: 0, session_mode: "persistent" } }),
        adapter: { send: async () => {}, selfId: () => "1" },
        commands: createCommands(memes),
        ai,
        history,
      });
      await fn(router, ai);
      history.close();
    };
    await run(async (router) => {
      await router.handle(msg({ text: "重启前闲聊A" }));
      await router.handle(msg({ text: "喵喵 在吗" }));
    });
    await run(async (router, ai) => {
      await router.handle(msg({ text: "重启后闲聊B" }));
      await router.handle(msg({ text: "喵喵 刚才说啥" }));
      const t = ai.turns[0].text;
      expect(t).toContain("重启后闲聊B");
      expect(t).not.toContain("重启前闲聊A");
      expect(t).not.toContain("喵喵 在吗");
    });
  });

  test("createApp 把历史存到 data_dir/meowsev.db", () => {
    const { dir } = tmpDb();
    const app = createApp(testConfig({ storage: { data_dir: dir } }));
    expect(app.history.dbPath).toBe(path.join(dir, "meowsev.db"));
    app.history.push("k", line(1));
    app.history.close();
    expect(existsSync(path.join(dir, "meowsev.db"))).toBe(true);
  });
});
