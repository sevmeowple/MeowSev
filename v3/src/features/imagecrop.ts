import { Resvg } from "@resvg/resvg-js";
import { sniffImage } from "../ai/images";

/** 裁剪区域，全部是 0~1 的比例（相对原图宽高） */
export interface CropBox {
  x: number;
  y: number;
  w: number;
  h: number;
}

export const CROP_PRESETS: Record<string, CropBox> = {
  top: { x: 0, y: 0, w: 1, h: 0.5 },
  bottom: { x: 0, y: 0.5, w: 1, h: 0.5 },
  left: { x: 0, y: 0, w: 0.5, h: 1 },
  right: { x: 0.5, y: 0, w: 0.5, h: 1 },
  center: { x: 0.2, y: 0.2, w: 0.6, h: 0.6 },
  "top-left": { x: 0, y: 0, w: 0.5, h: 0.5 },
  "top-right": { x: 0.5, y: 0, w: 0.5, h: 0.5 },
  "bottom-left": { x: 0, y: 0.5, w: 0.5, h: 0.5 },
  "bottom-right": { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
  "upper-third": { x: 0, y: 0, w: 1, h: 0.34 },
  "middle-third": { x: 0, y: 0.33, w: 1, h: 0.34 },
  "lower-third": { x: 0, y: 0.66, w: 1, h: 0.34 },
};

export const CROP_DESC =
  "可选，只搜图里的一块：预设 top/bottom/left/right/center/top-left/top-right/bottom-left/bottom-right/upper-third/middle-third/lower-third，" +
  "或 \"x,y,w,h\" 四个 0~1 的比例（左上角 x,y 和宽高 w,h，相对整张图），如 0.15,0.28,0.65,0.45；也可写百分数 15,28,65,45。不填 = 整张图";

/** 最小裁剪边长（像素）：太小的块搜不出东西 */
export const CROP_MIN_PX = 48;
/** 输出最长边：太大的图上传慢，缩到这个尺寸以内 */
export const CROP_MAX_SIDE = 1600;

/** 解析 crop 参数；空 / none / full 返回 undefined。格式不对抛给模型看的中文错误 */
export function parseCrop(raw: unknown): CropBox | undefined {
  if (raw === undefined || raw === null) return undefined;
  const s = String(raw).trim().toLowerCase();
  if (!s || s === "none" || s === "full" || s === "all") return undefined;
  const preset = CROP_PRESETS[s.replace(/[_\s]+/g, "-")];
  if (preset) return { ...preset };
  const nums = s.split(/[\s,，;]+/).filter(Boolean).map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n) || n < 0)) {
    throw new Error(`crop 格式不对：「${String(raw).slice(0, 30)}」，用预设（如 bottom）或 "x,y,w,h" 四个 0~1 的比例`);
  }
  const scale = nums.some((n) => n > 1) ? 100 : 1;
  if (nums.some((n) => n > scale)) throw new Error("crop 的数值超出范围（比例 0~1 或百分数 0~100）");
  let [x, y, w, h] = nums.map((n) => n / scale);
  if (w <= 0 || h <= 0) throw new Error("crop 的宽高必须大于 0");
  w = Math.min(w, 1 - x);
  h = Math.min(h, 1 - y);
  if (w < 0.02 || h < 0.02) throw new Error("crop 区域太小或超出图片范围");
  return { x, y, w, h };
}

export function describeCrop(c: CropBox): string {
  const f = (n: number) => String(Math.round(n * 100) / 100);
  return `${f(c.x)},${f(c.y)},${f(c.w)},${f(c.h)}`;
}

