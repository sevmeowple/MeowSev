import { describe, expect, test } from "bun:test";
import { parse } from "smol-toml";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { buildSystemPrompt, renderGuardHook, renderYomiConfig, toolBlocklist, YOMI_BUILTIN_TOOLS } from "../src/yomi/generate";
import { TOOL_SPECS } from "../src/yomi/tools";
import { testConfig } from "./helpers";

const persona = await Bun.file(path.join(import.meta.dir, "../yomi/persona.md")).text();
const rules = await Bun.file(path.join(import.meta.dir, "../yomi/output-rules.md")).text();

describe("yomi 配置生成", () => {
  const cfg = testConfig({ persona: { master: "七庙庙", self_qq: "2314554773" }, ai: { model: { api_key: "sk-test", model_id: "m", endpoint: "http://e" } } });

  test("人设包含完整的喵喵交互协议和记忆段", () => {
    const sp = buildSystemPrompt(cfg, persona, rules);
    for (const s of ["# 喵喵交互协议", "## 基本特点", "回复控制：简单问候只用简短回应（如\"晚上好\"→\"晚上好啊\"）", "适度使用简单表情如(･_･)或(>ω<)", "不过度使用表情或特殊语气"]) {
      expect(sp).toContain(s);
    }
    expect(sp).toContain("七庙庙是主人");
    expect(sp).toContain("2314554773");
    expect(sp).not.toContain("{{web_search_hint}}");
  });

  test("生成的 TOML 可解析，禁用 shell/文件工具", () => {
    const toml = renderYomiConfig(cfg, { dataDir: "/d", workDir: "/w" }, "SP");
    const doc = parse(toml) as any;
    expect(doc.models[0]).toMatchObject({ name: "default", api_key: "sk-test", model_id: "m" });
    expect(doc.agent.enable_subagent).toBe(false);
    expect(doc.skill_folders).toEqual(["/d/skills"]);
    expect(doc.features.attachments).toBe(false);
    const re = new RegExp(doc.agent.tool_blocklist[0], "i");
    for (const t of ["shell", "read", "write", "edit", "glob", "grep", "agent", "cron", "skill", "post_message"]) expect(re.test(t)).toBe(true);
    for (const t of TOOL_SPECS) expect(re.test(t.name)).toBe(false);
    // 默认开着 meow_web_search（本机 SearXNG），内置 web_search 被屏蔽
    expect(re.test("web_search")).toBe(true);
    // 关掉 [search] 后按 allow_web_search 放行内置 web_search
    const off = parse(renderYomiConfig(testConfig({ search: { enabled: false } }), { dataDir: "/d", workDir: "/w" }, "SP")) as any;
    expect(new RegExp(off.agent.tool_blocklist[0], "i").test("web_search")).toBe(false);
  });

  test("关闭 web_search 时也屏蔽它", () => {
    const re = new RegExp(toolBlocklist(false)[0], "i");
    expect(re.test("web_search")).toBe(true);
    expect(YOMI_BUILTIN_TOOLS.every((t) => re.test(t))).toBe(true);
  });

  test("工具名符合 yomi 命名约束", () => {
    for (const t of TOOL_SPECS) expect(t.name).toMatch(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
  });
});

describe("pre_tool_use 白名单 hook", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "meow-hook-"));
  const hook = path.join(dir, "guard");
  writeFileSync(hook, renderGuardHook(true, TOOL_SPECS.map((t) => t.name)));
  chmodSync(hook, 0o755);
  const run = (payload: object) => {
    const p = Bun.spawnSync([hook], { stdin: new Blob([JSON.stringify(payload)]) });
    return { code: p.exitCode, err: p.stderr.toString() };
  };
  test("放行 meow_* 与 web_search", () => {
    expect(run({ hook_event_name: "pre_tool_use", tool_name: "meow_weather", tool_input: { city: "合肥" } }).code).toBe(0);
    expect(run({ tool_name: "web_search", tool_input: {} }).code).toBe(0);
  });
  test("放行全部已注册的 meow_* 工具（含搜图/发图）", () => {
    for (const t of TOOL_SPECS) expect(run({ hook_event_name: "pre_tool_use", tool_name: t.name, tool_input: {} }).code).toBe(0);
    expect(TOOL_SPECS.map((t) => t.name)).toEqual(expect.arrayContaining(["meow_image_search", "meow_image_send"]));
    expect(run({ tool_name: "meow_image_send", tool_input: { url: "https://example.com/a.png" } }).code).toBe(0);
  });
  test("否决 shell 等其他工具", () => {
    const r = run({ tool_name: "shell", tool_input: { command: "rm -rf /" } });
    expect(r.code).toBe(2);
    expect(r.err).toContain("禁用");
  });
  test("无法通过参数里伪造 tool_name 绕过", () => {
    expect(run({ tool_name: "shell", tool_input: { command: 'echo "tool_name":"meow_x"' } }).code).toBe(2);
  });
});
