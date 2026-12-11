import { parse } from "smol-toml";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export interface AppConfig {
  bot: {
    name: string;
    command_prefixes: string[];
    admins: string[];
    allowed_groups: string[];
    blocked_users: string[];
    private_chat: boolean;
  };
  qq: {
    adapter: "milky";
    milky: { base_url: string; access_token: string };
  };
  ai: {
    enabled: boolean;
    backend: "yomi";
    timeout_secs: number;
    user_cooldown_secs: number;
    /**
     * 每轮附带给 AI 的最近聊天条数（含 bot 自己的回复，不含当前这条）。
     * session_mode = "persistent" 时仍是「上次回复之后」的最多这么多条（不含 bot 自己）。
     */
    history_lines: number;
    /** per_turn（默认）：每轮先清空 yomi 会话，上下文只靠最近 history_lines 条；persistent：同一个群一直累积会话 */
    session_mode: "per_turn" | "persistent";
    max_reply_chars: number;
    yomi: { bin: string; config: string; socket: string };
    /**
     * 管理员 super 通道：入口按发件人 QQ 严格匹配 bot.admins 分流到独立的 yomi daemon（独立 data_dir / socket /
     * config / tools / 白名单 hook），只比普通通道多几个 meow_* 工具（meow_web_fetch、meow_browser），
     * 内置 shell/read/write 等依然全部屏蔽。普通群友永远走普通 daemon，碰不到这些工具。
     */
    super: {
      /** 开关；同时 bot.admins 非空才真正生效 */
      enabled: boolean;
      config: string;
      socket: string;
      /** super 轮次的超时（要开浏览器、多次搜索，比普通轮次长） */
      timeout_secs: number;
      /** super agent 单轮最多工具迭代次数 */
      max_iterations: number;
      web_fetch: { timeout_secs: number; max_chars: number; max_mb: number };
      browser: {
        enabled: boolean;
        /** Chrome/Chromium 可执行文件；留空自动找（puppeteer 缓存的 Chrome → /Applications 里的 Chrome → chrome-headless-shell） */
        executable_path: string;
        timeout_secs: number;
        max_chars: number;
      };
    };
    /** 图片理解：被 AI 处理的消息里的图片会下载到 data_dir/images 并作为附件发给模型 */
    images: {
      enabled: boolean;
      max_per_turn: number;
      max_mb: number;
      timeout_secs: number;
      /** 临时文件保留小时数 */
      keep_hours: number;
      /** 直连下载失败后重试用的 HTTP 代理，留空不重试 */
      proxy: string;
      /** AI 一条回复最多往群里发几张网络图片（meow_image_send 下载的） */
      max_send_per_reply: number;
    };
    /** 读合并转发（聊天合集）：只在消息要交给 AI 时才向协议端取内容 */
    forward: {
      enabled: boolean;
      /** 最大层数：1 = 只读最外层；3 = 外层 + 嵌套 2 层 */
      max_depth: number;
      max_messages: number;
      max_chars: number;
      /** 最多附带几张转发里的图片（还要受 ai.images.max_per_turn 限制） */
      max_images: number;
      timeout_secs: number;
      /** 「看看上面那个聊天记录」这类话最多回溯多少秒内出现过的转发 */
      recent_window_secs: number;
    };
    model: {
      provider: string;
      endpoint: string;
      model_id: string;
      api_key: string;
      temperature?: number;
      context_window: number;
      allow_web_search: boolean;
    };
  };
  persona: {
    master: string;
    self_qq: string;
    extra: string;
    groups: Record<string, string>;
  };
  links: { bilibili: boolean; xiaoheihe: boolean; dedupe_secs: number };
  features: {
    meme_config: string;
    meme_dir: string;
    bus_image: string;
    gx_bus_image: string;
    use_browser: boolean;
  };
  /** 群消息「贴表情」：每 N 条群消息让模型单次判断一次，只贴表情，绝不发文字 */
  reaction: { enabled: boolean; every_n_messages: number; window_size: number; timeout_secs: number };
  /** 联网搜索：meow_web_search（本机 SearXNG）+ meow_reverse_image_search（以图搜图） */
  search: {
    /** 开启 meow_web_search；开启时会屏蔽 yomi 内置的 web_search（它硬抓 DuckDuckGo/Bing，经常空返回） */
    enabled: boolean;
    /** SearXNG 地址（需在 settings.yml 里开启 search.formats: json） */
    searxng_url: string;
    timeout_secs: number;
    /** 默认返回条数（工具参数 limit 可调，最多 15） */
    max_results: number;
    reverse_image: {
      enabled: boolean;
      /** 单个后端（trace.moe / Yandex / SauceNAO）的超时 */
      timeout_secs: number;
      /** 访问以图搜图后端用的 HTTP 代理，留空直连 */
      proxy: string;
    };
  };
  admin: { enabled: boolean; host: string; port: number };
  storage: { data_dir: string; history_capacity: number; log_retention_days: number };
  /** 配置文件所在目录，相对路径都以它为基准 */
  baseDir: string;
}

