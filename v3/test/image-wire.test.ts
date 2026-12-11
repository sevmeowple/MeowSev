import { describe, expect, test, afterAll } from "bun:test";
import net from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { YomiBackend, IMAGE_BASE64_BUDGET, YOMI_RPC_STDIN_CAP, type Exec } from "../src/ai/yomi";
import { AiNoReplyError, AiTimeoutError, shouldRetryWithoutImages } from "../src/ai/errors";
import { wireCall, unixSocketPath, WIRE_MAX_FRAME } from "../src/ai/wire";
import { Router } from "../src/router/router";
import { createCommands } from "../src/app";
import { MemeStore } from "../src/features/meme";
import type { AiBackend, AiTurn } from "../src/ai/types";
import type { OutSegment } from "../src/adapter/types";
import { msg, testConfig } from "./helpers";

const tmp = mkdtempSync(path.join(tmpdir(), "meow-wire-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

/** 一个只回 ok 的假 yomi daemon：按 wire 帧格式收请求，记录完整请求体 */
function fakeDaemon(name: string) {
  const sockPath = path.join(tmp, name);
  const requests: any[] = [];
  const server = net.createServer((c) => {
    let buf = Buffer.alloc(0);
    c.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (buf.length < 4 + n) return;
        const req = JSON.parse(buf.subarray(4, 4 + n).toString("utf8"));
        buf = buf.subarray(4 + n);
        requests.push(req);
        c.write(frameOf({ type: "ping" }));
        c.write(frameOf({ type: "response", id: req.id, body: { status: "ok", result: null } }));
      }
    });
  });
  server.listen(sockPath);
  return { sockPath, requests, close: () => server.close() };
}
function frameOf(o: unknown) {
  const b = Buffer.from(JSON.stringify(o));
  const h = Buffer.alloc(4);
  h.writeUInt32BE(b.length, 0);
  return Buffer.concat([h, b]);
}

function randomFile(name: string, bytes: number) {
  const f = path.join(tmp, name);
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i++) buf[i] = (i * 2654435761) >>> 24; // 不可压缩的伪随机内容
  writeFileSync(f, buf);
  return f;
}

describe("wire 直连", () => {
  test("unixSocketPath", () => {
    expect(unixSocketPath("unix:///a/b.sock")).toBe("/a/b.sock");
    expect(unixSocketPath("ws://x:1")).toBeNull();
  });
  test("超过 409,600 字节的载荷完整送达（不再在 yomi rpc 的 400KiB 处截断）", async () => {
    const d = fakeDaemon("big.sock");
    const big = "x".repeat(3 * 1024 * 1024);
    await wireCall(d.sockPath, "send_message", { session_id: "s", blocks: [{ type: "text", text: big }] }, 5000);
    expect(d.requests).toHaveLength(1);
    expect(d.requests[0].method.send_message.blocks[0].text.length).toBe(big.length);
    d.close();
  });
  test("请求帧超过 8MiB 直接报错，不发送", async () => {
    await expect(wireCall("/nonexistent.sock", "send_message", { x: "y".repeat(WIRE_MAX_FRAME) }, 1000)).rejects.toThrow();
  });
  test("daemon 返回 err 时抛 WireError", async () => {
    const sockPath = path.join(tmp, "err.sock");
    const srv = net.createServer((c) => c.on("data", (d: Buffer) => {
      const req = JSON.parse(d.subarray(4).toString());
      c.write(frameOf({ type: "response", id: req.id, body: { status: "err", error: { code: "session_error", message: "nope" } } }));
    }));
    srv.listen(sockPath);
    await expect(wireCall(sockPath, "send_message", {}, 2000)).rejects.toThrow("session_error: nope");
    srv.close();
  });
});

