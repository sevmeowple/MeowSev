import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { YomiBackend, pickReply, type Exec, RULES_MAX_BYTES } from "../src/ai/yomi";

describe("pickReply", () => {
  test("取新消息里最后一条有文字的 assistant", () => {
    const msgs = [
      { id: "1", kind: "user", content: [{ type: "text", text: "old" }] },
      { id: "2", kind: "assistant", content: [{ type: "text", text: "old reply" }] },
      { id: "3", kind: "user", content: [{ type: "text", text: "new" }] },
      { id: "4", kind: "assistant", content: [] },
      { id: "5", kind: "assistant", content: [{ type: "text", text: "新回复" }] },
    ];
    expect(pickReply(msgs, 2)).toBe("新回复");
    expect(pickReply(msgs.slice(0, 3), 2)).toBeNull();
  });
});

/** 模拟 yomi CLI：记录调用，模拟会话从 streaming 到 idle */
function fakeYomi() {
  const calls: { args: string[]; stdin?: string; env: Record<string, string> }[] = [];
  const sessions = new Map<string, any[]>();
  let n = 0;
  let pollsUntilIdle = 0;
  const exec: Exec = async (args, opts) => {
    calls.push({ args, stdin: opts.stdin, env: opts.env });
    const ok = (o: unknown) => ({ code: 0, stdout: JSON.stringify(o), stderr: "" });
    if (args[0] === "rpc") {
      const method = args[2];
      const params = JSON.parse(args[3] ?? "{}");
      if (method === "create_session") {
        const id = `sess_${++n}`;
        sessions.set(id, []);
        return ok({ session_id: id });
      }
      if (method === "get_session") {
        if (!sessions.has(params.session_id)) return { code: 1, stdout: "", stderr: "session not found" };
        return ok({ id: params.session_id, phase: pollsUntilIdle-- > 0 ? "streaming" : "idle" });
      }
      if (method === "list_messages") return ok(sessions.get(params.session_id) ?? []);
      if (method === "clear_session") {
        sessions.set(params.session_id, []);
        return ok({});
      }
      if (method === "hello") return ok({ version: "0.13.9", proto: 35, min_proto: 35 });
    }
    if (args[0] === "session" && args[1] === "send") {
      const sid = args[3];
      const list = sessions.get(sid)!;
      list.push({ id: `u${list.length}`, kind: "user", content: [{ type: "text", text: opts.stdin }] });
      list.push({ id: `a${list.length}`, kind: "assistant", content: [{ type: "text", text: `echo:${opts.stdin}` }], finish_reason: "stop" });
      pollsUntilIdle = 2;
      return { code: 0, stdout: "sent", stderr: "" };
    }
    return { code: 1, stdout: "", stderr: `unexpected ${args.join(" ")}` };
  };
  return { exec, calls, sessions };
}

function backend(exec: Exec) {
  const dir = mkdtempSync(path.join(tmpdir(), "meow-yomi-"));
  return {
    dir,
    b: new YomiBackend({
      bin: "yomi",
      config: "/cfg/config.toml",
      socket: "unix:///s.sock",
      dataDir: path.join(dir, "yomi"),
      workDir: path.join(dir, "work"),
      mapFile: path.join(dir, "map.json"),
      pollIntervalMs: 1,
      exec,
    }),
  };
}

describe("YomiBackend", () => {
  test("同一个群复用会话，写入会话规则，并传递 YOMI_CONFIG/YOMI_SOCKET", async () => {
    const y = fakeYomi();
    const { b, dir } = backend(y.exec);
    expect(await b.chat({ key: "qq:group:1", text: "你好", sessionRules: "群规则" }, 5000)).toBe("echo:你好");
    expect(await b.chat({ key: "qq:group:1", text: "再来" }, 5000)).toBe("echo:再来");
    expect(y.calls.filter((c) => c.args[2] === "create_session")).toHaveLength(1);
    expect(readFileSync(path.join(dir, "yomi/sessions/rules/sess_1.md"), "utf8")).toBe("群规则");
    expect(y.calls[0].env).toEqual({ YOMI_CONFIG: "/cfg/config.toml", YOMI_SOCKET: "unix:///s.sock" });
    expect(JSON.parse(readFileSync(path.join(dir, "map.json"), "utf8"))).toEqual({ "qq:group:1": "sess_1" });
  });
  test("不同群不同会话；并发请求按群串行", async () => {
    const y = fakeYomi();
    const { b } = backend(y.exec);
    const [a, c, d] = await Promise.all([
      b.chat({ key: "g1", text: "1" }, 5000),
      b.chat({ key: "g1", text: "2" }, 5000),
      b.chat({ key: "g2", text: "3" }, 5000),
    ]);
    expect([a, c, d]).toEqual(["echo:1", "echo:2", "echo:3"]);
    expect(y.sessions.size).toBe(2);
  });
  test("映射里的会话被删了就重建", async () => {
    const y = fakeYomi();
    const { b } = backend(y.exec);
    await b.chat({ key: "g1", text: "1" }, 5000);
    y.sessions.delete("sess_1");
    expect(await b.chat({ key: "g1", text: "2" }, 5000)).toBe("echo:2");
    expect(y.sessions.has("sess_2")).toBe(true);
  });
  test("超长规则被截断到 4096 字节", () => {
    const { b, dir } = backend(fakeYomi().exec);
    b.writeRules("s", "喵".repeat(3000));
    const size = readFileSync(path.join(dir, "yomi/sessions/rules/s.md")).length;
    expect(size).toBeLessThanOrEqual(RULES_MAX_BYTES);
    expect(readFileSync(path.join(dir, "yomi/sessions/rules/s.md"), "utf8")).not.toContain("\uFFFD");
  });
  test("超时会取消并报错", async () => {
    const calls: string[][] = [];
    const exec: Exec = async (args) => {
      calls.push(args);
      if (args[2] === "create_session") return { code: 0, stdout: '{"session_id":"s1"}', stderr: "" };
      if (args[2] === "list_messages") return { code: 0, stdout: "[]", stderr: "" };
      if (args[2] === "get_session") return { code: 0, stdout: '{"phase":"streaming"}', stderr: "" };
      return { code: 0, stdout: "", stderr: "" };
    };
    const { b } = backend(exec);
    await expect(b.chat({ key: "g", text: "x" }, 30)).rejects.toThrow("超时");
    expect(calls.some((a) => a[0] === "session" && a[1] === "cancel")).toBe(true);
  });
  test("ping 检查版本", async () => {
    const { b } = backend(fakeYomi().exec);
    expect(await b.ping()).toBe(true);
  });
});
