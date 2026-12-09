import { DEFAULT_CONFIG, deepMerge, type AppConfig } from "../src/config";
import type { InboundMessage } from "../src/adapter/types";

export function testConfig(over: Record<string, unknown> = {}): AppConfig {
  return { ...deepMerge(DEFAULT_CONFIG, over), baseDir: "/tmp" } as AppConfig;
}

export function msg(over: Partial<InboundMessage> = {}): InboundMessage {
  return {
    platform: "qq",
    scene: "group",
    chatId: "10001",
    messageId: "42",
    userId: "20002",
    userName: "小明",
    text: "",
    mentionsSelf: false,
    cardPayloads: [],
    imageUrls: [],
    time: 1765400000,
    ...over,
  };
}
