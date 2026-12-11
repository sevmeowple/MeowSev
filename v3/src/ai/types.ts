import type { InboundMessage } from "../adapter/types";

export interface AiTurn {
  /** 会话键，如 qq:group:123456 */
  key: string;
  /** 发给 AI 的完整文本（含群聊上下文） */
  text: string;
  /** 首次创建会话时写入的会话规则（群专属设定） */
  sessionRules?: string;
  /** 随本轮附带的本地图片（当前消息的图片在前，被引用消息的在后） */
  images?: { path: string; mime: string }[];
  /**
   * 每轮无状态：发这一轮之前先清空该群/私聊的 yomi 会话历史（会话规则保留并重写），
   * 上下文完全由 text 里的 <group_chat> 提供。不传 / false = 沿用会话里累积的历史。
   */
  fresh?: boolean;
}

export interface AiBackend {
  readonly name: string;
  /** 健康检查 */
  ping(): Promise<boolean>;
  chat(turn: AiTurn, timeoutMs: number): Promise<string>;
  /** 清空某个会话的上下文；返回是否成功 */
  reset(key: string): Promise<boolean>;
}

export function sessionKey(msg: Pick<InboundMessage, "platform" | "scene" | "chatId">): string {
  return `${msg.platform}:${msg.scene}:${msg.chatId}`;
}
