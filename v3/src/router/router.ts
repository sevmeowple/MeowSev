import { existsSync } from "node:fs";
import type { ChatAdapter, InboundMessage, OutSegment } from "../adapter/types";
import type { AppConfig } from "../config";
import { isAdminSender } from "../config";
import type { AiBackend } from "../ai/types";
import { sessionKey } from "../ai/types";
import { ChatHistory } from "../ai/history";
import { buildTurnText, extractMemeMarkers, stripMarkdown } from "../ai/prompt";
import type { TurnImages } from "../ai/images";
import { CommandRegistry, type CommandContext } from "../commands/types";
import { parseCommand } from "./parse";
import { extractLinks, type LinkRef } from "./links";
import { logger } from "../log";
import type { MemeStore } from "../features/meme";
import type { ReactionService } from "../ai/reaction";
import { ForwardReader, RecentForwards, mentionsRecentForward, type ForwardDigest, type ForwardItem } from "../ai/forward";
import { extractImageMarkers, resolveOutImage } from "../ai/outimages";
import { shouldRetryWithoutImages } from "../ai/errors";
import type { ImageRefStore } from "../ai/imagerefs";

const log = logger("router");

export interface RouterDeps {
  config: AppConfig;
  adapter: Pick<ChatAdapter, "send" | "selfId">;
  commands: CommandRegistry;
  ai?: AiBackend;
  /**
   * 管理员 super 通道（独立 yomi daemon，多几个 meow_* 工具）。只有发件人 QQ 严格命中 bot.admins 的 AI 轮次才会用它；
   * 不传则管理员也走普通通道。
   */
  superAi?: AiBackend;
  memes?: () => MemeStore;
  renderCard?: (ref: LinkRef) => Promise<OutSegment[] | null>;
  now?: () => number;
  /** 取图（下载到临时目录）；不传则不带图。只在消息要交给 AI 时调用 */
  fetchImages?: (own: string[], quoted: string[], forwarded?: string[]) => Promise<TurnImages>;
  /** 读合并转发（聊天合集）内容；不传则只看到 [聊天记录] 占位。只在消息要交给 AI 时才会用 */
  forwardReader?: Pick<ForwardReader, "read">;
  /** AI 发图（meow_image_send）的落盘目录 data_dir/out-images；不传则忽略 [img:…] 标记（标记仍会从文字里去掉） */
  outImagesDir?: string;
  /** 群聊历史（默认纯内存 SQLite，应用装配时传入 data_dir/meowsev.db） */
  history?: ChatHistory;
  /** 群消息贴表情（只会贴表情、不发文字）；不传则关闭 */
  reaction?: ReactionService;
  /** 给本轮附带的图片登记短编号（meow_reverse_image_search 用）；不传则不给编号 */
  imageRefs?: Pick<ImageRefStore, "register">;
}

export type RouteDecision =
  | { kind: "ignore" }
  | { kind: "command"; name: string; args: string[]; argText: string }
  | { kind: "ai"; content: string }
  | { kind: "none" };

/**
 * 预路由（纯函数，便于测试）：
 * 1. 「喵喵 <已注册命令>」→ 命令
 * 2. 「喵喵 <其他>」/ 只发「喵喵」→ AI
 * 3. @机器人 / 回复机器人 / 私聊 → AI
 * 4. 其他 → 不回复（只记录到群聊历史）
 */
export function decide(msg: InboundMessage, cfg: AppConfig, commands: CommandRegistry, hasLinks: boolean): RouteDecision {
  if (cfg.bot.blocked_users.includes(msg.userId)) return { kind: "ignore" };
  if (msg.scene === "group" && cfg.bot.allowed_groups.length && !cfg.bot.allowed_groups.includes(msg.chatId)) {
    return { kind: "ignore" };
  }
  const cmd = parseCommand(msg.text, cfg.bot.command_prefixes);
  if (cmd) {
    if (cmd.name && commands.get(cmd.name)) {
      const argText = cmd.rest.slice(cmd.rest.split(/\s+/)[0].length).trim();
      return { kind: "command", name: cmd.name, args: cmd.args, argText };
    }
    return { kind: "ai", content: cmd.rest || cmd.prefix };
  }
  if (msg.mentionsSelf) return { kind: "ai", content: msg.text };
  if (msg.scene === "private" && cfg.bot.private_chat && !hasLinks) return { kind: "ai", content: msg.text };
  return { kind: "none" };
}

export class Router {
  readonly history: ChatHistory;
  private cardSeen = new Map<string, number>();
  private lastAi = new Map<string, number>();
  /** 近期出现过的合并转发（只登记引用，不请求协议端） */
  private recentForwards = new RecentForwards();

