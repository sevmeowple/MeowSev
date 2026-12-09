import { describe, expect, test } from "bun:test";
import { parseMilkyEvent, toMilkySegments } from "../src/adapter/milkyParse";
import { MilkyAdapter } from "../src/adapter/milky";

const groupEvent = (segments: any[], sender = 20002) => ({
  time: 1765400000,
  self_id: 2314554773,
  event_type: "message_receive",
  data: {
    message_scene: "group",
    peer_id: 10001,
    message_seq: 555,
    sender_id: sender,
    time: 1765400000,
    segments,
    group: { group_id: 10001, group_name: "测试群" },
    group_member: { nickname: "小明昵称", card: "小明" },
  },
});

describe("parseMilkyEvent", () => {
  test("群消息 + @机器人", () => {
    const m = parseMilkyEvent(groupEvent([
      { type: "mention", data: { user_id: 2314554773, name: "喵喵" } },
      { type: "text", data: { text: " 你好" } },
    ]));
    expect(m).toMatchObject({ scene: "group", chatId: "10001", userId: "20002", userName: "小明", messageId: "555", text: "你好", mentionsSelf: true });
  });
  test("回复机器人的消息也算提到", () => {
    const m = parseMilkyEvent(groupEvent([
      { type: "reply", data: { message_seq: 1, sender_id: 2314554773, time: 1, segments: [{ type: "text", data: { text: "之前的话" } }] } },
      { type: "text", data: { text: "继续" } },
    ]));
    expect(m?.mentionsSelf).toBe(true);
    expect(m?.quotedText).toBe("之前的话");
  });
  test("@别人不算", () => {
    const m = parseMilkyEvent(groupEvent([{ type: "mention", data: { user_id: 1, name: "张三" } }, { type: "text", data: { text: "hi" } }]));
    expect(m?.mentionsSelf).toBe(false);
    expect(m?.text).toBe("@张三 hi");
  });
  test("小程序卡片 payload 被收集", () => {
    const m = parseMilkyEvent(groupEvent([{ type: "light_app", data: { app_name: "com.tencent.miniapp_01", json_payload: '{"a":1}' } }]));
    expect(m?.cardPayloads).toEqual(['{"a":1}']);
    expect(m?.text).toBe("[卡片:com.tencent.miniapp_01]");
  });
  test("忽略自己发的和非消息事件", () => {
    expect(parseMilkyEvent(groupEvent([{ type: "text", data: { text: "x" } }], 2314554773))).toBeNull();
    expect(parseMilkyEvent({ event_type: "group_nudge", data: {} })).toBeNull();
  });
  test("私聊", () => {
    const m = parseMilkyEvent({ time: 1, self_id: 9, event_type: "message_receive", data: { message_scene: "friend", peer_id: 20002, message_seq: 3, sender_id: 20002, time: 1, segments: [{ type: "text", data: { text: "在吗" } }], friend: { nickname: "阿明" } } });
    expect(m).toMatchObject({ scene: "private", chatId: "20002", userName: "阿明", text: "在吗" });
  });
});

describe("toMilkySegments", () => {
  test("文本/回复/图片", () => {
    const segs = toMilkySegments(
      [{ type: "reply", messageId: "555" }, { type: "text", text: "hi" }, { type: "image", file: "/x.png" }, { type: "image", base64: "QUJD" }],
      () => Buffer.from("PNG"),
    );
    expect(segs).toEqual([
      { type: "reply", data: { message_seq: 555 } },
      { type: "text", data: { text: "hi" } },
      { type: "image", data: { uri: "base64://UE5H", sub_type: "normal" } },
      { type: "image", data: { uri: "base64://QUJD", sub_type: "normal" } },
    ]);
  });
});

describe("MilkyAdapter.send", () => {
  test("群消息走 send_group_message 并带 Bearer token", async () => {
    const calls: any[] = [];
    const fetchImpl = (async (url: string, init: any) => {
      calls.push({ url, headers: init.headers, body: JSON.parse(init.body) });
      return new Response(JSON.stringify({ status: "ok", retcode: 0, data: { message_seq: 1 } }));
    }) as any;
    const a = new MilkyAdapter({ baseUrl: "http://127.0.0.1:3000/", accessToken: "tok", fetchImpl });
    await a.send({ scene: "group", chatId: "10001" }, [{ type: "text", text: "hello" }]);
    expect(calls[0].url).toBe("http://127.0.0.1:3000/api/send_group_message");
    expect(calls[0].headers.Authorization).toBe("Bearer tok");
    expect(calls[0].body).toEqual({ group_id: 10001, message: [{ type: "text", data: { text: "hello" } }] });
  });
  test("失败响应抛错", async () => {
    const fetchImpl = (async () => new Response(JSON.stringify({ status: "failed", retcode: -403, message: "未处于登录状态" }))) as any;
    const a = new MilkyAdapter({ baseUrl: "http://x", fetchImpl });
    await expect(a.call("get_login_info")).rejects.toThrow("未处于登录状态");
  });
});
