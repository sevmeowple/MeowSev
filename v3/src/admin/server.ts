import type { AppConfig } from "../config";

export interface AdminStatus {
  qqConnected: () => boolean;
  selfId: () => string | undefined;
  aiOk: () => Promise<boolean>;
  /** 管理员 super 通道的健康检查；未开启时不传 */
  superOk?: () => Promise<boolean>;
  startedAt: number;
}

/** 本机管理接口：只绑定 127.0.0.1/::1，只读，没有写操作 */
export function startAdminServer(cfg: AppConfig, status: AdminStatus) {
  if (!["127.0.0.1", "::1", "localhost"].includes(cfg.admin.host)) {
    throw new Error("admin.host 必须是本机回环地址");
  }
  return Bun.serve({
    hostname: cfg.admin.host,
    port: cfg.admin.port,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/healthz") return new Response("ok");
      if (url.pathname === "/status") {
        const [aiOk, superOk] = await Promise.all([status.aiOk(), status.superOk ? status.superOk() : Promise.resolve(null)]);
        return Response.json({
          qq: { connected: status.qqConnected(), selfId: status.selfId() ?? null },
          ai: { backend: cfg.ai.backend, ok: aiOk, super: status.superOk ? { enabled: true, ok: superOk } : { enabled: false } },
          uptimeSecs: Math.round((Date.now() - status.startedAt) / 1000),
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
}
