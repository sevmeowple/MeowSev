import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import path from "node:path";
import type { InboundMessage } from "../adapter/types";
import { migrateChatLog, searchMessages, type SearchOptions, type SearchResult } from "./search";

export interface HistoryLine {
  time: number;
  userId: string;
  userName: string;
  text: string;
  fromBot?: boolean;
}

export interface ChatHistoryOptions {
  /** 每个会话最多保留多少条（默认 60） */
  capacity?: number;
  /** SQLite 文件路径，":memory:" 表示纯内存（测试用）。默认 ":memory:" */
  dbPath?: string;
  /** 长期聊天归档（chat_log，供 meow_message_search 检索）保留天数，0 = 永久。默认 365 */
  logRetentionDays?: number;
}

interface Row {
  id: number;
  time: number;
  user_id: string;
  user_name: string;
  text: string;
  from_bot: number;
}

/**
 * 每个会话保留最近 N 条聊天，记录「上次 AI 回复之后」发生了什么，
 * 这样 AI 被叫到时能看到前因后果（对应 v2 buildSystemPrompt 里的「频道内最近的对话历史」）。
 *
 * 数据存在 SQLite（bun:sqlite）里：
 * - chat_history：每条聊天一行，自增 id 决定先后顺序
 * - chat_log：长期归档（含「喵喵 xxx」命令消息），不受 capacity / reset 影响，只用于检索（见 search.ts）。
 * - chat_history_cursor：每个会话一个「已消费」游标（consumed_id = 上次 takeSince 时该会话最后一条的 id），
 *   所以重启后 takeSince 仍然只返回上次 AI 回复之后的新消息。
 */
export class ChatHistory {
  private db: Database;
  /** 共享同一个 SQLite 连接给其它小模块（如贴表情的计数/窗口表） */
  get database(): Database {
    return this.db;
  }
  private capacity: number;
  readonly dbPath: string;

  private qInsert;
  private qPrune;
  private qRows;
  private qMaxId;
  private qGetCursor;
  private qSetCursor;
  private qDelRows;
  private qDelCursor;
  private qLog;
  private logRetentionDays: number;
  private lastLogPrune = 0;
  /** FTS5 trigram 是否可用（不可用时检索退回 LIKE） */
  readonly ftsAvailable: boolean;

