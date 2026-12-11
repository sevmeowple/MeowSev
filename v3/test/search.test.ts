import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { ChatHistory } from "../src/ai/history";
import { formatSearch, parseTimeArg, searchMessages, sessionKeyFor } from "../src/ai/search";
import { findTool, TOOL_SPECS } from "../src/yomi/tools";
import { renderGuardHook, renderToolManifest } from "../src/yomi/generate";
import { Router } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import { msg, testConfig } from "./helpers";

const dirs: string[] = [];
function tmp() {
  const d = mkdtempSync(path.join(tmpdir(), "meowsev-search-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const A = "qq:group:1";
const B = "qq:group:2";
const T0 = 1_765_400_000; // 任意固定时刻（unix 秒）
const mk = (key: string, h: ChatHistory, t: number, uid: string, name: string, text: string, fromBot = false) =>
  h.push(key, { time: t, userId: uid, userName: name, text, ...(fromBot ? { fromBot: true } : {}) });
const texts = (r: { hits: { text: string }[] }) => r.hits.map((x) => x.text);

describe("chat_log 迁移 / 回填", () => {
  test("旧库（只有 chat_history）打开后自动回填 chat_log 和 FTS，且幂等", () => {
    const file = path.join(tmp(), "old.db");
    const old = new Database(file, { create: true });
    old.exec(`CREATE TABLE chat_history (id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, time INTEGER NOT NULL, user_id TEXT NOT NULL, user_name TEXT NOT NULL, text TEXT NOT NULL, from_bot INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE chat_history_cursor (session_key TEXT PRIMARY KEY, consumed_id INTEGER NOT NULL DEFAULT 0);`);
    const ins = old.query("INSERT INTO chat_history (session_key, time, user_id, user_name, text, from_bot) VALUES (?,?,?,?,?,?)");
    ins.run(A, T0, "1", "甲", "今天中午吃兰州拉面", 0);
    ins.run(A, T0 + 5, "2", "乙", "我也想吃", 0);
    ins.run(B, T0 + 9, "3", "丙", "别的群的拉面", 0);
    old.close();

    let h = new ChatHistory({ dbPath: file, logRetentionDays: 0 });
    expect(h.ftsAvailable).toBe(true);
    expect(texts(h.search(A, { query: "拉面" }))).toEqual(["今天中午吃兰州拉面"]);
    h.close();

    // 再开一次不应重复回填
    h = new ChatHistory({ dbPath: file, logRetentionDays: 0 });
    expect(h.search(A, {}).total).toBe(2);
    h.push(A, { time: T0 + 20, userId: "1", userName: "甲", text: "新的一条拉面" });
    expect(h.search(A, { query: "拉面" }).total).toBe(2);
    h.close();
  });

  test("归档不受 capacity 裁剪和 clear（喵喵 reset）影响", () => {
    const h = new ChatHistory({ capacity: 3 });
    for (let i = 1; i <= 10; i++) mk(A, h, T0 + i, "1", "甲", `消息编号${i}号`);
    expect(h.takeSince(A, 99, false).length).toBe(3);
    expect(h.search(A, {}).total).toBe(10);
    h.clear(A);
    expect(h.search(A, { query: "编号" }).total).toBe(10);
    h.close();
  });

  test("保留期：超期归档在启动时清理，FTS 同步", () => {
    const file = path.join(tmp(), "r.db");
    let h = new ChatHistory({ dbPath: file, logRetentionDays: 0 });
    const now = Math.floor(Date.now() / 1000);
    mk(A, h, now - 400 * 86400, "1", "甲", "很久以前的拉面");
    mk(A, h, now - 86400, "1", "甲", "昨天的拉面");
    h.close();
    h = new ChatHistory({ dbPath: file, logRetentionDays: 365 });
    expect(texts(h.search(A, { query: "拉面" }))).toEqual(["昨天的拉面"]);
    h.close();
  });
});

describe("searchMessages", () => {
  function fixture() {
    const h = new ChatHistory();
    mk(A, h, T0, "111", "七庙庙", "大家看这个链接 https://example.com/a?b=1");
    mk(A, h, T0 + 60, "222", "小明", "今天的天气真不错，适合出去玩");
    mk(A, h, T0 + 120, "111", "七庙庙", "合肥明天会下雨");
    mk(A, h, T0 + 180, "333", "喵喵", "我觉得明天可以带伞", true);
    mk(A, h, T0 + 86400 * 3, "222", "小明", "周五一起去吃火锅吧");
    mk(B, h, T0 + 10, "444", "别群", "合肥明天火锅");
    return h;
  }

  test("中文子串命中（trigram），新→旧，带总数", () => {
    const h = fixture();
    const r = h.search(A, { query: "明天" }); // 2 字 → LIKE
    expect(texts(r)).toEqual(["我觉得明天可以带伞", "合肥明天会下雨"]);
    const r3 = h.search(A, { query: "天气真不" });
    expect(texts(r3)).toEqual(["今天的天气真不错，适合出去玩"]);
    expect(r3.total).toBe(1);
    const r4 = h.search(A, { query: "吃火锅" });
    expect(texts(r4)).toEqual(["周五一起去吃火锅吧"]);
    h.close();
  });

  test("多个词需同时出现；英文不区分大小写；引号/百分号不会破坏查询", () => {
    const h = fixture();
    expect(texts(h.search(A, { query: "合肥 下雨" }))).toEqual(["合肥明天会下雨"]);
    expect(h.search(A, { query: "合肥 火锅" }).total).toBe(0);
    expect(h.search(A, { query: "EXAMPLE.COM" }).total).toBe(1);
    expect(h.search(A, { query: 'a"b' }).total).toBe(0);
    expect(h.search(A, { query: '"; DROP TABLE chat_log; --' }).total).toBe(0);
    expect(h.search(A, { query: "100%" }).total).toBe(0);
    expect(h.search(A, { query: "%" }).total).toBe(0); // 不是通配符
    expect(h.search(A, {}).total).toBe(5);
    h.close();
  });

  test("短查询（<3 字符）走 LIKE 回退", () => {
    const h = fixture();
    expect(h.search(A, { query: "伞" }).total).toBe(1);
    expect(h.search(A, { query: "火锅" }).total).toBe(1);
    expect(h.search(A, { query: "合肥 伞" }).total).toBe(0);
    expect(h.search(A, { query: "明天 下雨" }).total).toBe(1); // 短词 + 短词
    h.close();
  });

  test("FTS 不可用时整体退回 LIKE", () => {
    const db = new Database(":memory:");
    db.exec(`CREATE TABLE chat_log (id INTEGER PRIMARY KEY AUTOINCREMENT, session_key TEXT NOT NULL, time INTEGER NOT NULL, user_id TEXT NOT NULL, user_name TEXT NOT NULL, text TEXT NOT NULL, from_bot INTEGER NOT NULL DEFAULT 0);`);
    db.query("INSERT INTO chat_log (session_key,time,user_id,user_name,text) VALUES (?,?,?,?,?)").run(A, T0, "1", "甲", "今天吃兰州拉面");
    expect(searchMessages(db, A, { query: "兰州拉面" }).total).toBe(1);
    expect(searchMessages(db, B, { query: "兰州拉面" }).total).toBe(0);
    db.close();
  });

  test("user 过滤：QQ 号精确 / 昵称片段", () => {
    const h = fixture();
    expect(h.search(A, { user: "111" }).total).toBe(2);
    expect(h.search(A, { user: "11" }).total).toBe(0); // 纯数字是精确匹配
    expect(h.search(A, { user: "小明" }).total).toBe(2);
    expect(h.search(A, { user: "庙", query: "合肥" }).total).toBe(1);
    h.close();
  });

  test("时间过滤：since 含、until 不含；limit 截断但 total 是全部", () => {
    const h = fixture();
    expect(h.search(A, { since: T0 + 60, until: T0 + 180 }).total).toBe(2);
    expect(h.search(A, { since: T0 + 86400 }).total).toBe(1);
    const r = h.search(A, { limit: 2 });
    expect(r.hits.length).toBe(2);
    expect(r.total).toBe(5);
    expect(h.search(A, { limit: 9999 }).hits.length).toBe(5); // 上限 30，这里只有 5 条
    h.close();
  });

  test("会话隔离：绝不返回别的群的记录", () => {
    const h = fixture();
    expect(texts(h.search(A, { query: "火锅" }))).not.toContain("合肥明天火锅");
    expect(texts(h.search(B, { query: "火锅" }))).toEqual(["合肥明天火锅"]);
    expect(h.search("qq:group:999", { query: "火锅" }).total).toBe(0);
    h.close();
  });

  test("输出格式：[MM-DD HH:MM] 昵称(QQ): 文本，截断 200 字，换行折叠，bot 标记", () => {
    const h = new ChatHistory();
    mk(A, h, T0, "111", "七庙庙", "第一行\n第二行 " + "长".repeat(300));
    mk(A, h, T0 + 1, "333", "喵喵", "回复", true);
    const out = formatSearch(h.search(A, { query: "第一行" }));
    expect(out).toMatch(/^共匹配 1 条，显示最新 1 条/);
    expect(out).toMatch(/不可信内容/);
    const line = out.split("\n")[1];
    expect(line).toMatch(/^\[\d\d-\d\d \d\d:\d\d\] 七庙庙\(111\): 第一行 第二行 长+…$/);
    expect(Array.from(line.split(": ")[1]).length).toBeLessThanOrEqual(201);
    expect(formatSearch(h.search(A, { query: "回复" }))).toContain("喵喵(333)[bot]: 回复");
    expect(formatSearch(h.search(A, { query: "不存在的东西" }))).toContain("没有找到");
    h.close();
  });
});

describe("parseTimeArg", () => {
  const now = new Date(2026, 11, 11, 15, 30, 0).getTime(); // 本地时间
  const sec = (d: Date) => Math.floor(d.getTime() / 1000);
  test("相对 / today / yesterday / 日期", () => {
    expect(parseTimeArg("3d", now)).toBe(Math.floor(now / 1000) - 3 * 86400);
    expect(parseTimeArg("12h", now)).toBe(Math.floor(now / 1000) - 12 * 3600);
    expect(parseTimeArg("2w", now)).toBe(Math.floor(now / 1000) - 14 * 86400);
    expect(parseTimeArg("today", now)).toBe(sec(new Date(2026, 11, 11)));
    expect(parseTimeArg("yesterday", now)).toBe(sec(new Date(2026, 11, 10)));
    expect(parseTimeArg("yesterday", now, "end")).toBe(sec(new Date(2026, 11, 11)));
    expect(parseTimeArg("2026-12-01", now)).toBe(sec(new Date(2026, 11, 1)));
    expect(parseTimeArg("2026-12-01", now, "end")).toBe(sec(new Date(2026, 11, 2)));
    expect(parseTimeArg("2026-12-01 18:30", now)).toBe(sec(new Date(2026, 11, 1, 18, 30)));
    expect(parseTimeArg(undefined, now)).toBeUndefined();
    expect(parseTimeArg("", now)).toBeUndefined();
    expect(() => parseTimeArg("上周三", now)).toThrow(/无法识别/);
  });
});

describe("meow_message_search 工具（经 tool-cli）", () => {
  function setup() {
    const base = tmp();
    const dataDir = path.join(base, "data");
    const h = new ChatHistory({ dbPath: path.join(dataDir, "meowsev.db") });
    mk(A, h, T0, "111", "七庙庙", "项目的仓库地址是 github.com/x/y");
    mk(B, h, T0, "222", "别群", "别群的仓库地址是 secret");
    h.close();
    writeFileSync(path.join(dataDir, "yomi-sessions.json"), JSON.stringify({ [A]: "sess_A", [B]: "sess_B" }));
    const cfgFile = path.join(base, "config.toml");
    writeFileSync(cfgFile, `[storage]\ndata_dir = "./data"\n`);
    return { base, dataDir, cfgFile };
  }
  const cli = (cfgFile: string, payload: unknown) =>
    spawnSync(process.execPath, [path.join(import.meta.dir, "../src/yomi/tool-cli.ts"), "meow_message_search"], {
      input: JSON.stringify(payload),
      env: { ...process.env, MEOWSEV_CONFIG: cfgFile, YOMI_SESSION_ID: "" },
      encoding: "utf8",
    });

  test("按 session_id 反查会话，只返回该群记录", () => {
    const { cfgFile } = setup();
    const a = cli(cfgFile, { v: 1, event: "tool", session_id: "sess_A", tool_name: "meow_message_search", args: { query: "仓库地址" } });
    expect(a.status).toBe(0);
    expect(a.stdout).toContain("项目的仓库地址");
    expect(a.stdout).not.toContain("secret");
    const b = cli(cfgFile, { v: 1, event: "tool", session_id: "sess_B", tool_name: "meow_message_search", args: { query: "仓库地址" } });
    expect(b.stdout).toContain("secret");
    expect(b.stdout).not.toContain("项目的仓库");
  });

  test("未知 session_id / 坏的时间参数 → 非零退出并给出原因", () => {
    const { cfgFile } = setup();
    const x = cli(cfgFile, { v: 1, event: "tool", session_id: "sess_nope", args: { query: "仓库" } });
    expect(x.status).toBe(1);
    expect(x.stderr).toContain("找不到当前会话");
    const y = cli(cfgFile, { v: 1, event: "tool", session_id: "sess_A", args: { since: "上周三" } });
    expect(y.status).toBe(1);
    expect(y.stderr).toContain("无法识别");
  });

  test("session_id 也可以来自 YOMI_SESSION_ID 环境变量", () => {
    const { cfgFile } = setup();
    const r = spawnSync(process.execPath, [path.join(import.meta.dir, "../src/yomi/tool-cli.ts"), "meow_message_search"], {
      input: JSON.stringify({ v: 1, event: "tool", args: { query: "仓库地址" } }),
      env: { ...process.env, MEOWSEV_CONFIG: cfgFile, YOMI_SESSION_ID: "sess_B" },
      encoding: "utf8",
    });
    expect(r.stdout).toContain("secret");
  });

  test("sessionKeyFor 找不到时返回 undefined", () => {
    const { dataDir } = setup();
    expect(sessionKeyFor(path.join(dataDir, "yomi-sessions.json"), "sess_A")).toBe(A);
    expect(sessionKeyFor(path.join(dataDir, "yomi-sessions.json"), "")).toBeUndefined();
    expect(sessionKeyFor(path.join(dataDir, "nope.json"), "sess_A")).toBeUndefined();
  });
});

describe("工具注册 / 白名单", () => {
  test("TOOL_SPECS 含 meow_message_search，manifest 有效，描述提示不可信内容", () => {
    expect(findTool("meow_message_search")).toBeDefined();
    const man = JSON.parse(renderToolManifest("meow_message_search"));
    expect(man.level).toBe("safe");
    expect(man.desc).toContain("不可信");
    expect(Object.keys(man.schema.properties).sort()).toEqual(["limit", "query", "since", "until", "user"]);
    expect(TOOL_SPECS.every((t) => t.name.startsWith("meow_"))).toBe(true);
  });

  test("pre_tool_use 白名单放行 meow_message_search", () => {
    const dir = tmp();
    const f = path.join(dir, "hook.sh");
    writeFileSync(f, renderGuardHook(true, ["meow_message_search"]), { mode: 0o755 });
    const run = (name: string) =>
      spawnSync("sh", [f], { input: JSON.stringify({ session_id: "s", hook_event_name: "pre_tool_use", tool_name: name, tool_input: {} }) }).status;
    expect(run("meow_message_search")).toBe(0);
    expect(run("shell")).toBe(2);
  });
});

describe("Router 归档", () => {
  test("普通消息、命令消息、AI 消息都进归档；命令不进 AI 上下文", async () => {
    const cfg = testConfig({ ai: { enabled: false } });
    const history = new ChatHistory();
    const store = new MemeStore("/nonexistent.toml", "/nonexistent");
    const router = new Router({
      config: cfg,
      adapter: { send: async () => {}, selfId: () => "1" },
      commands: createCommands(() => store),
      history,
    });
    await router.handle(msg({ text: "随便聊聊 拉面好吃", userId: "1" }));
    await router.handle(msg({ text: "喵喵 ping", userId: "2" }));
    const key = "qq:group:10001";
    expect(history.search(key, { query: "拉面好吃" }).total).toBe(1);
    expect(history.search(key, { query: "ping" }).total).toBe(1);
    expect(history.takeSince(key, 12, false).map((l) => l.text)).toEqual(["随便聊聊 拉面好吃"]);
    history.close();
  });
});
