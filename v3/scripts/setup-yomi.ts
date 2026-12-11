#!/usr/bin/env bun
// 根据 v3/config.toml 生成 yomi 的配置、自定义工具和工具白名单 hook。
// 普通通道 → ai.yomi（~/.yomi-meowsev）；管理员 super 通道（ai.super 开启且 bot.admins 非空）→ ai.super（~/.yomi-meowsev-super），
// 两套完全独立：各自的 config.toml / tools/ / hooks/ / daemon.sock。super 只是多几个 meow_* 工具，内置工具同样全部屏蔽。
// 用法：bun run setup:yomi    （改了 config.toml 里的 [ai.model]/[persona] 后重新运行，再重启 yomi daemon）
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, superEnabled } from "../src/config";
import { enabledTools, TOOL_SPECS, type ToolTier } from "../src/yomi/tools";
import {
  builtinWebSearchAllowed,
  buildSystemPrompt,
  renderGuardHook,
  renderToolManifest,
  renderToolRun,
  renderYomiConfig,
  yomiInstance,
} from "../src/yomi/generate";

const cfg = loadConfig(process.env.MEOWSEV_CONFIG ?? path.join(import.meta.dir, "..", "config.toml"));
const root = path.resolve(import.meta.dir, "..");

if (!cfg.ai.model.api_key || cfg.ai.model.api_key.includes("REPLACE_ME")) {
  console.warn("⚠️  [ai.model].api_key 还没填，生成的 yomi 配置无法调用模型");
}

const persona = readFileSync(path.join(root, "yomi", "persona.md"), "utf8");
const outputRules = readFileSync(path.join(root, "yomi", "output-rules.md"), "utf8");
const bunPath = Bun.which("bun") ?? process.execPath; // 优先用 PATH 里稳定的路径（如 /opt/homebrew/bin/bun）
const cliPath = path.join(root, "src", "yomi", "tool-cli.ts");
const configPath = path.join(cfg.baseDir, "config.toml");

function setup(tier: ToolTier) {
  const inst = yomiInstance(cfg, tier);
  const { configPath: yomiConfigPath, dataDir, workDir } = inst;
  console.log(`\n── ${tier === "super" ? "管理员 super 通道" : "普通通道"}：${dataDir}`);
  const systemPrompt = buildSystemPrompt(cfg, persona, outputRules, tier);
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(workDir, { recursive: true });
  if (existsSync(yomiConfigPath)) writeFileSync(yomiConfigPath + ".bak", readFileSync(yomiConfigPath), { mode: 0o600 });
  writeFileSync(yomiConfigPath, renderYomiConfig(cfg, { dataDir, workDir }, systemPrompt, tier), { mode: 0o600 });
  chmodSync(yomiConfigPath, 0o600);
  console.log("✔ yomi 配置:", yomiConfigPath);

  const enabled = enabledTools(cfg, tier).map((t) => t.name);
  const enabledSet = new Set(enabled);
  for (const t of TOOL_SPECS) {
    const dir = path.join(dataDir, "tools", t.name);
    if (!enabledSet.has(t.name)) {
      // 本通道不该有的工具（配置关掉的 / 普通通道里的 super 工具）：删掉之前生成的目录，yomi 就不会再加载它
      if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
      console.log("✘ 工具（本通道不启用）:", t.name);
      continue;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "tool.json"), renderToolManifest(t.name));
    writeFileSync(path.join(dir, "run"), renderToolRun({ bunPath, cliPath, configPath, tool: t.name, tier }));
    chmodSync(path.join(dir, "run"), 0o755);
    console.log(`✔ 工具${t.tier === "super" ? "（super）" : ""}:`, t.name);
  }

  const hookDir = path.join(dataDir, "hooks", "pre_tool_use");
  mkdirSync(hookDir, { recursive: true });
  const hook = path.join(hookDir, "10-meowsev-allowlist");
  writeFileSync(hook, renderGuardHook(builtinWebSearchAllowed(cfg), enabled));
  chmodSync(hook, 0o755);
  console.log("✔ 工具白名单 hook:", hook, builtinWebSearchAllowed(cfg) ? "（放行内置 web_search）" : "（屏蔽内置 web_search）");
  console.log(`  YOMI_CONFIG=${yomiConfigPath} YOMI_SOCKET=unix://${path.join(dataDir, "daemon.sock")}`);
}

setup("normal");
if (superEnabled(cfg)) setup("super");
else console.log("\n（ai.super 未开启或 bot.admins 为空：不生成管理员 super 通道）");

console.log(`
下一步：重启 yomi daemon（PM2：pm2 startOrReload deploy/ecosystem.config.cjs），见 README`);
