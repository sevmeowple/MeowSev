import type { InboundMessage } from "../adapter/types";

export interface HistoryLine {
  time: number;
  userId: string;
  userName: string;
  text: string;
  fromBot?: boolean;
}

/**
 * 每个会话保留最近 N 条聊天，记录「上次 AI 回复之后」发生了什么，
 * 这样 AI 被叫到时能看到前因后果（对应 v2 buildSystemPrompt 里的「频道内最近的对话历史」）。
 */
export class ChatHistory {
  private buf = new Map<string, HistoryLine[]>();
  private consumed = new Map<string, number>();

  constructor(private capacity = 50) {}

  push(key: string, line: HistoryLine) {
    const arr = this.buf.get(key) ?? [];
    arr.push(line);
    if (arr.length > this.capacity) {
      const drop = arr.length - this.capacity;
      arr.splice(0, drop);
      this.consumed.set(key, Math.max(0, (this.consumed.get(key) ?? 0) - drop));
    }
    this.buf.set(key, arr);
  }

  pushMessage(key: string, msg: InboundMessage) {
    if (!msg.text) return;
    this.push(key, { time: msg.time, userId: msg.userId, userName: msg.userName, text: msg.text });
  }

  /** 取出自上次 take 以来的新消息（最多 limit 条，不含最后一条=当前触发消息时可用 excludeLast） */
  takeSince(key: string, limit: number, excludeLast = true): HistoryLine[] {
    const arr = this.buf.get(key) ?? [];
    const from = this.consumed.get(key) ?? 0;
    const end = excludeLast ? Math.max(from, arr.length - 1) : arr.length;
    const lines = arr.slice(from, end).filter((l) => !l.fromBot);
    this.consumed.set(key, arr.length);
    return lines.slice(-limit);
  }

  clear(key: string) {
    this.buf.delete(key);
    this.consumed.delete(key);
  }
}