describe("YomiBackend 大图载荷", () => {
  function backendWith(socket: string, exec: Exec) {
    const dir = mkdtempSync(path.join(tmp, "b-"));
    return new YomiBackend({ bin: "yomi", config: "/c", socket, dataDir: path.join(dir, "y"), workDir: path.join(dir, "w"), mapFile: path.join(dir, "m.json"), pollIntervalMs: 1, exec });
  }
  function execWithReply(sent: { v: boolean }, calls: string[][]): Exec {
    const ok = (x: unknown) => ({ code: 0, stdout: JSON.stringify(x), stderr: "" });
    return async (args) => {
      calls.push(args);
      if (args[2] === "create_session") return ok({ session_id: "s1" });
      if (args[2] === "list_messages") return ok(sent.v ? [{ kind: "user" }, { kind: "assistant", content: [{ type: "text", text: "看到了" }] }] : []);
      if (args[2] === "get_session") return ok({ phase: "idle" });
      return ok(null);
    };
  }
  test("3 张共 >600KB（base64 后 >800KB）的图通过 socket 完整送达，不走 yomi rpc 命令", async () => {
    const d = fakeDaemon("imgs.sock");
    const files = [0, 1, 2].map((i) => randomFile(`p${i}.jpg`, 300 * 1024));
    const sent = { v: false };
    const calls: string[][] = [];
    const b = backendWith(`unix://${d.sockPath}`, execWithReply(sent, calls));
    // 触发 send 后才有回复：监听 daemon 收到请求
    const poll = setInterval(() => { if (d.requests.length) sent.v = true; }, 1);
    const reply = await b.chat({ key: "g", text: "看图", images: files.map((path) => ({ path, mime: "image/jpeg" })) }, 5000);
    clearInterval(poll);
    expect(reply).toBe("看到了");
    expect(calls.some((a) => a[0] === "rpc" && a[2] === "send_message")).toBe(false);
    const params = d.requests[0].method.send_message;
    expect(params.session_id).toBe("s1");
    expect(params.blocks).toHaveLength(4);
    expect(JSON.stringify(params).length).toBeGreaterThan(YOMI_RPC_STDIN_CAP * 2);
    for (let i = 0; i < 3; i++) {
      const url: string = params.blocks[i + 1].image_url.url;
      expect(url.startsWith("data:image/jpeg;base64,")).toBe(true);
      expect(Buffer.from(url.split(",")[1], "base64").length).toBe(300 * 1024); // 完整，未截断
    }
    d.close();
  });
  test("图片总量超过帧预算：丢弃靠后的图并在文本注明，而不是整轮失败", async () => {
    const d = fakeDaemon("budget.sock");
    const files = [0, 1, 2].map((i) => randomFile(`h${i}.jpg`, 3 * 1024 * 1024)); // 3×4MB base64 > 帧预算
    const sent = { v: false };
    const b = backendWith(`unix://${d.sockPath}`, execWithReply(sent, []));
    const poll = setInterval(() => { if (d.requests.length) sent.v = true; }, 1);
    await b.chat({ key: "g", text: "看图", images: files.map((path) => ({ path, mime: "image/jpeg" })) }, 8000);
    clearInterval(poll);
    const params = d.requests[0].method.send_message;
    const images = params.blocks.filter((x: any) => x.type === "image_url");
    expect(images.length).toBe(1);
    expect(params.blocks[0].text).toContain("另有 2 张图片因体积过大没能附带");
    expect(JSON.stringify(params).length).toBeLessThan(IMAGE_BASE64_BUDGET + 256 * 1024);
    d.close();
  });
  test("没法直连（非 unix://）且超过 yomi rpc stdin 上限时明确报错，而不是发出被截断的 JSON", async () => {
    const file = randomFile("cap.jpg", 400 * 1024);
    const b = backendWith("ws://127.0.0.1:1", execWithReply({ v: false }, []));
    await expect(b.chat({ key: "g", text: "x", images: [{ path: file, mime: "image/jpeg" }] }, 1000)).rejects.toThrow("stdin 上限");
  });
});

describe("shouldRetryWithoutImages", () => {
  test("超时与瞬时错误不重试", () => {
    expect(shouldRetryWithoutImages(new AiTimeoutError("yomi 回复超时（120s）"))).toBe(false);
    expect(shouldRetryWithoutImages(new Error("yomi 回复超时（120s）"))).toBe(false);
    expect(shouldRetryWithoutImages(new Error("503 Service Unavailable"))).toBe(false);
    expect(shouldRetryWithoutImages(new Error("429 rate limit"))).toBe(false);
    expect(shouldRetryWithoutImages(new Error("wire 连接失败：ECONNREFUSED"))).toBe(false);
  });
  test("图片/载荷被拒、无回复才重试", () => {
    expect(shouldRetryWithoutImages(new Error("model rejected image"))).toBe(true);
    expect(shouldRetryWithoutImages(new Error("wire send_message 失败：invalid_params: bad base64"))).toBe(true);
    expect(shouldRetryWithoutImages(new AiNoReplyError("yomi 本轮结束但没有文字回复"))).toBe(true);
    expect(shouldRetryWithoutImages(new Error("something else"))).toBe(false);
  });
});

describe("Router：超时不剥图重试", () => {
  const memes = () => new MemeStore("/nonexistent/memes.toml", "/nonexistent");
  function setup(err: Error) {
    const turns: AiTurn[] = [];
    const sent: OutSegment[][] = [];
    const ai: AiBackend = { name: "f", ping: async () => true, reset: async () => true, chat: async (t) => { turns.push(t); throw err; } };
    const router = new Router({
      config: testConfig({ ai: { user_cooldown_secs: 0 } }),
      adapter: { send: async (_t, segs) => void sent.push(segs), selfId: () => "1" },
      commands: createCommands(memes), ai, memes,
      fetchImages: async (own) => ({ own: own.map((u) => ({ path: `/tmp/${u.split("/").pop()}.png`, mime: "image/png", bytes: 1 })), quoted: [], skipped: 0 }),
    });
    return { router, turns, sent };
  }
  test("AiTimeoutError：只调一次（带图），回普通出错提示，不会发第二轮无图请求", async () => {
    const { router, turns, sent } = setup(new AiTimeoutError("yomi 回复超时（120s）"));
    await router.handle(msg({ text: "喵喵 帮我找到这个片", imageUrls: ["https://x/a"] }));
    expect(turns).toHaveLength(1);
    expect(turns[0].images).toHaveLength(1);
    expect(sent).toHaveLength(1);
    expect((sent[0].find((s) => s.type === "text") as any).text).toContain("脑子卡住了");
  });
  test("图片被拒仍然退回纯文字重试", async () => {
    const { router, turns } = setup(new Error("model rejected image"));
    await router.handle(msg({ text: "喵喵 看", imageUrls: ["https://x/a"] }));
    expect(turns).toHaveLength(2);
    expect(turns[1].images).toBeUndefined();
  });
});