  constructor(opts: number | ChatHistoryOptions = {}) {
    const o: ChatHistoryOptions = typeof opts === "number" ? { capacity: opts } : opts;
    this.capacity = Math.max(1, Math.floor(o.capacity ?? 60));
    this.dbPath = o.dbPath ?? ":memory:";
    if (this.dbPath !== ":memory:") mkdirSync(path.dirname(path.resolve(this.dbPath)), { recursive: true });
    this.db = new Database(this.dbPath, { create: true });
    if (this.dbPath !== ":memory:") this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 3000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS chat_history (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT    NOT NULL,
        time        INTEGER NOT NULL,
        user_id     TEXT    NOT NULL,
        user_name   TEXT    NOT NULL,
        text        TEXT    NOT NULL,
        from_bot    INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_chat_history_key_id ON chat_history(session_key, id);
      CREATE TABLE IF NOT EXISTS chat_history_cursor (
        session_key TEXT PRIMARY KEY,
        consumed_id INTEGER NOT NULL DEFAULT 0
      );
    `);
    this.logRetentionDays = Math.max(0, Math.floor(o.logRetentionDays ?? 365));
    this.ftsAvailable = migrateChatLog(this.db);
    this.qLog = this.db.query(
      "INSERT INTO chat_log (session_key, time, user_id, user_name, text, from_bot) VALUES (?, ?, ?, ?, ?, ?)",
    );
    this.pruneLog();
    this.qInsert = this.db.query(
      "INSERT INTO chat_history (session_key, time, user_id, user_name, text, from_bot) VALUES (?, ?, ?, ?, ?, ?)",
    );
    // 只保留该会话最近 capacity 条
    this.qPrune = this.db.query(`
      DELETE FROM chat_history
      WHERE session_key = ?1
        AND id <= (SELECT id FROM chat_history WHERE session_key = ?1 ORDER BY id DESC LIMIT 1 OFFSET ?2)
    `);
    this.qRows = this.db.query<Row, [string]>(
      "SELECT id, time, user_id, user_name, text, from_bot FROM chat_history WHERE session_key = ? ORDER BY id ASC",
    );
    this.qMaxId = this.db.query<{ m: number | null }, [string]>(
      "SELECT MAX(id) AS m FROM chat_history WHERE session_key = ?",
    );
    this.qGetCursor = this.db.query<{ consumed_id: number }, [string]>(
      "SELECT consumed_id FROM chat_history_cursor WHERE session_key = ?",
    );
    this.qSetCursor = this.db.query(
      "INSERT INTO chat_history_cursor (session_key, consumed_id) VALUES (?, ?) ON CONFLICT(session_key) DO UPDATE SET consumed_id = excluded.consumed_id",
    );
    this.qDelRows = this.db.query("DELETE FROM chat_history WHERE session_key = ?");
    this.qDelCursor = this.db.query("DELETE FROM chat_history_cursor WHERE session_key = ?");
  }

  private pushTx = (key: string, line: HistoryLine) =>
    this.db.transaction(() => {
      this.qInsert.run(key, line.time, line.userId, line.userName, line.text, line.fromBot ? 1 : 0);
      this.qLog.run(key, line.time, line.userId, line.userName, line.text, line.fromBot ? 1 : 0);
      this.qPrune.run(key, this.capacity);
    })();

  /** 删除超过保留期的归档（启动时 + 每天最多一次） */
  private pruneLog() {
    if (!this.logRetentionDays) return;
    const nowMs = Date.now();
    if (nowMs - this.lastLogPrune < 24 * 3600 * 1000) return;
    this.lastLogPrune = nowMs;
    this.db.query("DELETE FROM chat_log WHERE time < ?").run(Math.floor(nowMs / 1000) - this.logRetentionDays * 86400);
  }

  push(key: string, line: HistoryLine) {
    this.pushTx(key, line);
    this.pruneLog();
  }

  /** 只写进长期归档、不进 AI 上下文（命令消息：对上下文没用，但「谁说过」检索要能搜到） */
  archiveMessage(key: string, msg: InboundMessage) {
    if (!msg.text) return;
    this.qLog.run(key, msg.time, msg.userId, msg.userName, msg.text, 0);
  }

  /** 在某个会话的归档里检索 */
  search(key: string, opts: SearchOptions): SearchResult {
    return searchMessages(this.db, key, opts);
  }

  pushMessage(key: string, msg: InboundMessage) {
    if (!msg.text) return;
    this.push(key, { time: msg.time, userId: msg.userId, userName: msg.userName, text: msg.text });
  }

  private takeTx = (key: string, limit: number, excludeLast: boolean) =>
    this.db.transaction(() => {
      const rows = this.qRows.all(key);
      const consumedId = this.qGetCursor.get(key)?.consumed_id ?? 0;
      // 第一条 id > consumed_id 的位置（被裁剪掉的旧行不影响）
      let from = rows.findIndex((r) => r.id > consumedId);
      if (from < 0) from = rows.length;
      const end = excludeLast ? Math.max(from, rows.length - 1) : rows.length;
      const lines = rows
        .slice(from, end)
        .filter((r) => !r.from_bot)
        .map((r) => toLine(r));
      // 与旧实现一致：当前触发消息（最后一条）也标记为已消费
      const maxId = this.qMaxId.get(key)?.m;
      this.qSetCursor.run(key, Math.max(consumedId, maxId ?? 0));
      return lines.slice(-limit);
    })();

  /** 取出自上次 take 以来的新消息（最多 limit 条，不含最后一条=当前触发消息时可用 excludeLast） */
  takeSince(key: string, limit: number, excludeLast = true): HistoryLine[] {
    return this.takeTx(key, limit, excludeLast);
  }

  /**
   * 固定取最近 limit 条聊天（含 bot 自己的回复），按时间从旧到新。
   * excludeLast：丢掉最后一条（= 刚记入的当前触发消息，避免在 <group_chat> 和 <current_message> 里各出现一次）。
   * 不动「已消费」游标（那是 persistent 模式 takeSince 的状态）。
   */
  recent(key: string, limit: number, excludeLast = true): HistoryLine[] {
    const rows = this.qRows.all(key);
    const end = excludeLast ? Math.max(0, rows.length - 1) : rows.length;
    return rows.slice(Math.max(0, end - limit), end).map((r) => toLine(r));
  }

  /** 清空短期上下文（chat_history + 游标）；不动 chat_log 归档 */
  clear(key: string) {
    this.db.transaction(() => {
      this.qDelRows.run(key);
      this.qDelCursor.run(key);
    })();
  }

  close() {
    this.db.close();
  }
}

function toLine(r: Row): HistoryLine {
  const l: HistoryLine = { time: r.time, userId: r.user_id, userName: r.user_name, text: r.text };
  if (r.from_bot) l.fromBot = true;
  return l;
}
