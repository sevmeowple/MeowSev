import path from "node:path";
import type { AppConfig } from "../config";
import { resolvePath } from "../config";
import { formatWeather, getWeather } from "../features/weather";
import { formatVideoCard, getVideo, resolveShortUrl } from "../features/bilibili";
import { MemeStore } from "../features/meme";
import { staticBusImage } from "../features/bus";

/** 暴露给 yomi 的自定义工具（setup-yomi 会为每个生成 tools/<name>/{tool.json,run}） */
export interface ToolSpec {
  name: string;
  desc: string;
  schema: Record<string, unknown>;
  timeout_secs?: number;
  run: (args: any, cfg: AppConfig) => Promise<string>;
}

export const TOOL_SPECS: ToolSpec[] = [
  {
    name: "meow_weather",
    desc: "查询某个城市/地区当前天气和未来三天预报（Open-Meteo）。参数 city 用中文或英文地名。",
    schema: {
      type: "object",
      properties: { city: { type: "string", description: "城市或地区名，如 合肥、上海浦东" } },
      required: ["city"],
    },
    async run(args) {
      const city = String(args?.city ?? "").trim();
      if (!city) throw new Error("缺少 city 参数");
      const r = await getWeather(city);
      return r ? formatWeather(r) : `没有找到地点：${city}`;
    },
  },
  {
    name: "meow_bilibili",
    desc: "查询 B 站视频信息（标题、UP 主、播放量、简介）。参数 id 可以是 BV 号、av 号或 b23.tv 短链。",
    schema: {
      type: "object",
      properties: { id: { type: "string", description: "BV1xxxxxxxxx / av123 / https://b23.tv/xxx" } },
      required: ["id"],
    },
    async run(args) {
      let id = String(args?.id ?? "").trim();
      if (/b23\.tv|bili2233\.cn/.test(id)) id = (await resolveShortUrl(id)) ?? "";
      const bv = id.match(/BV[0-9A-Za-z]{10}/)?.[0] ?? id.match(/av\d+/i)?.[0];
      if (!bv) throw new Error("无法识别的视频 ID");
      const v = await getVideo(bv);
      return v ? formatVideoCard(v) + (v.desc ? `\n完整简介：${v.desc.slice(0, 500)}` : "") : "视频不存在或已删除";
    },
  },
  {
    name: "meow_meme_search",
    desc: "在表情包库里搜索可以发的表情包，返回 id 列表。回复时写 [meme:<id>] 即可发送图片。query 为空返回全部。",
    schema: {
      type: "object",
      properties: { query: { type: "string", description: "关键词或分类，如 哭、开心" } },
    },
    async run(args, cfg) {
      const store = new MemeStore(resolvePath(cfg.features.meme_config, cfg.baseDir), resolvePath(cfg.features.meme_dir, cfg.baseDir));
      const list = store.find(args?.query ? String(args.query) : undefined, { aiOnly: true }).slice(0, 20);
      if (!list.length) return "没有找到可用的表情包（只有 allowAI = true 的表情包可以由 AI 发送）";
      return list.map((m) => `${m.id}: ${m.name} — ${m.description}${m.keywords?.length ? `（${m.keywords.join("/")}）` : ""}`).join("\n");
    },
  },
  {
    name: "meow_ustc_bus",
    desc: "获取中国科学技术大学（USTC）校车时刻表图片，用来回答「下一班校车几点」之类的问题。kind: campus=校园班车（东/西/南/北/高新区），gx=高新园区班车。本工具返回图片。",
    schema: {
      type: "object",
      properties: { kind: { type: "string", enum: ["campus", "gx"] } },
    },
    async run(args, cfg) {
      const kind = args?.kind === "gx" ? "gx" : "campus";
      const p = staticBusImage(kind, {
        bus: resolvePath(cfg.features.bus_image, cfg.baseDir),
        gx: resolvePath(cfg.features.gx_bus_image, cfg.baseDir),
      });
      if (!p) return "校车时刻表图片不存在，请让管理员检查 features.bus_image 配置";
      return `以下是${kind === "gx" ? "高新园区班车" : "校园班车"}时刻表（北京时间）：\nyomi://image/${path.resolve(p)}`;
    },
  },
];

export function findTool(name: string): ToolSpec | undefined {
  return TOOL_SPECS.find((t) => t.name === name);
}
