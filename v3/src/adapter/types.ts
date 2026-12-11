/**
 * 平台无关的消息模型。QQ 协议端（Milky / OneBot11 / 官方 API）都实现 ChatAdapter，
 * 路由、命令、AI 只依赖这里的类型。
 */
export type Scene = "group" | "private";

export interface ChatTarget {
  scene: Scene;
  /** 群号或对方 QQ 号 */
  chatId: string;
}

/** 合并转发（聊天合集）的引用：只有标题/预览，内容要用 forward id 再去协议端取 */
export interface ForwardRef {
  id: string;
  title: string;
  /** 协议端给的预览行（通常是前几条「昵称: 内容」） */
  preview: string[];
  summary: string;
}

/** 合并转发里的一条消息（已转成平台无关的形态） */
export interface ForwardedNode {
  senderName: string;
  /** Unix 秒；协议端没给则为 0 */
  time: number;
  /** 纯文本（图片 [图片]，嵌套转发 [聊天记录「标题」]） */
  text: string;
  /** 这条消息里的图片临时 URL（不含动画表情） */
  imageUrls: string[];
  /** 这条消息里嵌套的合并转发 */
  forwards: ForwardRef[];
}

export interface InboundMessage extends ChatTarget {
  platform: string;
  /** 协议端的消息序号/ID（用于回复引用） */
  messageId: string;
  userId: string;
  userName: string;
  /** 纯文本（@ 已渲染为 @昵称，图片为 [图片]） */
  text: string;
  /** 是否 @ 了机器人（或回复了机器人的消息） */
  mentionsSelf: boolean;
  /** 卡片/小程序里的 JSON 原文（用于识别 B 站 / 小黑盒分享卡片） */
  cardPayloads: string[];
  /** 消息里的图片临时 URL */
  imageUrls: string[];
  /** 被回复消息的文本（如果有） */
  quotedText?: string;
  /** 被回复消息里的图片临时 URL（如果有） */
  quotedImageUrls?: string[];
  /** 这条消息里的合并转发（聊天合集） */
  forwards?: ForwardRef[];
  /** 被回复消息里的合并转发（协议端能取到被回复消息内容时才有） */
  quotedForwards?: ForwardRef[];
  /** 被回复消息的序号（用来在近期转发记录里兜底查找） */
  replyToMessageId?: string;
  time: number;
}

export type OutSegment =
  | { type: "text"; text: string }
  | { type: "image"; /** 本地文件绝对路径 */ file?: string; url?: string; base64?: string; summary?: string }
  | { type: "reply"; messageId: string }
  | { type: "mention"; userId: string };

export type MessageHandler = (msg: InboundMessage) => void | Promise<void>;

export interface ChatAdapter {
  readonly name: string;
  /** 机器人自己的 QQ 号（start 后可用） */
  selfId(): string | undefined;
  start(onMessage: MessageHandler): Promise<void>;
  stop(): Promise<void>;
  send(target: ChatTarget, segments: OutSegment[]): Promise<void>;
  isConnected(): boolean;
  /**
   * 给群消息贴表情（仅群聊）。reaction：face 为 QQ 表情 ID（如 "76"），emoji 为 Unicode 码点十进制字符串（如 "128077"）。
   * 协议端不支持时可不实现。
   */
  /** 取合并转发里的消息（含嵌套转发的引用）；协议端不支持时可不实现。失败应抛错。 */
  getForwardedMessages?(forwardId: string, timeoutMs?: number): Promise<ForwardedNode[]>;
  sendGroupReaction?(groupId: string, messageSeq: number, reaction: string, reactionType: "face" | "emoji", isAdd?: boolean): Promise<void>;
}

export const text = (t: string): OutSegment => ({ type: "text", text: t });
export const imageFile = (file: string, summary?: string): OutSegment => ({ type: "image", file, summary });
