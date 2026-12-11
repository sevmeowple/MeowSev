import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from "node:fs";
import path from "node:path";
import type { AiBackend, AiTurn } from "./types";
import { logger } from "../log";
import { AiNoReplyError, AiTimeoutError } from "./errors";
import { WIRE_MAX_FRAME, unixSocketPath, wireCall, type WireCall } from "./wire";

const log = logger("yomi");

/** 测试过的 yomi 版本（wire proto 35）。升级前先在本地跑一遍 `bun test` 和冒烟测试 */
export const PINNED_YOMI_VERSION = "0.13.9";
export const PINNED_YOMI_PROTO = 35;
/** yomi 会话规则文件上限 */
export const RULES_MAX_BYTES = 4096;

export interface YomiOptions {
  bin: string;
  /** yomi config.toml 路径（YOMI_CONFIG） */
  config: string;
  /** daemon socket（YOMI_SOCKET），如 unix:///Users/me/.yomi-meowsev/daemon.sock */
  socket: string;
  /** yomi 的 data_dir（写会话规则用） */
  dataDir: string;
  /** 会话工作目录：空目录，AI 没有文件工具，只是给 yomi 一个落脚点 */
  workDir: string;
  /** 本地保存「会话键 → yomi session_id」映射的文件 */
  mapFile: string;
  pollIntervalMs?: number;
  /** 可注入，测试用 */
  exec?: Exec;
  /** 直连 daemon 的 wire 调用（带图 send_message 用）；默认按 socket 自动建立，非 unix:// 时为空 */
  wire?: WireCall;
}

/** `yomi rpc` 从 stdin 读 PARAMS 实测在 409,600 字节处硬截断（yomi 0.13.9 二进制自身的限制） */
export const YOMI_RPC_STDIN_CAP = 409600;
/** 单帧 8 MiB 上限里给 JSON 外壳和文本留的余量，图片 base64 总量不超过这个预算 */
export const IMAGE_BASE64_BUDGET = WIRE_MAX_FRAME - 256 * 1024;

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
}
export type Exec = (args: string[], opts: { stdin?: string; env: Record<string, string>; timeoutMs: number }) => Promise<ExecResult>;

