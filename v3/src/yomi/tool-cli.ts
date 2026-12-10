#!/usr/bin/env bun
// yomi 自定义工具入口：yomi 每次调用会 spawn `run`，run 再 exec 本脚本。
// stdin：{"v":1,"event":"tool","session_id":…,"tool_name":…,"args":{…}}
// 退出码 0 → stdout 是工具结果；非 0 → stderr 作为错误反馈给模型。
import { loadConfig } from "../config";
import { findTool } from "./tools";

const name = process.argv[2] ?? "";
const tool = findTool(name);
if (!tool) {
  console.error(`未知工具: ${name}`);
  process.exit(2);
}
try {
  const raw = (await Bun.stdin.text()).trim();
  const payload = raw ? JSON.parse(raw) : {};
  const cfg = loadConfig(process.env.MEOWSEV_CONFIG);
  const out = await tool.run(payload.args ?? {}, cfg, { sessionId: String(payload.session_id ?? process.env.YOMI_SESSION_ID ?? "") });
  process.stdout.write(out + "\n");
  process.exit(0);
} catch (e) {
  console.error((e as Error).message ?? String(e));
  process.exit(1);
}
