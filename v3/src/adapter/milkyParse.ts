import type { ForwardRef, ForwardedNode, InboundMessage, OutSegment } from "./types";
import { readFileSync } from "node:fs";

/** Milky 入站消息段（只声明用到的字段，未知段原样忽略） */
export interface MilkySegment {
  type: string;
  data: Record<string, any>;
}

export interface MilkyMessageEvent {
  time: number;
  self_id: number;
  event_type: "message_receive";
  data: {
    message_scene: "friend" | "group" | "temp";
    peer_id: number;
    message_seq: number;
    sender_id: number;
    time: number;
    segments: MilkySegment[];
    friend?: { nickname?: string; remark?: string };
    group?: { group_id: number; group_name?: string };
    group_member?: { nickname?: string; card?: string };
  };
}

export interface SegmentTextHooks {
  /** 自定义转发段的文字（默认 [聊天记录]） */
  forward?: (ref: ForwardRef) => string;
  /** 回复段的文字（默认忽略：顶层消息的被回复内容由 parseMilkyEvent 单独处理） */
  reply?: (data: Record<string, any>) => string;
}

/** 把 Milky forward 段转成 ForwardRef；没有 forward_id 返回 null */
export function toForwardRef(data: Record<string, any> | undefined): ForwardRef | null {
  const id = data?.forward_id;
  if (typeof id !== "string" || !id) return null;
  return {
    id,
    title: typeof data?.title === "string" ? data.title : "",
    preview: Array.isArray(data?.preview) ? data!.preview.filter((x: unknown) => typeof x === "string") : [],
    summary: typeof data?.summary === "string" ? data.summary : "",
  };
}

/** 转发的短标签，用在聊天记录/历史里：[聊天记录「标题」：预览1 / 预览2] */
export function forwardLabel(ref: ForwardRef | null, max = 100): string {
  if (!ref) return "[聊天记录]";
  const title = ref.title.trim();
  let s = "[聊天记录" + (title ? `「${title.slice(0, 30)}」` : "");
  const pv = ref.preview.map((x) => x.replace(/\s+/g, " ").trim()).filter(Boolean).join(" / ");
  if (pv) s += "：" + (pv.length > max ? pv.slice(0, max) + "…" : pv);
  return s + "]";
}

export function segmentsToText(segs: MilkySegment[], hooks: SegmentTextHooks = {}): string {
  let out = "";
  for (const s of segs) {
    switch (s.type) {
      case "text":
        out += s.data?.text ?? "";
        break;
      case "mention":
        out += `@${s.data?.name || s.data?.user_id} `;
        break;
      case "mention_all":
        out += "@全体成员 ";
        break;
      case "face":
        out += "[表情]";
        break;
      case "image":
        out += s.data?.sub_type === "sticker" ? "[动画表情]" : "[图片]";
        break;
      case "market_face":
        out += `[${s.data?.summary ?? "表情"}]`;
        break;
      case "record":
        out += "[语音]";
        break;
      case "video":
        out += "[视频]";
        break;
      case "file":
        out += `[文件:${s.data?.file_name ?? ""}]`;
        break;
      case "forward": {
        const ref = toForwardRef(s.data);
        out += hooks.forward ? hooks.forward(ref ?? { id: "", title: "", preview: [], summary: "" }) : forwardLabel(ref);
        break;
      }
      case "reply":
        if (hooks.reply) out += hooks.reply(s.data ?? {});
        break;
      case "markdown":
        out += s.data?.content ?? "";
        break;
      case "light_app":
        out += `[卡片:${s.data?.app_name ?? ""}]`;
        break;
      case "xml":
        out += "[卡片]";
        break;
      default:
        break;
    }
  }
  return out.trim();
}

