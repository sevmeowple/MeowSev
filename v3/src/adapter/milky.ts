import type { ChatAdapter, ChatTarget, ForwardedNode, MessageHandler, OutSegment } from "./types";
import { parseForwardedMessages, parseMilkyEvent, toMilkySegments } from "./milkyParse";
import { logger } from "../log";

const log = logger("milky");

export interface MilkyOptions {
  baseUrl: string;
  accessToken?: string;
  /** 重连间隔上限（毫秒） */
  maxBackoffMs?: number;
  fetchImpl?: typeof fetch;
}

export class MilkyApiError extends Error {
  constructor(public api: string, public retcode: number, message: string) {
    super(`[milky:${api}] retcode=${retcode} ${message}`);
  }
}

/**
 * Milky 协议适配器（LLBot / Lagrange.Milky 都实现了 Milky）。
 * - API：POST {base}/api/{name}，Bearer token
 * - 事件：WebSocket {base}/event?access_token=...
 * 协议文档：https://milky.ntqqrev.org/
 */
export class MilkyAdapter implements ChatAdapter {
  readonly name = "milky";
  private ws?: WebSocket;
  private self?: string;
  private stopped = false;
  private connected = false;
  private backoff = 1000;
  private handler?: MessageHandler;
  private readonly base: string;
  private readonly fetchImpl: typeof fetch;

  constructor(private opts: MilkyOptions) {
    this.base = opts.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  selfId() {
    return this.self;
  }

  isConnected() {
    return this.connected;
  }

  async call<T = any>(api: string, params: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (this.opts.accessToken) headers.Authorization = `Bearer ${this.opts.accessToken}`;
    const res = await this.fetchImpl(`${this.base}/api/${api}`, {
      method: "POST",
      headers,
      body: JSON.stringify(params),
      ...(timeoutMs ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
    });
    if (res.status === 401) throw new MilkyApiError(api, 401, "鉴权失败：检查 qq.milky.access_token");
    if (res.status === 404) throw new MilkyApiError(api, 404, "协议端不支持该 API");
    if (res.status >= 500 && !(res.headers.get("content-type") ?? "").includes("json")) {
      throw new MilkyApiError(api, res.status, `HTTP ${res.status}`);
    }
    const body = (await res.json()) as { status: string; retcode: number; data?: T; message?: string };
    if (body.status !== "ok") throw new MilkyApiError(api, body.retcode, body.message ?? "unknown error");
    return body.data as T;
  }

  async start(onMessage: MessageHandler): Promise<void> {
    this.handler = onMessage;
    this.stopped = false;
    try {
      const info = await this.call<{ uin: number; nickname: string }>("get_login_info");
      this.self = String(info.uin);
      log.info(`已登录 QQ ${info.uin}（${info.nickname}）`);
    } catch (e) {
      log.warn("get_login_info 失败，稍后从事件里获取 self_id：", (e as Error).message);
    }
    this.connect();
  }

  private eventUrl() {
    const u = new URL(this.base + "/event");
    u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
    if (this.opts.accessToken) u.searchParams.set("access_token", this.opts.accessToken);
    return u.toString();
  }

  private connect() {
    if (this.stopped) return;
    const url = this.eventUrl();
    log.info("连接事件流", url.replace(/access_token=[^&]+/, "access_token=***"));
    const headers: Record<string, string> = {};
    if (this.opts.accessToken) headers.Authorization = `Bearer ${this.opts.accessToken}`;
    // Bun 的 WebSocket 支持 headers 扩展参数
    const ws = new WebSocket(url, { headers } as any);
    this.ws = ws;
    ws.onopen = () => {
      this.connected = true;
      this.backoff = 1000;
      log.info("事件流已连接");
    };
    ws.onmessage = (ev) => {
      let data: any;
      try {
        data = JSON.parse(typeof ev.data === "string" ? ev.data : new TextDecoder().decode(ev.data as ArrayBuffer));
      } catch {
        return;
      }
      if (!this.self && data?.self_id) this.self = String(data.self_id);
      if (data?.event_type === "bot_offline") log.warn("协议端报告 bot 掉线：", data?.data?.reason);
      const msg = parseMilkyEvent(data, this.self);
      if (msg && this.handler) {
        Promise.resolve(this.handler(msg)).catch((e) => log.error("处理消息出错", e));
      }
    };
    ws.onclose = (ev) => {
      this.connected = false;
      if (this.stopped) return;
      log.warn(`事件流断开（code=${ev.code}），${this.backoff / 1000}s 后重连`);
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, this.opts.maxBackoffMs ?? 30000);
    };
    ws.onerror = () => {
      // onclose 会紧接着触发，在那里统一重连
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.connected = false;
    this.ws?.close();
  }

  async sendGroupReaction(
    groupId: string,
    messageSeq: number,
    reaction: string,
    reactionType: "face" | "emoji",
    isAdd = true,
  ): Promise<void> {
    await this.call("send_group_message_reaction", {
      group_id: Number(groupId),
      message_seq: messageSeq,
      reaction,
      reaction_type: reactionType,
      is_add: isAdd,
    });
  }

  /**
   * 取合并转发（聊天合集）里的消息：POST /api/get_forwarded_messages {forward_id}
   * → data.messages[] = {message_seq, sender_name, avatar_url, time, segments[]}。
   * 失败（超时 / retcode≠0 / 过期的 forward_id）会抛错，由调用方降级。
   */
  async getForwardedMessages(forwardId: string, timeoutMs = 10000): Promise<ForwardedNode[]> {
    const data = await this.call<{ messages?: unknown }>("get_forwarded_messages", { forward_id: forwardId }, timeoutMs);
    return parseForwardedMessages(data?.messages);
  }

  async send(target: ChatTarget, segments: OutSegment[]): Promise<void> {
    const message = toMilkySegments(segments);
    if (!message.length) return;
    if (target.scene === "group") {
      await this.call("send_group_message", { group_id: Number(target.chatId), message });
    } else {
      await this.call("send_private_message", { user_id: Number(target.chatId), message });
    }
  }
}