export const DEFAULT_CONFIG: Omit<AppConfig, "baseDir"> = {
  bot: {
    name: "喵喵",
    command_prefixes: ["喵喵"],
    admins: [],
    allowed_groups: [],
    blocked_users: [],
    private_chat: true,
  },
  qq: { adapter: "milky", milky: { base_url: "http://127.0.0.1:3010", access_token: "" } },
  ai: {
    enabled: true,
    backend: "yomi",
    timeout_secs: 120,
    user_cooldown_secs: 3,
    history_lines: 15,
    session_mode: "per_turn",
    max_reply_chars: 1500,
    yomi: {
      bin: "~/.yomi-meowsev/bin/yomi",
      config: "~/.yomi-meowsev/config.toml",
      socket: "unix://~/.yomi-meowsev/daemon.sock",
    },
    super: {
      enabled: true,
      config: "~/.yomi-meowsev-super/config.toml",
      socket: "unix://~/.yomi-meowsev-super/daemon.sock",
      timeout_secs: 300,
      max_iterations: 20,
      web_fetch: { timeout_secs: 15, max_chars: 8000, max_mb: 3 },
      browser: { enabled: true, executable_path: "", timeout_secs: 60, max_chars: 6000 },
    },
    images: { enabled: true, max_per_turn: 4, max_mb: 10, timeout_secs: 15, keep_hours: 6, proxy: "", max_send_per_reply: 3 },
    forward: { enabled: true, max_depth: 3, max_messages: 50, max_chars: 5000, max_images: 3, timeout_secs: 10, recent_window_secs: 900 },
    model: {
      provider: "openai",
      endpoint: "",
      model_id: "",
      api_key: "",
      context_window: 131072,
      allow_web_search: true,
    },
  },
  persona: { master: "", self_qq: "", extra: "", groups: {} },
  links: { bilibili: true, xiaoheihe: true, dedupe_secs: 300 },
  features: {
    meme_config: "../Server/memes.toml",
    meme_dir: "../Server/public/meme",
    bus_image: "../Server/bus.jpg",
    gx_bus_image: "../Server/src/data/ustc/gxbus.png",
    use_browser: true,
  },
  reaction: { enabled: true, every_n_messages: 500, window_size: 10, timeout_secs: 20 },
  search: {
    enabled: true,
    searxng_url: "http://127.0.0.1:8888",
    timeout_secs: 10,
    max_results: 8,
    reverse_image: { enabled: true, timeout_secs: 20, proxy: "" },
  },
  admin: { enabled: true, host: "127.0.0.1", port: 6041 },
  storage: { data_dir: "./data", history_capacity: 60, log_retention_days: 365 },
};

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "::1", "localhost"]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v) && !(v instanceof Date);
}

/** 深合并：用户配置覆盖默认值（数组整体替换） */
export function deepMerge<T>(base: T, override: unknown): T {
  if (!isPlainObject(override)) return base;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override)) {
    const b = out[k];
    out[k] = isPlainObject(b) && isPlainObject(v) ? deepMerge(b, v) : v;
  }
  return out as T;
}