/** 读 png/jpeg/gif/webp 的像素尺寸（只看文件头，不解码） */
export function imageSize(d: Uint8Array): { width: number; height: number } | null {
  const u16be = (o: number) => (d[o] << 8) | d[o + 1];
  const u16le = (o: number) => d[o] | (d[o + 1] << 8);
  const u24le = (o: number) => d[o] | (d[o + 1] << 8) | (d[o + 2] << 16);
  const u32be = (o: number) => ((d[o] << 24) >>> 0) + (d[o + 1] << 16) + (d[o + 2] << 8) + d[o + 3];
  if (d.length >= 24 && d[0] === 0x89 && d[1] === 0x50 && d[2] === 0x4e && d[3] === 0x47) return { width: u32be(16), height: u32be(20) };
  if (d.length >= 10 && d[0] === 0x47 && d[1] === 0x49 && d[2] === 0x46) return { width: u16le(6), height: u16le(8) };
  if (d.length >= 30 && d[0] === 0x52 && d[1] === 0x49 && d[2] === 0x46 && d[3] === 0x46 && d[8] === 0x57 && d[9] === 0x45 && d[10] === 0x42 && d[11] === 0x50) {
    const chunk = String.fromCharCode(d[12], d[13], d[14], d[15]);
    if (chunk === "VP8X") return { width: u24le(24) + 1, height: u24le(27) + 1 };
    if (chunk === "VP8L") {
      const b = d.subarray(21, 25);
      return { width: 1 + (((b[1] & 0x3f) << 8) | b[0]), height: 1 + (((b[3] & 0x0f) << 10) | (b[2] << 2) | ((b[1] & 0xc0) >> 6)) };
    }
    if (chunk === "VP8 ") return { width: u16le(26) & 0x3fff, height: u16le(28) & 0x3fff };
    return null;
  }
  if (d.length >= 4 && d[0] === 0xff && d[1] === 0xd8) {
    let o = 2;
    while (o + 9 < d.length) {
      if (d[o] !== 0xff) {
        o++;
        continue;
      }
      const marker = d[o + 1];
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) {
        o += marker === 0xff ? 1 : 2;
        continue;
      }
      const len = u16be(o + 2);
      // SOF0..SOF15（除去 DHT C4 / JPG C8 / DAC CC）
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { width: u16be(o + 7), height: u16be(o + 5) };
      }
      if (len < 2) return null;
      o += 2 + len;
    }
  }
  return null;
}

/**
 * 按比例裁剪图片，输出 PNG（用已有依赖 resvg 渲染 SVG viewBox，不需要额外的图像库）。
 * 动图只取第一帧。尺寸读不出 / 裁出来太小时抛中文错误。
 */
export function cropImage(data: Uint8Array, mime: string, c: CropBox): { data: Uint8Array; mime: string; width: number; height: number } {
  const kind = sniffImage(data);
  if (!kind) throw new Error("只能裁剪 png/jpeg/gif/webp 图片");
  const size = imageSize(data);
  if (!size || !size.width || !size.height) throw new Error("读不出图片尺寸，无法裁剪");
  const sx = Math.round(c.x * size.width);
  const sy = Math.round(c.y * size.height);
  const sw = Math.max(1, Math.min(size.width - sx, Math.round(c.w * size.width)));
  const sh = Math.max(1, Math.min(size.height - sy, Math.round(c.h * size.height)));
  if (sw < CROP_MIN_PX || sh < CROP_MIN_PX) throw new Error(`裁出来只有 ${sw}x${sh} 像素，太小了，换个大一点的区域`);
  const k = Math.min(1, CROP_MAX_SIDE / Math.max(sw, sh));
  const ow = Math.max(1, Math.round(sw * k));
  const oh = Math.max(1, Math.round(sh * k));
  const href = `data:${kind.mime || mime};base64,${Buffer.from(data).toString("base64")}`;
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${ow}" height="${oh}" viewBox="${sx} ${sy} ${sw} ${sh}">` +
    `<image x="0" y="0" width="${size.width}" height="${size.height}" preserveAspectRatio="none" xlink:href="${href}"/></svg>`;
  const png = new Resvg(svg, { fitTo: { mode: "original" } }).render().asPng();
  return { data: new Uint8Array(png), mime: "image/png", width: ow, height: oh };
}