export const bunExec =
  (bin: string): Exec =>
  async (args, { stdin, env, timeoutMs }) => {
    const proc = Bun.spawn([bin, ...args], {
      env: { ...process.env, ...env },
      stdin: stdin !== undefined ? new Blob([stdin]) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => proc.kill(), timeoutMs);
    try {
      const [stdout, stderr, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      return { code, stdout, stderr };
    } finally {
      clearTimeout(timer);
    }
  };

interface YomiMessage {
  id: string;
  kind: "user" | "assistant" | string;
  content?: { type: string; text?: string }[];
  finish_reason?: string;
}

export function assistantText(m: YomiMessage): string {
  return (m.content ?? [])
    .filter((c) => c.type === "text" && c.text)
    .map((c) => c.text)
    .join("")
    .trim();
}

/** 取 count 之后最后一条有文字的 assistant 消息 */
export function pickReply(messages: YomiMessage[], count: number): string | null {
  const fresh = messages.slice(count);
  for (let i = fresh.length - 1; i >= 0; i--) {
    if (fresh[i].kind === "assistant") {
      const t = assistantText(fresh[i]);
      if (t) return t;
    }
  }
  return null;
}

export class YomiBackend implements AiBackend {
  readonly name = "yomi";
  private exec: Exec;
  private wire?: WireCall;
  private map: Record<string, string> = {};
  private queues = new Map<string, Promise<unknown>>();

  constructor(private opts: YomiOptions) {
    this.exec = opts.exec ?? bunExec(opts.bin);
    const sp = unixSocketPath(opts.socket);
    this.wire = opts.wire ?? (sp ? (m, p, t) => wireCall(sp, m, p, t) : undefined);
    if (existsSync(opts.mapFile)) {
      try {
        this.map = JSON.parse(readFileSync(opts.mapFile, "utf8"));
      } catch {
        log.warn("会话映射文件损坏，忽略：", opts.mapFile);
      }
    }
  }

  private env() {
    return { YOMI_CONFIG: this.opts.config, YOMI_SOCKET: this.opts.socket };
  }

  private async cli(args: string[], stdin?: string, timeoutMs = 30000): Promise<string> {
    const r = await this.exec(args, { stdin, env: this.env(), timeoutMs });
    if (r.code !== 0) throw new Error(`yomi ${args.slice(0, 2).join(" ")} 失败(${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
    return r.stdout;
  }

  /** 无参数的方法（如 hello）不能传 {}，否则 yomi 报 "expected unit" */
  async rpc<T = any>(method: string, params?: Record<string, unknown>): Promise<T> {
    const args = ["rpc", "--compact", method];
    if (params !== undefined) args.push(JSON.stringify(params));
    const out = await this.cli(args);
    return JSON.parse(out.trim() || "null") as T;
  }

  async ping(): Promise<boolean> {
    try {
      const h = await this.rpc<{ version: string; proto: number; min_proto: number }>("hello");
      if (h.version !== PINNED_YOMI_VERSION) {
        log.warn(`yomi daemon 版本 ${h.version} 与锁定版本 ${PINNED_YOMI_VERSION} 不同，协议可能有变化`);
      }
      if (h.min_proto > PINNED_YOMI_PROTO || h.proto < PINNED_YOMI_PROTO) {
        log.error(`yomi wire 协议不兼容：daemon proto ${h.min_proto}..${h.proto}，本 bridge 按 ${PINNED_YOMI_PROTO} 开发`);
        return false;
      }
      return true;
    } catch (e) {
      log.warn("yomi daemon 不可用：", (e as Error).message);
      return false;
    }
  }

  private saveMap() {
    mkdirSync(path.dirname(this.opts.mapFile), { recursive: true });
    const tmp = this.opts.mapFile + ".tmp";
    writeFileSync(tmp, JSON.stringify(this.map, null, 2));
    renameSync(tmp, this.opts.mapFile);
  }

  writeRules(sessionId: string, rules: string) {
    const dir = path.join(this.opts.dataDir, "sessions", "rules");
    mkdirSync(dir, { recursive: true });
    let buf = Buffer.from(rules, "utf8");
    if (buf.length > RULES_MAX_BYTES) {
      log.warn(`会话规则超过 ${RULES_MAX_BYTES} 字节，已截断`);
      buf = buf.subarray(0, RULES_MAX_BYTES);
      // 不要截断在 UTF-8 多字节字符中间
      buf = Buffer.from(buf.toString("utf8").replace(/\uFFFD+$/, ""), "utf8");
    }
    writeFileSync(path.join(dir, `${sessionId}.md`), buf);
  }

  /** 找到（或新建）会话键对应的 yomi session */
  async sessionFor(key: string, rules?: string): Promise<string> {
    const known = this.map[key];
    if (known) {
      try {
        await this.rpc("get_session", { session_id: known });
        return known;
      } catch {
        log.warn(`会话 ${known}（${key}）已不存在，重新创建`);
      }
    }
    mkdirSync(this.opts.workDir, { recursive: true });
    const created = await this.rpc<any>("create_session", {
      auto_approve_level: "safe",
      working_dir: this.opts.workDir,
    });
    const sid: string = typeof created === "string" ? created : created?.session_id ?? created?.id;
    if (!sid) throw new Error(`create_session 返回了意外的结果: ${JSON.stringify(created)}`);
    if (rules) this.writeRules(sid, rules);
    this.map[key] = sid;
    this.saveMap();
    log.info(`为 ${key} 创建 yomi 会话 ${sid}`);
    return sid;
  }

  /**
   * 把一轮用户消息送进会话。纯文本走 `session send`；带图片时用 `send_message` RPC 的
   * content blocks（text + OpenAI 风格 image_url data URL）。
   * 带图请求不能走 `yomi rpc`：它从 stdin 读 PARAMS 在 409,600 字节处截断（实测，yomi 二进制自身限制），
   * 命令行参数又受 ARG_MAX 限制，所以直连 daemon 的 unix socket（wire 帧上限 8 MiB）。
   * 图片 base64 总量超过帧预算时，后面的图片（优先级低）丢弃并在文本里注明，不让整轮失败。
   * daemon 会把图片落盘成 asset，会话历史里不膨胀。
   */
  private async deliver(sid: string, turn: AiTurn): Promise<void> {
    if (!turn.images?.length) {
      await this.cli(["session", "send", "-s", sid], turn.text);
      return;
    }
    const parts: { mime: string; b64: string }[] = [];
    let used = 0;
    let dropped = 0;
    for (const img of turn.images) {
      const b64 = readFileSync(img.path).toString("base64");
      const cost = b64.length + img.mime.length + 40;
      if (used + cost > IMAGE_BASE64_BUDGET) {
        dropped++;
        continue;
      }
      used += cost;
      parts.push({ mime: img.mime, b64 });
    }
    if (dropped) log.warn(`图片总体积超过 wire 帧预算（${Math.round(IMAGE_BASE64_BUDGET / 1024 / 1024)}MB），丢弃 ${dropped} 张`);
    const text = dropped ? `${turn.text}\n（另有 ${dropped} 张图片因体积过大没能附带）` : turn.text;
    const blocks: unknown[] = [{ type: "text", text }];
    for (const p of parts) blocks.push({ type: "image_url", image_url: { url: `data:${p.mime};base64,${p.b64}` } });
    const params = { session_id: sid, blocks };
    if (this.wire) {
      await this.wire("send_message", params, 60000);
      return;
    }
    const json = JSON.stringify(params);
    if (Buffer.byteLength(json) > YOMI_RPC_STDIN_CAP) {
      throw new Error(`带图请求 ${Buffer.byteLength(json)} 字节，超过 yomi rpc stdin 上限 ${YOMI_RPC_STDIN_CAP}，且 socket 不是 unix:// 无法直连`);
    }
    await this.cli(["rpc", "--compact", "send_message"], json, 60000);
  }

  /** 同一个会话的请求串行执行 */
  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    this.queues.set(key, next);
    const cleanup = () => {
      if (this.queues.get(key) === next) this.queues.delete(key);
    };
    next.then(cleanup, cleanup);
    return next;
  }

  /**
   * 每轮无状态：拿到会话后先 clear_session（实测 0.13.9：清空全部消息，sessions/rules/<sid>.md 保留，
   * 清完立刻可 send；对不存在的会话也不报错——所以先由 sessionFor 用 get_session 确认会话还在）。
   * clear 失败就丢掉旧映射、新建一个会话，和 reset() 的兜底一致。规则每轮重写，群规则改动立刻生效。
   */
  private async freshSession(key: string, rules?: string): Promise<string> {
    let sid = await this.sessionFor(key, rules);
    try {
      await this.rpc("clear_session", { session_id: sid });
    } catch (e) {
      log.warn(`clear_session 失败（${key} ${sid}），改为新建会话：`, (e as Error).message);
      delete this.map[key];
      this.saveMap();
      sid = await this.sessionFor(key, rules);
    }
    if (rules) this.writeRules(sid, rules);
    return sid;
  }

  chat(turn: AiTurn, timeoutMs: number): Promise<string> {
    return this.serialize(turn.key, async () => {
      const sid = turn.fresh ? await this.freshSession(turn.key, turn.sessionRules) : await this.sessionFor(turn.key, turn.sessionRules);
      const before = await this.rpc<YomiMessage[]>("list_messages", { session_id: sid });
      const count = before.length;
      await this.deliver(sid, turn);
      const deadline = Date.now() + timeoutMs;
      const interval = this.opts.pollIntervalMs ?? 600;
      let idleWithoutReply = 0;
      while (Date.now() < deadline) {
        await Bun.sleep(interval);
        const s = await this.rpc<{ phase: string }>("get_session", { session_id: sid });
        if (s.phase !== "idle") {
          idleWithoutReply = 0;
          continue;
        }
        const msgs = await this.rpc<YomiMessage[]>("list_messages", { session_id: sid });
        const reply = pickReply(msgs, count);
        if (reply) return reply;
        // 刚发出去时 daemon 可能还没开始跑（phase 仍是 idle）；连续多次 idle 且无回复才算失败
        if (msgs.length > count && ++idleWithoutReply >= 5) {
          throw new AiNoReplyError("yomi 本轮结束但没有文字回复（可能是模型调用失败，见 yomi 日志）");
        }
      }
      await this.cli(["session", "cancel", "-s", sid]).catch(() => {});
      throw new AiTimeoutError(`yomi 回复超时（${Math.round(timeoutMs / 1000)}s）`);
    });
  }

  async reset(key: string): Promise<boolean> {
    const sid = this.map[key];
    if (!sid) return false;
    return this.serialize(key, async () => {
      try {
        await this.rpc("clear_session", { session_id: sid });
        return true;
      } catch (e) {
        log.warn("clear_session 失败，改为新建会话：", (e as Error).message);
        delete this.map[key];
        this.saveMap();
        return true;
      }
    });
  }
}
