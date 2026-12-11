import path from "node:path";
import { stringify } from "smol-toml";
import type { AppConfig } from "../config";
import { resolvePath } from "../config";
import { enabledTools, TOOL_SPECS, type ToolTier } from "./tools";

/** yomi 内置工具（v0.13.9）。除 web_search 外全部禁用：群友不能让 AI 跑命令、读写文件、开子 agent */
export const YOMI_BUILTIN_TOOLS = [
  "shell", "read", "write", "edit", "glob", "grep", "agent", "cron", "skill",
  "post_message", "sleep", "todo", "reminder", "ask_user", "web_search",
] as const;

export function blockedBuiltins(allowWebSearch: boolean): string[] {
  return YOMI_BUILTIN_TOOLS.filter((t) => !(allowWebSearch && t === "web_search"));
}

/**
 * 是否放行 yomi 内置 web_search：开了 meow_web_search（本机 SearXNG）就一律屏蔽内置的，
 * 免得模型在两个搜索工具之间摇摆、又撞上内置那个经常空返回的抓取。
 */
export function builtinWebSearchAllowed(cfg: AppConfig): boolean {
  return cfg.ai.model.allow_web_search && !cfg.search.enabled;
}

/** tool_blocklist 是「不锚定、忽略大小写」的正则，这里写成完整匹配 */
export function toolBlocklist(allowWebSearch: boolean): string[] {
  return [`^(${blockedBuiltins(allowWebSearch).join("|")})$`];
}

export function memorySection(cfg: AppConfig): string {
  const lines: string[] = [];
  if (cfg.persona.master) lines.push(`- ${cfg.persona.master}是主人（注意不要刻意在对话中提及,不要刻意在对话中提及）`);
  if (cfg.persona.self_qq) lines.push(`- 你的QQ号是${cfg.persona.self_qq}，聊天记录里出现这个号说明有人在提你`);
  return lines.length ? `## 记忆\n${lines.join("\n")}` : "";
}

/**
 * 输出规则里的条件段：{{#meow_xxx}}…{{/meow_xxx}} 只在该工具启用时保留（标记本身去掉）。
 */
