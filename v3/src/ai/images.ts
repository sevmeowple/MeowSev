import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { logger } from "../log";

const log = logger("images");

export interface DownloadedImage {
  path: string;
  mime: string;
  bytes: number;
}

export interface ImageFetchOptions {
  /** 临时图片目录（data_dir/images） */
  dir: string;
  maxBytes: number;
  /** 本轮最多附带几张（当前消息 + 被引用消息合计） */
  maxCount: number;
  timeoutMs: number;
  /** 直连失败后再试的 HTTP 代理，如 http://127.0.0.1:7890；留空则不重试 */
  proxy?: string;
  fetchImpl?: typeof fetch;
}

export interface TurnImages {
  own: DownloadedImage[];
  quoted: DownloadedImage[];
  /** 合并转发（聊天记录）里的图片，名额最低优先 */
  forwarded?: DownloadedImage[];
  /** 下载失败 / 不是图片 / 太大 / 超出张数上限而没附带的张数 */
  skipped: number;
}

/** 按文件头判断真实格式（不信任 Content-Type / 扩展名）；只放行视觉模型普遍支持的 4 种 */
export function sniffImage(buf: Uint8Array): { mime: string; ext: string } | null {
  const b = buf;
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return { mime: "image/png", ext: "png" };
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  if (b.length >= 6 && b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { mime: "image/gif", ext: "gif" };
  if (
    b.length >= 12 &&
    b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 &&
    b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
  ) return { mime: "image/webp", ext: "webp" };
  return null;
}

async function readLimited(res: Response, maxBytes: number): Promise<Uint8Array | null> {
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > maxBytes) return null;
  if (!res.body) return null;
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

async function fetchOnce(url: string, o: ImageFetchOptions, proxy?: string): Promise<Uint8Array | null> {
  const f = o.fetchImpl ?? fetch;
  const init: Record<string, unknown> = { signal: AbortSignal.timeout(o.timeoutMs), redirect: "follow" };
  if (proxy) init.proxy = proxy;
  const res = await f(url, init as RequestInit);
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const ct = (res.headers.get("content-type") ?? "").toLowerCase();
  if (ct && !ct.startsWith("image/") && !ct.startsWith("application/octet-stream") && !ct.startsWith("binary/")) {
    throw new Error(`不是图片（${ct}）`);
  }
  return readLimited(res, o.maxBytes);
}

/**
 * QQ 原图链接 → 缩略图链接；不是已验证支持缩略图的 QQ 原图链接则返回 null。
 * 视觉模型不需要原图分辨率，缩略图小很多，在慢网络下不容易撞上超时。
 * - multimedia.nt.qq.com.cn：spec=0 为原图，spec=720 为缩略图（实测 198 只有约 300px，640/1080 返回 400）
 * - gchat.qpic.cn：路径末尾 /0 为原图，/720 为缩略图（实测 /198 约 300px，/400 仍返回原图）
 */
export function thumbnailCandidateUrl(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const host = u.hostname.toLowerCase();
  if (host === "multimedia.nt.qq.com.cn") {
    if (u.searchParams.getAll("spec").length !== 1 || u.searchParams.get("spec") !== "0") return null;
    // 只替换 spec 参数本身，避免 URL 序列化改动 rkey 等其它参数的编码
    return url.replace(/([?&])spec=0(?=&|#|$)/, "$1spec=720");
  }
  if (host === "gchat.qpic.cn") {
    if (!/\/0$/.test(u.pathname)) return null;
    return url.replace(/\/0(?=[?#]|$)/, "/720");
  }
  return null;
}

type Attempt = { ok: true; data: Uint8Array | null } | { ok: false; reason: string };

/** 直连下载；失败且配置了代理时再走代理 */
async function fetchWithProxyRetry(url: string, o: ImageFetchOptions): Promise<Attempt> {
  try {
    return { ok: true, data: await fetchOnce(url, o) };
  } catch (e) {
    if (!o.proxy) return { ok: false, reason: (e as Error).message };
    try {
      return { ok: true, data: await fetchOnce(url, o, o.proxy) };
    } catch (e2) {
      return { ok: false, reason: `（直连：${(e as Error).message}；代理：${(e2 as Error).message}）` };
    }
  }
}

/** 校验大小与真实格式并写入 dir；不合格返回 null */
function saveImage(data: Uint8Array | null, url: string, o: ImageFetchOptions, quiet: boolean): DownloadedImage | null {
  if (!data || !data.length) {
    if (!quiet) log.warn(`图片超过 ${Math.round(o.maxBytes / 1024 / 1024)}MB 或为空，已跳过`);
    return null;
  }
  const kind = sniffImage(data);
  if (!kind) {
    if (!quiet) log.warn("下载内容不是 png/jpeg/gif/webp，已跳过");
    return null;
  }
  mkdirSync(o.dir, { recursive: true });
  const name = `${Date.now()}-${createHash("sha1").update(url).digest("hex").slice(0, 8)}.${kind.ext}`;
  const file = path.join(o.dir, name);
  writeFileSync(file, data);
  return { path: file, mime: kind.mime, bytes: data.length };
}

/**
 * 下载单张图片到 dir；失败返回 null（只记日志，不抛）。
 * QQ 原图链接会先试缩略图，缩略图下载失败或内容不合格时自动回退原图链接。
 */
export async function downloadImage(url: string, o: ImageFetchOptions): Promise<DownloadedImage | null> {
  if (!/^https?:\/\//i.test(url)) return null;
  const thumb = thumbnailCandidateUrl(url);
  if (thumb && thumb !== url) {
    const t = await fetchWithProxyRetry(thumb, o);
    if (t.ok) {
      const img = saveImage(t.data, url, o, true);
      if (img) return img;
      log.info("QQ 缩略图内容不合格，回退原图");
    } else {
      log.info(`QQ 缩略图下载失败（${t.reason}），回退原图`);
    }
  }
  const r = await fetchWithProxyRetry(url, o);
  if (!r.ok) {
    log.warn(`图片下载失败${o.proxy ? "" : "："}${r.reason}`);
    return null;
  }
  return saveImage(r.data, url, o, false);
}

/** 去重并保持顺序 */
function uniq(urls: string[]): string[] {
  return [...new Set(urls.filter(Boolean))];
}

/**
 * 为一轮 AI 对话取图：当前消息的图片优先，剩余名额给被引用消息里的图片。
 * 只在消息确定要交给 AI 时调用，普通群聊消息不会触发下载。
 */
export async function collectTurnImages(
  own: string[],
  quoted: string[],
  o: ImageFetchOptions,
  forwarded: string[] = [],
): Promise<TurnImages> {
  const ownUrls = uniq(own);
  const quotedUrls = uniq(quoted).filter((u) => !ownUrls.includes(u));
  const fwdUrls = uniq(forwarded).filter((u) => !ownUrls.includes(u) && !quotedUrls.includes(u));
  const result: TurnImages = { own: [], quoted: [], skipped: 0 };
  for (const u of ownUrls) {
    if (result.own.length >= o.maxCount) {
      result.skipped++;
      continue;
    }
    const img = await downloadImage(u, o);
    if (img) result.own.push(img);
    else result.skipped++;
  }
  for (const u of quotedUrls) {
    if (result.own.length + result.quoted.length >= o.maxCount) {
      result.skipped++;
      continue;
    }
    const img = await downloadImage(u, o);
    if (img) result.quoted.push(img);
    else result.skipped++;
  }
  if (fwdUrls.length) {
    result.forwarded = [];
    for (const u of fwdUrls) {
      if (result.own.length + result.quoted.length + result.forwarded.length >= o.maxCount) {
        result.skipped++;
        continue;
      }
      const img = await downloadImage(u, o);
      if (img) result.forwarded.push(img);
      else result.skipped++;
    }
  }
  return result;
}

/** 清理超过 keepMs 的临时图片（yomi 收到图片后会自己存一份 asset，这里的文件只是中转） */
export function cleanupImages(dir: string, keepMs: number, now = Date.now()): number {
  let removed = 0;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return 0;
  }
  for (const n of names) {
    const p = path.join(dir, n);
    try {
      if (now - statSync(p).mtimeMs > keepMs) {
        unlinkSync(p);
        removed++;
      }
    } catch {}
  }
  return removed;
}
