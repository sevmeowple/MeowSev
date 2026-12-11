import type { ForwardRef, ForwardedNode } from "../adapter/types";
import { logger } from "../log";

const log = logger("forward");

/** 读合并转发（聊天合集）时的安全上限：再大的合集也不会撑爆上下文或卡住回复 */
export interface ForwardLimits {
  /** 最大层数：1 = 只读最外层；3 = 最外层 + 嵌套 2 层 */
  maxDepth: number;
  /** 一轮里最多读多少条消息（含嵌套） */
  maxMessages: number;
  /** 一轮里最多输出多少字（含嵌套） */
  maxChars: number;
  /** 最多附带几张转发里的图片 */
  maxImages: number;
  /** 一轮里最多展开几个合并转发（当前消息 / 被回复 / 近期，各算一个） */
  maxForwards: number;
  /** 一轮里最多请求协议端几次（嵌套每层都要一次） */
  maxFetches: number;
  /** 单条消息最多保留多少字 */
  maxLineChars: number;
  /** 单次请求超时 */
  timeoutMs: number;
  /** 取回内容的缓存时间（同一个合集被反复追问时不重复请求） */
  cacheTtlMs: number;
}

export const DEFAULT_FORWARD_LIMITS: ForwardLimits = {
  maxDepth: 3,
  maxMessages: 50,
  maxChars: 5000,
  maxImages: 3,
  maxForwards: 3,
  maxFetches: 8,
  maxLineChars: 400,
  timeoutMs: 10_000,
  cacheTtlMs: 10 * 60_000,
};

export type ForwardSource = "current" | "quoted" | "recent";

export interface ForwardItem {
  source: ForwardSource;
  ref: ForwardRef;
}

export interface ForwardBlock {
  source: ForwardSource;
  ref: ForwardRef;
  /** 渲染好的正文（每行一条消息，嵌套的缩进）；读取失败时为空 */
  text: string;
  /** 实际输出了多少条消息（含嵌套） */
  messages: number;
  /** 是否因为上限被截断（条数/字数/层数/请求次数） */
  truncated: boolean;
  /** 读取失败的原因（失败时只能给模型看预览） */
  error?: string;
}

export interface ForwardDigest {
  blocks: ForwardBlock[];
  /** 转发里的图片临时 URL，已按 maxImages 截断（按消息顺序，只含最终输出了的消息） */
  imageUrls: string[];
}

export type ForwardFetcher = (forwardId: string, timeoutMs: number) => Promise<ForwardedNode[]>;

