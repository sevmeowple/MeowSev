import { existsSync } from "node:fs";
import path from "node:path";
import { withPage } from "./browser";

export type BusKind = "campus" | "gx";

/** 校车：默认发 v2 里已有的时刻表图片；「now」参数实时截图 weixine.ustc.edu.cn 的页面（需要浏览器） */
export function staticBusImage(kind: BusKind, images: { bus: string; gx: string }): string | null {
  const p = kind === "gx" ? images.gx : images.bus;
  return existsSync(p) ? p : null;
}

export const BUS_LOCATIONS = ["全部", "东区", "西区", "南区", "北区", "高新区", "先研院"] as const;

export function busPageUrl(kind: BusKind, start = "全部", end = "全部", now = false): string {
  if (kind === "gx") return "https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable/xyy";
  const base = "https://weixine.ustc.edu.cn/ustcqy/mobile/busTimetable";
  const q = new URLSearchParams({ category: "校园班车", endpoint: end, startpoint: start });
  q.append("week[]", "工作日");
  if (now) q.append("week[]", "当前时间");
  return `${base}?${q}`;
}

export async function captureBusPage(url: string, outDir: string): Promise<string> {
  const file = path.join(outDir, `bus_${Date.now()}.png`);
  await withPage(async (page) => {
    await page.setViewport({ width: 480, height: 900, deviceScaleFactor: 2 });
    await page.goto(url, { waitUntil: "networkidle2", timeout: 20000 });
    await page.screenshot({ path: file as `${string}.png`, fullPage: true });
  });
  return file;
}
