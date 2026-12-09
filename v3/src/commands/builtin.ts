import path from "node:path";
import type { Command } from "./types";
import { resolvePath } from "../config";
import { formatWeather, getWeather } from "../features/weather";
import { renderCat } from "../features/cat/render";
import { MemeStore } from "../features/meme";
import { busPageUrl, captureBusPage, staticBusImage } from "../features/bus";

export const weatherCommand: Command = {
  name: "weather",
  aliases: ["天气"],
  description: "查天气（今天 + 未来两天）",
  usage: "weather <城市>",
  examples: ["weather 合肥", "天气 上海"],
  async run(ctx) {
    const city = ctx.argText.trim();
    if (!city) return ctx.reply("要查哪里的天气呀？例如「喵喵 weather 合肥」");
    try {
      const r = await getWeather(city);
      await ctx.reply(r ? formatWeather(r) : `没找到「${city}」这个地方 (･_･)`);
    } catch (e) {
      await ctx.reply(`天气查询失败了：${(e as Error).message}`);
    }
  },
};

export const busCommand: Command = {
  name: "bus",
  aliases: ["校车", "ustc-bus"],
  description: "USTC 校车时刻表（gx = 高新园区班车，now = 实时页面截图）",
  usage: "bus [gx] [now] [起点] [终点]",
  examples: ["bus", "bus gx", "bus now 东区 高新区"],
  async run(ctx) {
    const f = ctx.config.features;
    const args = [...ctx.args];
    const kind = args[0]?.toLowerCase() === "gx" || args[0] === "高新" ? (args.shift(), "gx" as const) : ("campus" as const);
    const live = args[0]?.toLowerCase() === "now" ? (args.shift(), true) : false;
    if (live) {
      try {
        const file = await captureBusPage(busPageUrl(kind, args[0], args[1], true), path.join(resolvePath(ctx.config.storage.data_dir, ctx.config.baseDir), "shots"));
        return ctx.reply([{ type: "image", file }]);
      } catch (e) {
        await ctx.reply(`实时校车截图失败（${(e as Error).message}），先发静态时刻表给你`);
      }
    }
    const img = staticBusImage(kind, { bus: resolvePath(f.bus_image, ctx.config.baseDir), gx: resolvePath(f.gx_bus_image, ctx.config.baseDir) });
    if (!img) return ctx.reply("校车时刻表图片找不到了，请管理员检查 features.bus_image 配置");
    await ctx.reply([{ type: "text", text: kind === "gx" ? "🚌 高新园区班车时刻表" : "🚌 USTC 校车时刻表" }, { type: "image", file: img }]);
  },
};

export const catCommand: Command = {
  name: "cat",
  aliases: ["猫猫", "猫"],
  description: "生成你的专属猫猫（同一个 QQ 号永远是同一只）",
  usage: "cat",
  examples: ["cat"],
  async run(ctx) {
    const { png, caption } = renderCat(ctx.msg.userId, ctx.msg.userName);
    await ctx.reply([{ type: "image", base64: png.toString("base64") }, { type: "text", text: caption }]);
  },
};

export function memeCommand(store: () => MemeStore): Command {
  return {
    name: "meme",
    aliases: ["表情包"],
    description: "随机表情包，可按分类/关键词筛选；meme list 查看分类",
    usage: "meme [分类|关键词|list]",
    examples: ["meme", "meme 哭", "meme list"],
    async run(ctx) {
      const s = store();
      const q = ctx.args[0];
      if (q === "list" || q === "分类") {
        const cats = s.categories();
        return ctx.reply(cats.length ? `表情包分类：\n${cats.map((c) => `· ${c}`).join("\n")}` : "还没有表情包分类哦");
      }
      const m = s.random(q);
      if (!m) return ctx.reply(q ? `没有找到「${q}」相关的表情包` : "表情包库是空的 (･_･)");
      await ctx.reply([{ type: "image", file: s.imagePath(m), summary: m.name }]);
    },
  };
}

export const resetCommand: Command = {
  name: "reset",
  aliases: ["失忆", "清空记忆"],
  description: "清空本群的 AI 聊天记忆（仅管理员）",
  usage: "reset",
  adminOnly: true,
  async run(ctx) {
    if (!ctx.isAdmin) return ctx.reply("只有管理员可以让我失忆哦");
    const ok = await ctx.services.resetAiSession?.(ctx.msg);
    await ctx.reply(ok ? "好啦，我已经忘掉之前聊的内容了 (>ω<)" : "这里还没有聊天记忆");
  },
};

export const pingCommand: Command = {
  name: "ping",
  description: "看看我还在不在",
  async run(ctx) {
    await ctx.reply("在的喵 (･_･)");
  },
};