/** 展开 ~ 并把相对路径解析到 baseDir */
export function resolvePath(p: string, baseDir: string): string {
  if (!p) return p;
  if (p === "~" || p.startsWith("~/")) return path.join(homedir(), p.slice(1));
  return path.isAbsolute(p) ? p : path.resolve(baseDir, p);
}

/** unix://~/x.sock → unix:///home/u/x.sock；ws:// 原样返回 */
export function resolveSocket(s: string): string {
  if (s.startsWith("unix://")) {
    const rest = s.slice("unix://".length);
    return "unix://" + resolvePath(rest, process.cwd());
  }
  return s;
}

export function validateConfig(cfg: AppConfig): string[] {
  const errors: string[] = [];
  if (!LOOPBACK_HOSTS.has(cfg.admin.host)) {
    errors.push(`admin.host 只能是 127.0.0.1 / ::1 / localhost（当前: ${cfg.admin.host}）`);
  }
  if (!Number.isInteger(cfg.storage.history_capacity) || cfg.storage.history_capacity < 1) {
    errors.push(`storage.history_capacity 需为正整数（当前: ${cfg.storage.history_capacity}）`);
  }
  if (!Number.isInteger(cfg.ai.history_lines) || cfg.ai.history_lines < 1) {
    errors.push(`ai.history_lines 需为正整数（当前: ${cfg.ai.history_lines}）`);
  } else if (Number.isInteger(cfg.storage.history_capacity) && cfg.ai.history_lines > cfg.storage.history_capacity) {
    errors.push(`ai.history_lines（${cfg.ai.history_lines}）不能超过 storage.history_capacity（${cfg.storage.history_capacity}）`);
  }
  if (cfg.ai.session_mode !== "per_turn" && cfg.ai.session_mode !== "persistent") {
    errors.push(`ai.session_mode 只能是 "per_turn" 或 "persistent"（当前: ${String(cfg.ai.session_mode)}）`);
  }
  if (!Number.isInteger(cfg.storage.log_retention_days) || cfg.storage.log_retention_days < 0) {
    errors.push(`storage.log_retention_days 需为非负整数，0 表示永久保留（当前: ${cfg.storage.log_retention_days}）`);
  }
  if (!Number.isInteger(cfg.reaction.every_n_messages) || cfg.reaction.every_n_messages < 1) {
    errors.push(`reaction.every_n_messages 需为 >= 1 的整数（当前: ${cfg.reaction.every_n_messages}）`);
  }
  if (!Number.isInteger(cfg.reaction.window_size) || cfg.reaction.window_size < 1 || cfg.reaction.window_size > 50) {
    errors.push(`reaction.window_size 需为 1~50 的整数（当前: ${cfg.reaction.window_size}）`);
  }
  if (!(cfg.reaction.timeout_secs > 0)) errors.push(`reaction.timeout_secs 需为正数（当前: ${cfg.reaction.timeout_secs}）`);
  for (const k of ["max_depth", "max_messages", "max_chars", "max_images", "recent_window_secs"] as const) {
    const v = cfg.ai.forward[k];
    if (!Number.isInteger(v) || v < (k === "max_images" ? 0 : 1)) errors.push(`ai.forward.${k} 需为${k === "max_images" ? "非负" : "正"}整数（当前: ${v}）`);
  }
  if (!(cfg.ai.forward.timeout_secs > 0)) errors.push(`ai.forward.timeout_secs 需为正数（当前: ${cfg.ai.forward.timeout_secs}）`);
  if (cfg.search.enabled && !/^https?:\/\//.test(cfg.search.searxng_url)) errors.push("search.searxng_url 需以 http(s):// 开头");
  if (!(cfg.search.timeout_secs > 0)) errors.push(`search.timeout_secs 需为正数（当前: ${cfg.search.timeout_secs}）`);
  if (!Number.isInteger(cfg.search.max_results) || cfg.search.max_results < 1 || cfg.search.max_results > 15) {
    errors.push(`search.max_results 需为 1~15 的整数（当前: ${cfg.search.max_results}）`);
  }
  if (!(cfg.search.reverse_image.timeout_secs > 0)) errors.push(`search.reverse_image.timeout_secs 需为正数（当前: ${cfg.search.reverse_image.timeout_secs}）`);
  const sup = cfg.ai.super;
  if (!(sup.timeout_secs > 0)) errors.push(`ai.super.timeout_secs 需为正数（当前: ${sup.timeout_secs}）`);
  if (!Number.isInteger(sup.max_iterations) || sup.max_iterations < 1 || sup.max_iterations > 50) {
    errors.push(`ai.super.max_iterations 需为 1~50 的整数（当前: ${sup.max_iterations}）`);
  }
  if (!(sup.web_fetch.timeout_secs > 0) || !(sup.web_fetch.max_chars >= 500) || !(sup.web_fetch.max_mb > 0)) {
    errors.push("ai.super.web_fetch 的 timeout_secs / max_mb 需为正数，max_chars 至少 500");
  }
  if (!(sup.browser.timeout_secs > 0) || !(sup.browser.max_chars >= 500)) errors.push("ai.super.browser 的 timeout_secs 需为正数，max_chars 至少 500");
  if (superEnabled(cfg) && path.resolve(resolvePath(sup.config, cfg.baseDir)) === path.resolve(resolvePath(cfg.ai.yomi.config, cfg.baseDir))) {
    errors.push("ai.super.config 不能和 ai.yomi.config 相同（super 通道必须是独立的 yomi 实例）");
  }
  if (superEnabled(cfg) && resolveSocket(sup.socket) === resolveSocket(cfg.ai.yomi.socket)) {
    errors.push("ai.super.socket 不能和 ai.yomi.socket 相同（super 通道必须是独立的 yomi daemon）");
  }
  if (!cfg.bot.command_prefixes.length) errors.push("bot.command_prefixes 不能为空");
  if (cfg.qq.adapter !== "milky") errors.push(`不支持的 qq.adapter: ${cfg.qq.adapter}`);
  if (!/^https?:\/\//.test(cfg.qq.milky.base_url)) errors.push("qq.milky.base_url 需以 http(s):// 开头");
  return errors;
}

/** super 通道是否生效：开关打开且配置了管理员 */
export function superEnabled(cfg: Pick<AppConfig, "ai" | "bot">): boolean {
  return !!cfg.ai.super?.enabled && cfg.bot.admins.some((a) => /^\d{5,12}$/.test(a));
}

/**
 * 入口分流用的严格管理员校验：QQ 平台、发件人号是纯数字、与 bot.admins 某一项完全相等（字符串全等，不做前缀/包含匹配）。
 * 发件人号来自协议端（Milky sender_id），不是消息正文，群友无法伪造。
 */
export function isAdminSender(cfg: Pick<AppConfig, "bot">, msg: { platform?: string; userId: string }): boolean {
  if (msg.platform !== undefined && msg.platform !== "qq") return false;
  const uid = String(msg.userId ?? "");
  if (!/^\d{5,12}$/.test(uid)) return false;
  return cfg.bot.admins.some((a) => a === uid);
}

export function loadConfig(file = process.env.MEOWSEV_CONFIG ?? "config.toml"): AppConfig {
  const abs = path.resolve(file);
  if (!existsSync(abs)) {
    throw new Error(`找不到配置文件 ${abs}，请先 cp config.example.toml config.toml 并填写`);
  }
  const raw = parse(readFileSync(abs, "utf8"));
  const merged = deepMerge(DEFAULT_CONFIG, raw) as AppConfig;
  merged.baseDir = path.dirname(abs);
  // 统一成字符串，避免 TOML 里写成数字
  merged.bot.admins = merged.bot.admins.map(String);
  merged.bot.allowed_groups = merged.bot.allowed_groups.map(String);
  merged.bot.blocked_users = merged.bot.blocked_users.map(String);
  merged.persona.self_qq = String(merged.persona.self_qq ?? "");
  const errors = validateConfig(merged);
  if (errors.length) throw new Error("配置错误:\n- " + errors.join("\n- "));
  return merged;
}