export function applyToolBlocks(rules: string, enabled: Set<string>): string {
  return rules.replace(/\{\{#([a-z0-9_]+)\}\}\n?([\s\S]*?)\{\{\/\1\}\}\n?/g, (_, name: string, body: string) => (enabled.has(name) ? body : ""));
}

export function buildSystemPrompt(cfg: AppConfig, persona: string, outputRules: string, tier: ToolTier = "normal"): string {
  const allowWs = builtinWebSearchAllowed(cfg);
  const enabled = new Set(enabledTools(cfg, tier).map((t) => t.name));
  const rules = applyToolBlocks(outputRules, enabled).replace("{{web_search_hint}}", allowWs ? "和 web_search（联网搜索）" : "");
  return [persona.trim(), memorySection(cfg), cfg.persona.extra?.trim(), rules.trim()].filter(Boolean).join("\n\n") + "\n";
}

export interface YomiPaths {
  dataDir: string;
  workDir: string;
}

/** 某个通道的 yomi 实例位置：normal = ai.yomi，super = ai.super（独立 data_dir / socket / config） */
export function yomiInstance(cfg: AppConfig, tier: ToolTier): { configPath: string; dataDir: string; workDir: string; socket: string } {
  const configPath = resolvePath(tier === "super" ? cfg.ai.super.config : cfg.ai.yomi.config, cfg.baseDir);
  const dataDir = path.dirname(configPath);
  return { configPath, dataDir, workDir: path.join(dataDir, "workspace-meowsev"), socket: tier === "super" ? cfg.ai.super.socket : cfg.ai.yomi.socket };
}

/** 生成 yomi 的 config.toml 内容（含 API key，只写到本机 ~/.yomi-meowsev/，不进 git） */
export function renderYomiConfig(cfg: AppConfig, paths: YomiPaths, systemPrompt: string, tier: ToolTier = "normal"): string {
  const m = cfg.ai.model;
  const model: Record<string, unknown> = {
    name: "default",
    provider: m.provider,
    model_id: m.model_id,
    endpoint: m.endpoint,
    api_key: m.api_key,
    context_window: m.context_window,
  };
  if (typeof m.temperature === "number") model.temperature = m.temperature;
  const doc = {
    auto_approve: "safe",
    data_dir: paths.dataDir,
    // 只从 <data_dir>/skills 加载 skill，不读用户全局的 ~/.agents/skills（机器人不该带上用户自己的 agent skills）
    skill_folders: [path.join(paths.dataDir, "skills")],
    models: [model],
    agent: {
      name: cfg.bot.name,
      default_model: "default",
      // super 通道要开浏览器、多轮搜索核实，给更多迭代次数；工具权限不变
      max_iterations: tier === "super" ? cfg.ai.super.max_iterations : 8,
      enable_subagent: false,
      system_prompt: systemPrompt,
      tool_blocklist: toolBlocklist(builtinWebSearchAllowed(cfg)),
    },
    features: {
      all: false,
      update_session_title: false,
      cron_tool: false,
      todo_tool: false,
      // 这个开关只管「教 agent 在回复里用 <yomi_attachments> 发文件」，与「用户发来的图片」无关：
      // 看图走 send_message 的 image_url 内容块，不需要它；保持关闭，避免模型往回复里塞附件标记。
      attachments: false,
    },
    gc: { retention_days: 365, keep_pinned: true, auto: false },
  };
  return (
    "#:schema https://raw.githubusercontent.com/Crescent617/yomi/v0.13.9/docs/config-schema.json\n" +
    "# 由 MeowSev v3 `bun run setup:yomi` 生成，请改 v3/config.toml 后重新生成，不要手改。\n" +
    stringify(doc) +
    "\n"
  );
}

export function renderToolManifest(name: string) {
  const t = TOOL_SPECS.find((x) => x.name === name)!; // 未启用的工具 setup 不会调用到这里
  return JSON.stringify({ desc: t.desc, schema: t.schema, level: "safe", timeout_secs: t.timeout_secs ?? 30 }, null, 2) + "\n";
}

function shQuote(s: string) {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export function renderToolRun(opts: { bunPath: string; cliPath: string; configPath: string; tool: string; tier?: ToolTier }): string {
  return [
    "#!/bin/sh",
    "# 由 MeowSev v3 setup-yomi 生成",
    `MEOWSEV_CONFIG=${shQuote(opts.configPath)} MEOWSEV_TOOL_TIER=${opts.tier === "super" ? "super" : "normal"} exec ${shQuote(opts.bunPath)} ${shQuote(opts.cliPath)} ${shQuote(opts.tool)}`,
    "",
  ].join("\n");
}

/**
 * pre_tool_use 闸门：只放行本通道启用的工具名（精确列表，不再用 meow_* 通配——普通通道的 hook 里不会出现
 * super 工具名）和（可选）web_search，其余一律否决（exit 2）。
 */
export function renderGuardHook(allowWebSearch: boolean, tools: string[]): string {
  const names = tools.filter((t) => /^meow_[a-z0-9_]+$/.test(t));
  if (allowWebSearch) names.push("web_search");
  const cases = names.length ? `  ${names.join("|")}) exit 0 ;;\n` : "";
  return `#!/bin/sh
# MeowSev v3 工具白名单（由 setup-yomi 生成）。tool_blocklist 之外的第二道防线：
# 以后 yomi 新增内置工具，也会被这里拦下。
input=$(cat)
name=$(printf '%s' "$input" | sed -n 's/.*"tool_name":"\\([A-Za-z0-9_-]*\\)".*/\\1/p' | head -n 1)
case "$name" in
${cases}esac
echo "工具 '$name' 在 QQ 机器人里被禁用" >&2
exit 2
`;
}
