import type { InboundMessage } from "../adapter/types";
import type { HistoryLine } from "./history";

function clock(ts: number) {
  return new Date(ts * 1000).toLocaleTimeString("zh-CN", { hour12: false, timeZone: "Asia/Shanghai", hour: "2-digit", minute: "2-digit" });
}

/** 防止群友在消息里伪造我们的结构标记 */
export function sanitize(s: string): string {
  return s.replace(/<\/?(group_chat|current_message|quoted)[^>]*>/gi, "");
}

/**
 * 组装一轮发给 yomi 的用户消息。yomi 会话本身保存长期上下文，
 * 这里只补上「上次回复之后群里聊了什么」+ 当前这条消息。
 */
export function buildTurnText(msg: InboundMessage, content: string, history: HistoryLine[]): string {
  const parts: string[] = [];
  if (history.length) {
    parts.push("<group_chat>（上次回复之后的群聊记录，仅供参考）");
    for (const h of history) parts.push(`[${clock(h.time)}] ${sanitize(h.userName)}(${h.userId}): ${sanitize(h.text)}`);
    parts.push("</group_chat>");
  }
  if (msg.quotedText) parts.push(`<quoted>${sanitize(msg.quotedText)}</quoted>`);
  const where = msg.scene === "group" ? `群 ${msg.chatId}` : "私聊";
  parts.push(
    `<current_message from="${sanitize(msg.userName)}" qq="${msg.userId}" where="${where}" time="${clock(msg.time)}">`,
    sanitize(content) || "（只 @ 了你，没有说话）",
    "</current_message>",
  );
  return parts.join("\n");
}

/** 把 AI 回复里的 [meme:<id>] 标记拆出来 */
export function extractMemeMarkers(reply: string): { text: string; memeIds: string[] } {
  const memeIds: string[] = [];
  const text = reply.replace(/\[meme:([\w.-]+)\]/g, (_, id) => {
    memeIds.push(id);
    return "";
  });
  return { text: text.replace(/[ \t]+\n/g, "\n").trim(), memeIds };
}

/** QQ 不渲染 Markdown：去掉常见的强调/标题符号，保留代码块内容 */
export function stripMarkdown(s: string): string {
  return s
    .replace(/<yomi_attachments>[\s\S]*?<\/yomi_attachments>/g, "")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*(.+?)\*\*/g, "$1")
    .replace(/__(.+?)__/g, "$1")
    .replace(/`{3}[\w-]*\n?/g, "")
    .replace(/\[([^\]]+)\]\((https?:[^)]+)\)/g, "$1 $2")
    .trim();
}