  constructor(private deps: RouterDeps) {
    this.history = deps.history ?? new ChatHistory(60);
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  private async reply(msg: InboundMessage, segments: OutSegment[] | string, quote = true) {
    const segs: OutSegment[] = typeof segments === "string" ? [{ type: "text", text: segments }] : segments;
    const withQuote: OutSegment[] = quote && msg.scene === "group" ? [{ type: "reply", messageId: msg.messageId }, ...segs] : segs;
    await this.deps.adapter.send({ scene: msg.scene, chatId: msg.chatId }, withQuote);
  }

  async handle(msg: InboundMessage): Promise<RouteDecision> {
    const cfg = this.deps.config;
    const key = sessionKey(msg);
    const links = this.linksToCard(msg);
    const decision = decide(msg, cfg, this.deps.commands, links.length > 0);
    if (decision.kind === "ignore") return decision;
    // 贴表情计数：只统计通过了屏蔽/白名单检查的群消息；不阻塞路由（内部异步，永不抛错）
    if (msg.scene === "group") this.deps.reaction?.onGroupMessage(msg);
    // 命令（喵喵 help 之类）对聊天上下文没有帮助，不记入 AI 上下文；但仍进长期归档，方便检索
    if (msg.forwards?.length) this.recentForwards.record(key, msg.messageId, msg.time, msg.forwards);
    if (decision.kind !== "command") this.history.pushMessage(key, msg);
    else this.history.archiveMessage(key, msg);

    const tasks: Promise<unknown>[] = links.map((ref) => this.sendCard(msg, ref));
    if (decision.kind === "command") tasks.push(this.runCommand(msg, decision));
    else if (decision.kind === "ai") tasks.push(this.runAi(msg, decision.content));
    await Promise.allSettled(tasks);
    return decision;
  }

  /** 需要出卡片的链接（同群同链接在 dedupe_secs 内只出一次，一条消息最多 3 张） */
  private linksToCard(msg: InboundMessage): LinkRef[] {
    const cfg = this.deps.config;
    if (!this.deps.renderCard) return [];
    const refs = extractLinks(msg.text, msg.cardPayloads).filter(
      (r) => (r.kind === "bilibili" && cfg.links.bilibili) || (r.kind === "xhh" && cfg.links.xiaoheihe),
    );
    const out: LinkRef[] = [];
    const now = this.now();
    for (const r of refs) {
      const k = `${msg.scene}:${msg.chatId}:${r.kind}:${r.id}`;
      const seen = this.cardSeen.get(k);
      if (seen && now - seen < cfg.links.dedupe_secs * 1000) continue;
      this.cardSeen.set(k, now);
      out.push(r);
      if (out.length >= 3) break;
    }
    if (this.cardSeen.size > 5000) {
      for (const [k, t] of this.cardSeen) if (now - t > cfg.links.dedupe_secs * 1000) this.cardSeen.delete(k);
    }
    return out;
  }

  private async sendCard(msg: InboundMessage, ref: LinkRef) {
    const segs = await this.deps.renderCard!(ref);
    if (segs?.length) await this.reply(msg, segs, false);
  }

  private async runCommand(msg: InboundMessage, d: Extract<RouteDecision, { kind: "command" }>) {
    const cmd = this.deps.commands.get(d.name)!;
    const ctx: CommandContext = {
      msg,
      args: d.args,
      argText: d.argText,
      config: this.deps.config,
      isAdmin: this.deps.config.bot.admins.includes(msg.userId),
      reply: (s) => this.reply(msg, s),
      services: {
        listCommands: () => this.deps.commands.all(),
        resetAiSession: async (m) => {
          this.history.clear(sessionKey(m));
          const [a, b] = await Promise.all([this.deps.ai?.reset(sessionKey(m)), this.deps.superAi?.reset(sessionKey(m))]);
          return (a ?? false) || (b ?? false);
        },
      },
    };
    try {
      log.info(`命令 ${d.name} <- ${msg.userName}(${msg.userId}) @ ${msg.scene}:${msg.chatId}`);
      await cmd.run(ctx);
    } catch (e) {
      log.error(`命令 ${d.name} 出错`, e);
      await this.reply(msg, `命令执行出错了：${(e as Error).message}`).catch(() => {});
    }
  }

  /**
   * 这一轮要读哪些合并转发：
   * 1. 当前消息自带的（私聊直接发给机器人 / 转发 + @）
   * 2. 被回复消息里的（协议端没带出被回复内容时，用近期登记兜底）
   * 3. 以上都没有时，话里像是在指「上面那个聊天记录」才取最近一条
   */
  private async readForwards(msg: InboundMessage, key: string, content: string): Promise<ForwardDigest | undefined> {
    const reader = this.deps.forwardReader;
    if (!reader || !this.deps.config.ai.forward.enabled) return undefined;
    const items: ForwardItem[] = (msg.forwards ?? []).map((ref) => ({ source: "current", ref }));
    let quoted = msg.quotedForwards ?? [];
    if (!quoted.length && msg.replyToMessageId) quoted = this.recentForwards.byMessageId(key, msg.replyToMessageId);
    items.push(...quoted.map((ref): ForwardItem => ({ source: "quoted", ref })));
    if (!items.length && !msg.replyToMessageId && mentionsRecentForward(`${content} ${msg.text}`)) {
      const recent = this.recentForwards.latest(key, msg.time, this.deps.config.ai.forward.recent_window_secs, msg.messageId);
      items.push(...recent.map((ref): ForwardItem => ({ source: "recent", ref })));
    }
    if (!items.length) return undefined;
    try {
      const digest = await reader.read(items);
      const failed = digest.blocks.filter((b) => b.error !== undefined).length;
      log.info(`读取合并转发 ${digest.blocks.length} 个（${digest.blocks.map((b) => `${b.source}:${b.messages}条${b.truncated ? "·截断" : ""}`).join(" ")}）${failed ? `，${failed} 个失败` : ""} @ ${key}`);
      return digest;
    } catch (e) {
      log.warn("读取合并转发出错，按没有处理：", (e as Error).message);
      return undefined;
    }
  }

  /**
   * 入口分流（纯代码判断，不经过模型）：发件人 QQ（协议端给的 sender_id）与 bot.admins 严格全等 → super 通道；
   * 其余一律普通通道。返回本轮要用的后端和超时。
   */
  pickBackend(msg: Pick<InboundMessage, "platform" | "userId">): { ai: AiBackend | undefined; tier: "normal" | "super"; timeoutMs: number } {
    const cfg = this.deps.config;
    if (this.deps.superAi && isAdminSender(cfg, msg)) {
      return { ai: this.deps.superAi, tier: "super", timeoutMs: Math.max(cfg.ai.timeout_secs, cfg.ai.super.timeout_secs) * 1000 };
    }
    return { ai: this.deps.ai, tier: "normal", timeoutMs: cfg.ai.timeout_secs * 1000 };
  }

  private async runAi(msg: InboundMessage, content: string) {
    const cfg = this.deps.config;
    const route = this.pickBackend(msg);
    const ai = route.ai;
    if (!cfg.ai.enabled || !ai) return;
    const now = this.now();
    const last = this.lastAi.get(msg.userId) ?? 0;
    if (now - last < cfg.ai.user_cooldown_secs * 1000) return;
    this.lastAi.set(msg.userId, now);

    const key = sessionKey(msg);
    // 当前消息有文字才会被记入 history（pushMessage 跳过空文本），此时它是最后一条，要排除掉避免重复
    const perTurn = cfg.ai.session_mode === "per_turn";
    const history = perTurn
      ? this.history.recent(key, cfg.ai.history_lines, !!msg.text)
      : this.history.takeSince(key, cfg.ai.history_lines, !!msg.text);
    const wantOwn = msg.imageUrls ?? [];
    const wantQuoted = msg.quotedImageUrls ?? [];
    const fwd = await this.readForwards(msg, key, content);
    const wantFwd = fwd?.imageUrls ?? [];
    let imgs: TurnImages | undefined;
    if (cfg.ai.images.enabled && this.deps.fetchImages && wantOwn.length + wantQuoted.length + wantFwd.length > 0) {
      try {
        imgs = await this.deps.fetchImages(wantOwn, wantQuoted, wantFwd);
      } catch (e) {
        log.warn("取图失败，按纯文字处理：", (e as Error).message);
      }
    }
    const attached = imgs ? [...imgs.own, ...imgs.quoted, ...(imgs.forwarded ?? [])] : [];
    let refs: string[] = [];
    if (attached.length && this.deps.imageRefs) {
      try {
        refs = this.deps.imageRefs.register(key, attached);
      } catch (e) {
        log.warn("登记图片编号失败（不影响看图）：", (e as Error).message);
      }
    }
    const imgInfo = imgs
      ? { own: imgs.own.length, quoted: imgs.quoted.length, forwarded: imgs.forwarded?.length ?? 0, skipped: imgs.skipped, refs }
      : undefined;
    const blocks = fwd?.blocks ?? [];
    const text = buildTurnText(msg, content, history, imgInfo, blocks);
    const groupRule = msg.scene === "group" ? cfg.persona.groups?.[msg.chatId] : undefined;
    const sessionRules = [
      msg.scene === "group" ? `这是 QQ 群 ${msg.chatId} 的会话。` : `这是和 QQ 用户 ${msg.chatId} 的私聊会话。`,
      groupRule ?? "",
    ]
      .filter(Boolean)
      .join("\n");
    try {
      log.info(`AI${route.tier === "super" ? "[super]" : ""} <- ${msg.userName}(${msg.userId}) @ ${key}: ${content.slice(0, 60)}`);
      if (attached.length) log.info(`AI 附带 ${attached.length} 张图片 @ ${key}`);
      let raw: string;
      try {
        raw = await ai.chat({ key, text, sessionRules, images: attached, fresh: perTurn }, route.timeoutMs);
      } catch (e) {
        if (!attached.length || !shouldRetryWithoutImages(e)) throw e;
        // 只有图片/视觉/载荷被拒才退回纯文字再试一次；超时、网络、5xx、限流直接失败，
        // 绝不剥图重试（否则模型会对着没图的第二轮说「没看到图」）
        log.warn("带图回复失败，改为不带图重试：", (e as Error).message);
        const plain = buildTurnText(msg, content, history, { own: 0, quoted: 0, skipped: attached.length + (imgs?.skipped ?? 0), refs }, blocks);
        raw = await ai.chat({ key, text: plain, sessionRules, fresh: perTurn }, route.timeoutMs);
      }
      // 标记要在 stripMarkdown 之前拆掉（和表情包一样），否则可能被当成 Markdown 链接/强调处理
      const { text: noMeme, memeIds } = extractMemeMarkers(raw);
      const { text: replyText, imageIds } = extractImageMarkers(noMeme);
      let out = stripMarkdown(replyText);
      if (out.length > cfg.ai.max_reply_chars) out = out.slice(0, cfg.ai.max_reply_chars) + "…";
      const segs: OutSegment[] = [];
      if (out) segs.push({ type: "text", text: out });
      const store = this.deps.memes?.();
      const meme = memeIds.length && store ? store.byId(memeIds[0]) : undefined;
      if (meme?.allowAI) {
        try {
          const file = store!.imagePath(meme);
          if (existsSync(file)) segs.push({ type: "image", file, summary: meme.name });
          else log.warn(`表情包文件不存在，已跳过：${meme.id} @ ${key}`);
        } catch {}
      }
      let netImages = 0;
      if (this.deps.outImagesDir) {
        for (const id of imageIds) {
          if (netImages >= Math.max(0, cfg.ai.images.max_send_per_reply)) {
            log.warn(`AI 回复里的图片超过上限 ${cfg.ai.images.max_send_per_reply}，多余的已丢弃 @ ${key}`);
            break;
          }
          const file = resolveOutImage(id, this.deps.outImagesDir);
          if (!file) {
            log.warn(`AI 回复里的图片标记无效或文件已过期：${id.slice(0, 40)} @ ${key}`);
            continue;
          }
          segs.push({ type: "image", file, summary: "图片" });
          netImages++;
        }
      }
      if (!segs.length) {
        log.warn(`AI 回复为空，未发送 @ ${key}`);
        return;
      }
      await this.reply(msg, segs);
      log.info(`AI -> @ ${key}: ${out.slice(0, 60)}${out.length > 60 ? "…" : ""}${meme?.allowAI && segs.some((s) => s.type === "image" && s.summary === meme.name) ? " [+表情包]" : ""}${netImages ? ` [+${netImages}图]` : ""}`);
      // 把 bot 自己发出去的话记进短期上下文 + 归档（下一轮的「最近 N 条」要能看到）；自己的消息不会再从协议端回流，不会重复。
      // 只发了表情包/图片没有文字时记一个占位，免得上下文里凭空少一句
      const recorded = out || (meme?.allowAI ? `[表情包:${meme.name}]` : "[图片]");
      this.history.push(key, { time: Math.floor(this.now() / 1000), userId: this.deps.adapter.selfId() ?? "bot", userName: cfg.bot.name, text: recorded, fromBot: true });
    } catch (e) {
      log.error(`AI 回复失败 @ ${key}：`, (e as Error).message);
      await this.reply(msg, "喵…我脑子卡住了，稍后再试试 (･_･)").catch(() => {});
    }
  }
}