function stamp(ts: number): string {
  if (!ts) return "--:--";
  const parts = new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai",
    hour12: false,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  })
    .formatToParts(new Date(ts * 1000))
    .reduce<Record<string, string>>((a, p) => ((a[p.type] = p.value), a), {});
  return `${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? t.slice(0, max) + "…" : t;
}

interface Budget {
  messages: number;
  chars: number;
  fetches: number;
  images: string[];
  truncated: boolean;
  error?: string;
}

/** 在限额内读取合并转发内容：递归嵌套、截断、缓存、失败降级。read() 永远不抛错。 */
export class ForwardReader {
  private cache = new Map<string, { t: number; nodes: ForwardedNode[] }>();
  private inflight = new Map<string, Promise<ForwardedNode[]>>();

  constructor(
    private fetchFn: ForwardFetcher,
    private limits: ForwardLimits = DEFAULT_FORWARD_LIMITS,
    private now: () => number = Date.now,
  ) {}

  private async load(id: string): Promise<ForwardedNode[]> {
    const hit = this.cache.get(id);
    if (hit && this.now() - hit.t < this.limits.cacheTtlMs) return hit.nodes;
    let p = this.inflight.get(id);
    if (!p) {
      p = (async () => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const timeout = new Promise<never>((_, rej) => {
            timer = setTimeout(() => rej(new Error("读取超时")), this.limits.timeoutMs + 500);
          });
          const nodes = await Promise.race([this.fetchFn(id, this.limits.timeoutMs), timeout]);
          this.cache.set(id, { t: this.now(), nodes });
          if (this.cache.size > 50) {
            const oldest = [...this.cache.entries()].sort((a, b) => a[1].t - b[1].t)[0];
            if (oldest) this.cache.delete(oldest[0]);
          }
          return nodes;
        } finally {
          if (timer) clearTimeout(timer);
          this.inflight.delete(id);
        }
      })();
      this.inflight.set(id, p);
    }
    return p;
  }

  async read(items: ForwardItem[]): Promise<ForwardDigest> {
    const L = this.limits;
    const budget: Budget = { messages: 0, chars: 0, fetches: 0, images: [], truncated: false };
    const blocks: ForwardBlock[] = [];
    const seen = new Set<string>();
    for (const item of items) {
      if (blocks.length >= L.maxForwards) break;
      if (!item.ref.id || seen.has(item.ref.id)) continue;
      seen.add(item.ref.id);
      const lines: string[] = [];
      const beforeMessages = budget.messages;
      budget.truncated = false;
      budget.error = undefined;
      try {
        await this.render(item.ref, 1, "", lines, budget, new Set([item.ref.id]));
      } catch (e) {
        budget.error = (e as Error).message;
      }
      const topFailed = budget.error !== undefined && lines.length === 0;
      blocks.push({
        source: item.source,
        ref: item.ref,
        text: topFailed ? "" : lines.join("\n"),
        messages: budget.messages - beforeMessages,
        truncated: budget.truncated,
        ...(topFailed ? { error: budget.error } : {}),
      });
    }
    return { blocks, imageUrls: budget.images.slice(0, L.maxImages) };
  }

  private async render(ref: ForwardRef, depth: number, indent: string, lines: string[], b: Budget, path: Set<string>) {
    const L = this.limits;
    if (b.fetches >= L.maxFetches) {
      b.truncated = true;
      lines.push(`${indent}（请求次数已达上限，没有展开）`);
      return;
    }
    b.fetches++;
    let nodes: ForwardedNode[];
    try {
      nodes = await this.load(ref.id);
    } catch (e) {
      const msg = (e as Error).message || "未知错误";
      log.warn(`读取合并转发失败：${msg}`);
      if (depth === 1) {
        b.error = msg;
        return;
      }
      lines.push(`${indent}（嵌套的聊天记录读取失败：${oneLine(msg, 80)}）`);
      b.truncated = true;
      return;
    }
    if (!nodes.length && depth === 1) {
      b.error = "合并转发里没有可读的消息（可能已过期）";
      return;
    }
    for (let i = 0; i < nodes.length; i++) {
      if (b.messages >= L.maxMessages || b.chars >= L.maxChars) {
        b.truncated = true;
        lines.push(`${indent}…（已截断，这一层后面还有 ${nodes.length - i} 条没显示）`);
        return;
      }
      const n = nodes[i];
      const line = `${indent}[${stamp(n.time)}] ${n.senderName}: ${oneLine(n.text, L.maxLineChars) || "（空）"}`;
      lines.push(line);
      b.chars += line.length;
      b.messages++;
      for (const u of n.imageUrls) if (b.images.length < L.maxImages && !b.images.includes(u)) b.images.push(u);
      for (const nested of n.forwards) {
        if (path.has(nested.id)) continue;
        if (depth + 1 > L.maxDepth) {
          b.truncated = true;
          lines.push(`${indent}  （嵌套聊天记录「${oneLine(nested.title, 30)}」层级太深，没有展开）`);
          continue;
        }
        lines.push(`${indent}  ┌ 嵌套聊天记录「${oneLine(nested.title, 30)}」`);
        path.add(nested.id);
        await this.render(nested, depth + 1, indent + "  │ ", lines, b, path);
        path.delete(nested.id);
      }
    }
  }
}

/** 近期出现过的合并转发登记（只存引用，不请求协议端）：用来回答「看看上面那个聊天记录」 */
export class RecentForwards {
  private map = new Map<string, { messageId: string; time: number; ref: ForwardRef }[]>();

  constructor(private perChat = 10, private maxChats = 500) {}

  record(key: string, messageId: string, time: number, refs: ForwardRef[]) {
    if (!refs.length) return;
    const list = this.map.get(key) ?? [];
    for (const ref of refs) {
      if (!list.some((e) => e.ref.id === ref.id && e.messageId === messageId)) list.push({ messageId, time, ref });
    }
    while (list.length > this.perChat) list.shift();
    this.map.delete(key);
    this.map.set(key, list);
    if (this.map.size > this.maxChats) {
      const first = this.map.keys().next().value;
      if (first !== undefined) this.map.delete(first);
    }
  }

  byMessageId(key: string, messageId: string): ForwardRef[] {
    return (this.map.get(key) ?? []).filter((e) => e.messageId === messageId).map((e) => e.ref);
  }

  /** 最近一条（时间窗口内、不是 excludeMessageId 的）合并转发 */
  latest(key: string, nowSecs: number, windowSecs: number, excludeMessageId?: string): ForwardRef[] {
    const list = this.map.get(key) ?? [];
    for (let i = list.length - 1; i >= 0; i--) {
      const e = list[i];
      if (e.messageId === excludeMessageId) continue;
      if (nowSecs - e.time > windowSecs) continue;
      return list.filter((x) => x.messageId === e.messageId).map((x) => x.ref);
    }
    return [];
  }
}

/** 没回复/没带转发的 @，只有话里像是在指「上面那个聊天记录」时才去取近期转发，避免每句闲聊都多一次请求 */
const RECENT_HINT = /聊天记录|聊天合集|合集|合并转发|转发|上面|上边|上头|上一条|刚才|刚刚|那条|这条|总结|概括|复盘|梳理|说了啥|说了什么|讲了啥|讲了什么|看看|看下|看一下|评价|锐评|吐槽|谁对|谁错|什么情况|咋回事|怎么回事/;
export function mentionsRecentForward(text: string): boolean {
  return RECENT_HINT.test(text);
}
