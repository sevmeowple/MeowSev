#!/usr/bin/env bun
// 根据 v3/config.toml 生成 yomi 的配置、自定义工具和工具白名单 hook。
// 用法：bun run setup:yomi    （改了 config.toml 里的 [ai.model]/[persona] 后重新运行，再 yomi daemon restart）
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, resolvePath } from "../src/config";
import { enabledTools, TOOL_SPECS } from "../src/yomi/tools";
import {
  builtinWebSearchAllowed,
  buildSystemPrompt,
  renderGuardHook,
  renderToolManifest,
  renderToolRun,
  renderYomiConfig,
} from "../src/yomi/generate";

const cfg = loadConfig(process.env.MEOWSEV_CONFIG ?? path.join(import.meta.dir, "..", "config.toml"));
const root = path.resolve(import.meta.dir, "..");
const yomiConfigPath = resolvePath(cfg.ai.yomi.config, cfg.baseDir);
const dataDir = path.dirname(yomiConfigPath);
const workDir = path.join(dataDir, "workspace-meowsev");

if (!cfg.ai.model.api_key || cfg.ai.model.api_key.includes("REPLACE_ME")) {
  console.warn("⚠️  [ai.model].api_key 还没填，生成的 yomi 配置无法调用模型");
}

const persona = readFileSync(path.join(root, "yomi", "persona.md"), "utf8");
const outputRules = readFileSync(path.join(root, "yomi", "output-rules.md"), "utf8");
const systemPrompt = buildSystemPrompt(cfg, persona, outputRules);

mkdirSync(dataDir, { recursive: true, mode: 0o700 });
mkdirSync(workDir, { recursive: true });
if (existsSync(yomiConfigPath)) writeFileSync(yomiConfigPath + ".bak", readFileSync(yomiConfigPath), { mode: 0o600 });
writeFileSync(yomiConfigPath, renderYomiConfig(cfg, { dataDir, workDir }, systemPrompt), { mode: 0o600 });
chmodSync(yomiConfigPath, 0o600);
console.log("✔ yomi 配置:", yomiConfigPath);

const bunPath = Bun.which("bun") ?? process.execPath; // 优先用 PATH 里稳定的路径（如 /opt/homebrew/bin/bun）
const cliPath = path.join(root, "src", "yomi", "tool-cli.ts");
const configPath = path.join(cfg.baseDir, "config.toml");
const enabled = new Set(enabledTools(cfg).map((t) => t.name));
for (const t of TOOL_SPECS) {
  const dir = path.join(dataDir, "tools", t.name);
  if (!enabled.has(t.name)) {
    // 配置里关掉的工具：删掉之前生成的目录，yomi 就不会再加载它
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    console.log("✘ 工具（已禁用）:", t.name);
    continue;
  }
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "tool.json"), renderToolManifest(t.name));
  writeFileSync(path.join(dir, "run"), renderToolRun({ bunPath, cliPath, configPath, tool: t.name }));
  chmodSync(path.join(dir, "run"), 0o755);
  console.log("✔ 工具:", t.name);
}

const hookDir = path.join(dataDir, "hooks", "pre_tool_use");
mkdirSync(hookDir, { recursive: true });
const hook = path.join(hookDir, "10-meowsev-allowlist");
writeFileSync(hook, renderGuardHook(builtinWebSearchAllowed(cfg)));
chmodSync(hook, 0o755);
console.log("✔ 工具白名单 hook:", hook, builtinWebSearchAllowed(cfg) ? "（放行内置 web_search）" : "（屏蔽内置 web_search）");

console.log(`
下一步：
  export YOMI_CONFIG=${yomiConfigPath}
  export YOMI_SOCKET=unix://${path.join(dataDir, "daemon.sock")}
  yomi daemon restart   # 或用 PM2 / launchd 启动，见 README
`);