/** 把 Milky message_receive 事件转换成平台无关的 InboundMessage；非消息事件返回 null */
export function parseMilkyEvent(ev: any, selfId?: string): InboundMessage | null {
  if (!ev || ev.event_type !== "message_receive" || !ev.data) return null;
  const d = (ev as MilkyMessageEvent).data;
  const self = selfId ?? String(ev.self_id ?? "");
  const segs: MilkySegment[] = Array.isArray(d.segments) ? d.segments : [];
  const scene = d.message_scene === "group" ? "group" : "private";
  if (String(d.sender_id) === self) return null; // 忽略自己发的

  let mentionsSelf = false;
  let quotedText: string | undefined;
  const quotedImageUrls: string[] = [];
  const forwards: ForwardRef[] = [];
  const quotedForwards: ForwardRef[] = [];
  let replyToMessageId: string | undefined;
  const cardPayloads: string[] = [];
  const imageUrls: string[] = [];
  for (const s of segs) {
    if (s.type === "mention" && String(s.data?.user_id) === self) mentionsSelf = true;
    if (s.type === "forward") {
      const ref = toForwardRef(s.data);
      if (ref) forwards.push(ref);
    }
    if (s.type === "reply") {
      if (String(s.data?.sender_id) === self) mentionsSelf = true;
      if (s.data?.message_seq != null) replyToMessageId = String(s.data.message_seq);
      if (Array.isArray(s.data?.segments)) {
        quotedText = segmentsToText(s.data.segments);
        for (const q of s.data.segments as MilkySegment[]) {
          if (q.type === "image" && typeof q.data?.temp_url === "string") quotedImageUrls.push(q.data.temp_url);
          if (q.type === "forward") {
            const ref = toForwardRef(q.data);
            if (ref) quotedForwards.push(ref);
          }
        }
      }
    }
    if (s.type === "light_app" && typeof s.data?.json_payload === "string") cardPayloads.push(s.data.json_payload);
    if (s.type === "xml" && typeof s.data?.xml_payload === "string") cardPayloads.push(s.data.xml_payload);
    if (s.type === "image" && typeof s.data?.temp_url === "string") imageUrls.push(s.data.temp_url);
  }

  // 文本里去掉 @机器人 本身，方便命令解析
  const textSegs = segs.filter((s) => !(s.type === "mention" && String(s.data?.user_id) === self));
  const userName =
    d.group_member?.card || d.group_member?.nickname || d.friend?.remark || d.friend?.nickname || String(d.sender_id);

  return {
    platform: "qq",
    scene,
    chatId: String(d.peer_id),
    messageId: String(d.message_seq),
    userId: String(d.sender_id),
    userName,
    text: segmentsToText(textSegs),
    mentionsSelf,
    cardPayloads,
    imageUrls,
    quotedText,
    quotedImageUrls,
    ...(forwards.length ? { forwards } : {}),
    ...(quotedForwards.length ? { quotedForwards } : {}),
    ...(replyToMessageId ? { replyToMessageId } : {}),
    time: d.time ?? ev.time ?? Math.floor(Date.now() / 1000),
  };
}

/** 平台无关的出站段 → Milky OutgoingSegment */
export function toMilkySegments(segs: OutSegment[], readFile: (p: string) => Buffer = (p) => readFileSync(p)): MilkySegment[] {
  const out: MilkySegment[] = [];
  for (const s of segs) {
    switch (s.type) {
      case "text":
        if (s.text) out.push({ type: "text", data: { text: s.text } });
        break;
      case "mention":
        out.push({ type: "mention", data: { user_id: Number(s.userId) } });
        break;
      case "reply":
        out.push({ type: "reply", data: { message_seq: Number(s.messageId) } });
        break;
      case "image": {
        // 用 base64 传图：协议端与 bot 不在同一台机器/沙箱时也能用
        let uri: string | undefined;
        if (s.base64) uri = `base64://${s.base64}`;
        else if (s.file) uri = `base64://${readFile(s.file).toString("base64")}`;
        else if (s.url) uri = s.url;
        if (uri) out.push({ type: "image", data: { uri, sub_type: "normal", ...(s.summary ? { summary: s.summary } : {}) } });
        break;
      }
    }
  }
  return out;
}

/**
 * 把 Milky get_forwarded_messages 的 messages 转成 ForwardedNode[]（容错：字段缺失/类型不对都不抛错）。
 * 合并转发里的回复段会渲染成 [回复 昵称：原文…]，嵌套转发渲染成 [聊天记录「标题」…] 并单独列在 forwards 里。
 */
export function parseForwardedMessages(raw: unknown): ForwardedNode[] {
  if (!Array.isArray(raw)) return [];
  const out: ForwardedNode[] = [];
  for (const m of raw) {
    if (!m || typeof m !== "object") continue;
    const segs: MilkySegment[] = Array.isArray((m as any).segments) ? (m as any).segments : [];
    const forwards: ForwardRef[] = [];
    const imageUrls: string[] = [];
    for (const s of segs) {
      if (s?.type === "forward") {
        const ref = toForwardRef(s.data);
        if (ref) forwards.push(ref);
      } else if (s?.type === "image" && s.data?.sub_type !== "sticker" && typeof s.data?.temp_url === "string") {
        imageUrls.push(s.data.temp_url);
      }
    }
    const text = segmentsToText(segs, {
      reply: (d) => {
        const quoted = Array.isArray(d.segments) ? segmentsToText(d.segments).replace(/\s+/g, " ") : "";
        const who = d.sender_name || d.sender_id || "";
        const body = quoted.length > 60 ? quoted.slice(0, 60) + "…" : quoted;
        return who || body ? `[回复${who ? " " + who : ""}${body ? "：" + body : ""}] ` : "";
      },
    });
    out.push({
      senderName: String((m as any).sender_name ?? "").trim() || "未知",
      time: Number.isFinite((m as any).time) ? Number((m as any).time) : 0,
      text,
      imageUrls,
      forwards,
    });
  }
  return out;
}
