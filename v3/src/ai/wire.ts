import net from "node:net";

/**
 * yomi wire 协议的最小直连客户端（`yomi doc wire`）：每帧 = 4 字节大端 u32 长度 + JSON，单帧上限 8 MiB。
 * 之所以不用 `yomi rpc`：0.13.9 的 `yomi rpc` 从 stdin 读 PARAMS 时硬截断在 409,600 字节（实测），
 * 带图 base64 一超就报 "Invalid PARAMS JSON ... column 409600"；命令行参数又受 macOS ARG_MAX（~1MB）限制。
 */
export const WIRE_MAX_FRAME = 8 * 1024 * 1024;

/** 直连 socket 的路径：只支持 unix:///abs/path.sock，其它（ws://）返回 null */
export function unixSocketPath(socket: string): string | null {
  const m = /^unix:\/\/(\/.*)$/.exec(socket);
  return m ? m[1] : null;
}

export type WireCall = (method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<unknown>;

export class WireError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}

function frame(obj: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(obj), "utf8");
  if (body.length > WIRE_MAX_FRAME) throw new WireError(`wire 请求 ${body.length} 字节，超过单帧上限 ${WIRE_MAX_FRAME}`, "frame_too_large");
  const head = Buffer.alloc(4);
  head.writeUInt32BE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** 连接 → 发一个请求 → 等对应 id 的响应 → 关闭。忽略 ping / event 等推送帧 */
export function wireCall(sockPath: string, method: string, params: Record<string, unknown>, timeoutMs = 60000): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const id = 1;
    let buf = Buffer.alloc(0);
    let done = false;
    const sock = net.createConnection({ path: sockPath });
    const finish = (err: Error | null, val?: unknown) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      sock.destroy();
      err ? reject(err) : resolve(val);
    };
    const timer = setTimeout(() => finish(new WireError(`wire ${method} 超时（${timeoutMs}ms）`)), timeoutMs);
    sock.on("error", (e) => finish(new WireError(`wire 连接失败：${e.message}`)));
    sock.on("close", () => finish(new WireError(`wire ${method}：连接在响应前关闭`)));
    sock.on("connect", () => {
      try {
        sock.write(frame({ type: "request", id, method: { [method]: params } }));
      } catch (e) {
        finish(e as Error);
      }
    });
    sock.on("data", (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (n > WIRE_MAX_FRAME) return finish(new WireError(`wire 响应帧过大：${n}`));
        if (buf.length < 4 + n) return;
        const msg = JSON.parse(buf.subarray(4, 4 + n).toString("utf8"));
        buf = buf.subarray(4 + n);
        if (msg.type !== "response" || msg.id !== id) continue;
        if (msg.body?.status === "ok") return finish(null, msg.body.result);
        const er = msg.body?.error;
        return finish(new WireError(`wire ${method} 失败：${er?.code ?? "?"}: ${er?.message ?? JSON.stringify(msg.body)}`, er?.code));
      }
    });
  });
}
