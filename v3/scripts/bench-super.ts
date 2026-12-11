#!/usr/bin/env bun
// 管理员 super 通道端到端 bench：走真实 Router（入口分流）→ 真实 meowsev-yomi-super daemon → 真实工具。
// 用临时群号的一次性会话，不往任何 QQ 群发消息（adapter 是假的，只打印回复），跑完删除会话、图片编号和临时图片。
// 用法：bun run scripts/bench-super.ts <图片路径> [提示词] [临时群号]
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadConfig, resolvePath } from "../src/config";
import { createCommands, createSuperAi } from "../src/app";
import { Router } from "../src/router/router";
import { MemeStore } from "../src/features/meme";
import { IMAGE_REFS_FILE, ImageRefStore, readRefs } from "../src/ai/imagerefs";
import { sniffImage } from "../src/ai/images";
import type { AiBackend } from "../src/ai/types";
import type { YomiBackend } from "../src/ai/yomi";

const [imgArg, promptArg, chatArg] = process.argv.slice(2);
if (!imgArg || !existsSync(imgArg)) throw new Error("用法：bun run scripts/bench-super.ts <图片路径> [提示词] [临时群号]");
const cfg = loadConfig(process.env.MEOWSEV_CONFIG ?? path.join(import.meta.dir, "..", "config.toml"));
const admin = cfg.bot.admins[0];
if (!admin) throw new Error("bot.admins 为空，super 通道未开启");
const prompt = promptArg ?? "帮我找到这个片";
const chatId = chatArg ?? `9${Date.now() % 100000000}`;
const key = `qq:group:${chatId}`;
const dataDir = resolvePath(cfg.storage.data_dir, cfg.baseDir);
const imageDir = path.join(dataDir, "images");
const data = readFileSync(imgArg);
const kind = sniffImage(new Uint8Array(data));
if (!kind) throw new Error("不是图片");
const copy = path.join(imageDir, `${Date.now()}-bench${Math.random().toString(16).slice(2, 8)}.${kind.ext}`);
copyFileSync(imgArg, copy);

const superAi = createSuperAi(cfg) as YomiBackend | undefined;
if (!superAi) throw new Error("super 通道未开启");
const normalCalls: string[] = [];
const normalAi: AiBackend = { name: "normal-guard", ping: async () => true, reset: async () => true, chat: async () => (normalCalls.push("chat"), "（普通通道被调用了！）") };
const refs = new ImageRefStore({ file: path.join(dataDir, IMAGE_REFS_FILE), imageDir, keepMs: cfg.ai.images.keep_hours * 3600 * 1000 });
const sent: string[] = [];
const router = new Router({
  config: { ...cfg, ai: { ...cfg.ai, user_cooldown_secs: 0 } },
  adapter: { send: async (_t, segs) => void sent.push(segs.map((s: any) => (s.type === "text" ? s.text : `[${s.type}]`)).join("")), selfId: () => cfg.persona.self_qq || "2314554773" },
  commands: createCommands(() => new MemeStore("/nonexistent", "/nonexistent")),
  ai: normalAi,
  superAi,
  fetchImages: async () => ({ own: [{ path: copy, mime: kind.mime, bytes: data.length }], quoted: [], skipped: 0 }),
  imageRefs: refs,
});

const t0 = Date.now();
let sid: string | undefined;
try {
  console.log(`bench: key=${key} admin=${admin} prompt=${prompt}`);
  await router.handle({
    platform: "qq", scene: "group", chatId, messageId: "1", userId: admin, userName: "bench-admin",
    text: prompt, mentionsSelf: true, cardPayloads: [], imageUrls: ["bench://image"], time: Math.floor(Date.now() / 1000),
  });
  const mapFile = path.join(dataDir, "yomi-sessions-super.json");
  sid = JSON.parse(readFileSync(mapFile, "utf8"))[key];
  console.log(`\n耗时 ${Math.round((Date.now() - t0) / 1000)}s，普通通道调用次数=${normalCalls.length}，super 会话=${sid}`);
  if (sid) {
    const msgs = await superAi.rpc<any[]>("list_messages", { session_id: sid });
    for (const m of msgs) {
      if (m.kind !== "tool") continue;
      const res = Array.isArray(m.result) ? m.result.map((r: any) => r.text ?? "").join("") : String(m.result ?? "");
      console.log(`→ 工具 ${m.name} ${String(m.args ?? "").slice(0, 160)}`);
      console.log(`  ← ${res.replace(/\s+/g, " ").slice(0, 260)}`);
    }
    if (process.env.BENCH_DUMP) writeFileSync(process.env.BENCH_DUMP, JSON.stringify(msgs, null, 1));
  }
  console.log("\n最终回复：\n" + sent.join("\n---\n"));
} finally {
  if (sid) await superAi.rpc("delete_session", { session_id: sid }).catch((e) => console.warn("delete_session 失败", e.message));
  const mapFile = path.join(dataDir, "yomi-sessions-super.json");
  if (existsSync(mapFile)) {
    const m = JSON.parse(readFileSync(mapFile, "utf8"));
    delete m[key];
    writeFileSync(mapFile, JSON.stringify(m, null, 2));
  }
  const all = readRefs(path.join(dataDir, IMAGE_REFS_FILE));
  delete all[key];
  writeFileSync(path.join(dataDir, IMAGE_REFS_FILE), JSON.stringify(all));
  rmSync(copy, { force: true });
  router.history.close?.();
}
