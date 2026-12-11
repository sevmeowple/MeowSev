import { mkdirSync } from "node:fs";
import { loadConfig, resolvePath } from "./config";
import { createApp } from "./app";
import { startAdminServer } from "./admin/server";
import { closeBrowser } from "./features/browser";
import { logger } from "./log";

const log = logger("main");

const cfg = loadConfig();
mkdirSync(resolvePath(cfg.storage.data_dir, cfg.baseDir), { recursive: true });
const { adapter, ai, superAi, router, history } = createApp(cfg);

if (ai) {
  const ok = await ai.ping();
  log.info(ok ? "yomi daemon 连接正常" : "⚠️ yomi daemon 暂时不可用，AI 聊天会失败（命令和卡片不受影响）");
}
if (superAi) {
  const ok = await superAi.ping();
  log.info(ok ? "管理员 super yomi daemon 连接正常" : "⚠️ 管理员 super yomi daemon 暂时不可用（管理员的 AI 消息会失败，普通群友不受影响）");
}

await adapter.start((msg) => router.handle(msg).then(() => {}));

const startedAt = Date.now();
const admin = cfg.admin.enabled
  ? startAdminServer(cfg, {
      qqConnected: () => adapter.isConnected(),
      selfId: () => adapter.selfId(),
      aiOk: async () => (ai ? ai.ping() : false),
      superOk: superAi ? () => superAi.ping() : undefined,
      startedAt,
    })
  : undefined;
if (admin) log.info(`管理接口: http://${cfg.admin.host}:${cfg.admin.port}/status（仅本机）`);
log.info(`${cfg.bot.name} 启动完成，前缀：${cfg.bot.command_prefixes.join(" / ")}`);

async function shutdown(sig: string) {
  log.info(`收到 ${sig}，正在退出`);
  await adapter.stop().catch(() => {});
  admin?.stop(true);
  await closeBrowser();
  history.close();
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("unhandledRejection", (r) => log.error("未处理的 Promise 拒绝：", r));
