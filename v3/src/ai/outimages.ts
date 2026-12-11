// AI 往群里发图：meow_image_send 工具下载公开图片到 data_dir/out-images，返回 [img:<id>] 标记；
// 桥接层（router）从 AI 回复里取出标记，把本地文件作为图片段发出去。
// 下载走严格的 SSRF 防护：只允许 http/https、禁止内网/回环/链路本地等地址、手动跟随重定向并逐跳复查、
// 连接时用校验过的地址（防 DNS rebinding）、限制大小和时长，并按文件头判断真实格式。
import { randomBytes } from "node:crypto";
import dns from "node:dns";
import { mkdirSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import { sniffImage } from "./images";

export const OUT_IMAGES_DIRNAME = "out-images";
export const MAX_REDIRECTS = 5;
const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

// ───────────────────────── SSRF：地址判断 ─────────────────────────

function parseV4(ip: string): number[] | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const p = m.slice(1).map(Number);
  return p.every((n) => n <= 255) ? p : null;
}

/** 把 IPv6 文本展开成 8 个 16 位段；失败返回 null。支持 :: 压缩和尾部内嵌的 IPv4 */
function parseV6(ip: string): number[] | null {
  let s = ip.toLowerCase().split("%")[0];
  const v4tail = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4tail) {
    const v4 = parseV4(v4tail[1]);
    if (!v4) return null;
    s = s.slice(0, -v4tail[1].length) + ((v4[0] << 8) | v4[1]).toString(16) + ":" + ((v4[2] << 8) | v4[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  let groups: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array(fill).fill("0"), ...tail];
  } else groups = head;
  if (groups.length !== 8) return null;
  const out = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return out.some(Number.isNaN) ? null : out;
}

function blockedV4(p: number[]): boolean {
  const [a, b, c] = p;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10/8
  if (a === 127) return true; // 回环
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64/10 CGNAT
  if (a === 169 && b === 254) return true; // 链路本地 / 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168/16
  if (a >= 224) return true; // 组播 / 保留 / 广播
  // 注意：198.18.0.0/15（基准测试网段）不拦——FlClash 等 fake-IP 代理会把所有域名解析到 198.18.x.x
  return false;
}

/** 是否是不允许访问的地址（私网/回环/链路本地/未指定/组播/保留，含 IPv4 映射的 IPv6）。解析不了的一律当作被拦 */
export function isBlockedIp(ip: string): boolean {
  const s = ip.trim().replace(/^\[|\]$/g, "");
  const v4 = parseV4(s);
  if (v4) return blockedV4(v4);
  const v6 = parseV6(s);
  if (!v6) return true;
  if (v6.every((x) => x === 0)) return true; // ::
  if (v6.slice(0, 7).every((x) => x === 0) && v6[7] === 1) return true; // ::1
  // IPv4 映射 ::ffff:a.b.c.d、IPv4 兼容 ::a.b.c.d、NAT64 64:ff9b::/96 都按内嵌的 IPv4 判断
  const embedded = [v6[6] >> 8, v6[6] & 255, v6[7] >> 8, v6[7] & 255];
  if (v6.slice(0, 5).every((x) => x === 0) && v6[5] === 0xffff) return blockedV4(embedded);
  if (v6.slice(0, 6).every((x) => x === 0)) return blockedV4(embedded);
  if (v6[0] === 0x64 && v6[1] === 0xff9b && v6.slice(2, 6).every((x) => x === 0)) return blockedV4(embedded);
  if ((v6[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((v6[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  if ((v6[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 站点本地（已废弃）
  if ((v6[0] & 0xff00) === 0xff00) return true; // 组播
  if (v6[0] === 0x2001 && v6[1] === 0x0db8) return true; // 文档网段
  if (v6[0] === 0x2002) return blockedV4([v6[1] >> 8, v6[1] & 255, v6[2] >> 8, v6[2] & 255]); // 6to4
  return false;
}

/** 安全策略拦截（不会用代理重试） */
export class BlockedError extends Error {
  constructor(msg: string) {
    super(msg);
    this.name = "BlockedError";
  }
}

export type Resolver = (host: string) => Promise<string[]>;

export const systemResolver: Resolver = async (host) => (await dns.promises.lookup(host, { all: true })).map((a) => a.address);

/** 校验 URL（只放行 http/https、无账号密码、主机名不是 localhost 之类）并解析主机，所有地址都必须是公网地址。返回 URL 和解析出的地址 */
export async function assertPublicUrl(raw: string, resolve: Resolver = systemResolver): Promise<{ url: URL; addresses: string[] }> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new BlockedError("不是有效的网址");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new BlockedError(`只允许 http/https 链接（收到 ${url.protocol}）`);
  if (url.username || url.password) throw new BlockedError("链接里不能带账号密码");
  const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "").toLowerCase();
  if (!host) throw new BlockedError("链接缺少主机名");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan") || host.endsWith(".home.arpa")) {
    throw new BlockedError("不允许访问本机或内网地址");
  }
  if (net.isIP(host)) {
    if (isBlockedIp(host)) throw new BlockedError("不允许访问内网/回环/保留地址");
    return { url, addresses: [host] };
  }
  if (!host.includes(".")) throw new BlockedError("不允许访问单标签主机名（可能是内网主机）");
  let addrs: string[];
  try {
    addrs = await resolve(host);
  } catch (e) {
    throw new Error(`域名解析失败：${(e as Error).message}`);
  }
  if (!addrs.length) throw new Error("域名没有解析结果");
  if (addrs.some(isBlockedIp)) throw new BlockedError("域名解析到了内网/回环/保留地址，已拦截");
  return { url, addresses: addrs };
}

/** node:http(s) 的 lookup 钩子：连接时再校验一次解析结果（防 DNS rebinding：校验与连接用同一次解析） */
export function guardedLookup(resolve: Resolver = systemResolver) {
  return (host: string, opts: any, cb: any) => {
    const done = typeof opts === "function" ? opts : cb;
    const wantAll = typeof opts === "object" && opts?.all;
    resolve(host).then(
      (addrs) => {
        if (!addrs.length) return done(new Error("域名没有解析结果"));
        if (addrs.some(isBlockedIp)) return done(new BlockedError("域名解析到了内网/回环/保留地址，已拦截"));
        if (wantAll) done(null, addrs.map((address) => ({ address, family: net.isIP(address) })));
        else done(null, addrs[0], net.isIP(addrs[0]));
      },
      (e) => done(e),
    );
  };
}

// ───────────────────────── 传输层（可注入，便于测试） ─────────────────────────

export interface RawResponse {
  status: number;
  headers: Record<string, string>;
  /** 3xx 时为 null；否则是不超过 maxBytes 的内容，超限则 tooLarge=true、body=null */
  body: Uint8Array | null;
  tooLarge?: boolean;
}

export interface RequestOptions {
  timeoutMs: number;
  maxBytes: number;
  proxy?: string;
  headers: Record<string, string>;
  resolve: Resolver;
}

export type Transport = (url: URL, o: RequestOptions) => Promise<RawResponse>;

function normHeaders(h: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h)) if (v !== undefined) out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  return out;
}

/** 直连：node:http(s)，lookup 钩子保证只连到公网地址 */
export const directTransport: Transport = (url, o) =>
  new Promise((resolve, reject) => {
    const lib = url.protocol === "https:" ? https : http;
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const req = lib.request(url, { method: "GET", headers: o.headers, lookup: guardedLookup(o.resolve) as any }, (res) => {
      const status = res.statusCode ?? 0;
      const headers = normHeaders(res.headers);
      if (status >= 300 && status < 400) {
        res.resume();
        return finish(() => resolve({ status, headers, body: null }));
      }
      if (Number(headers["content-length"] ?? 0) > o.maxBytes) {
        finish(() => resolve({ status, headers, body: null, tooLarge: true }));
        req.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (c: Buffer) => {
        total += c.length;
        if (total > o.maxBytes) {
          finish(() => resolve({ status, headers, body: null, tooLarge: true }));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      res.on("end", () =>
        finish(() => {
          const body = new Uint8Array(Buffer.concat(chunks));
          const want = Number(headers["content-length"] ?? 0);
          if (want > 0 && body.length < want) return reject(new Error("下载不完整（连接中途断开）"));
          resolve({ status, headers, body });
        }),
      );
      res.on("error", (e) => finish(() => reject(e)));
      res.on("aborted", () => finish(() => reject(new Error("连接被中断"))));
    });
    // 总时长硬上限（含慢速涓流）；socket 空闲超时在 Bun 里不一定生效，所以自己计时
    timer = setTimeout(() => {
      const err = new Error("下载超时");
      finish(() => reject(err)); // 先结案再 destroy：destroy 可能同步触发 res 的 end，不能把半截内容当成功
      req.destroy(err);
    }, o.timeoutMs);
    req.on("error", (e) => finish(() => reject(e)));
    req.end();
  });

/** 经 HTTP 代理：用 Bun 的 fetch(proxy)。此时连接由代理发起，本机只能校验 URL/本地解析结果 */
export const proxyTransport: Transport = async (url, o) => {
  const res = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(o.timeoutMs), headers: o.headers, proxy: o.proxy } as RequestInit);
  const headers: Record<string, string> = {};
  res.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
  if (res.status >= 300 && res.status < 400) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers, body: null };
  }
  if (Number(headers["content-length"] ?? 0) > o.maxBytes) {
    await res.body?.cancel().catch(() => {});
    return { status: res.status, headers, body: null, tooLarge: true };
  }
  if (!res.body) return { status: res.status, headers, body: new Uint8Array() };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > o.maxBytes) {
      await reader.cancel().catch(() => {});
      return { status: res.status, headers, body: null, tooLarge: true };
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    body.set(c, off);
    off += c.length;
  }
  return { status: res.status, headers, body };
};

// ───────────────────────── 下载并落盘 ─────────────────────────

export interface FetchPublicOptions {
  /** data_dir/out-images */
  dir: string;
  maxBytes: number;
  timeoutMs: number;
  proxy?: string;
  resolve?: Resolver;
  direct?: Transport;
  viaProxy?: Transport;
  now?: () => number;
}

export interface SavedImage {
  id: string;
  path: string;
  mime: string;
  ext: string;
  bytes: number;
  finalUrl: string;
}

/** 手动跟随重定向（≤5 跳），每一跳都重新校验 URL 和解析结果 */
const IMAGE_ACCEPT = "image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8";

async function fetchFollowing(rawUrl: string, o: FetchPublicOptions, transport: Transport, proxy?: string, accept = IMAGE_ACCEPT): Promise<{ res: RawResponse; finalUrl: string }> {
  const resolve = o.resolve ?? systemResolver;
  const deadline = (o.now?.() ?? Date.now()) + o.timeoutMs;
  let current = rawUrl;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const { url } = await assertPublicUrl(current, resolve);
    const left = Math.max(1000, deadline - (o.now?.() ?? Date.now()));
    const res = await transport(url, {
      timeoutMs: left,
      maxBytes: o.maxBytes,
      proxy,
      resolve,
      headers: {
        "user-agent": UA,
        accept,
        "accept-encoding": "identity",
        // 不少图床按 Referer 防盗链：带上同源首页作为来源，不泄露任何别的信息
        referer: url.origin + "/",
      },
    });
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers["location"];
      if (!loc) throw new Error(`HTTP ${res.status} 但没有 Location`);
      current = new URL(loc, url).toString();
      continue;
    }
    return { res, finalUrl: url.toString() };
  }
  throw new BlockedError(`重定向超过 ${MAX_REDIRECTS} 次`);
}

/**
 * 通用的「安全抓取公网 URL」：每一跳重定向都重新校验 URL 与解析结果（SSRF 防护，放行 FlClash fake-IP 198.18/15），
 * 直连失败且配置了代理时换代理再试一次（安全拦截不重试）。meow_web_fetch 用。
 */
export async function fetchPublicRaw(
  rawUrl: string,
  o: Omit<FetchPublicOptions, "dir">,
  accept: string,
): Promise<{ res: RawResponse; finalUrl: string }> {
  const opts = { ...o, dir: "" } as FetchPublicOptions;
  const direct = o.direct ?? directTransport;
  const viaProxy = o.viaProxy ?? proxyTransport;
  try {
    return await fetchFollowing(rawUrl, opts, direct, undefined, accept);
  } catch (e) {
    const msg = (e as Error).message;
    if (!o.proxy || e instanceof BlockedError || /内网|回环|保留/.test(msg)) throw e;
    return await fetchFollowing(rawUrl, opts, viaProxy, o.proxy, accept);
  }
}

/** 校验、下载并保存一张公开图片。失败抛带中文原因的错误（给模型看，别泄露内部细节） */
export async function fetchPublicImage(rawUrl: string, o: FetchPublicOptions): Promise<SavedImage> {
  const direct = o.direct ?? directTransport;
  const viaProxy = o.viaProxy ?? proxyTransport;
  let got: { res: RawResponse; finalUrl: string };
  try {
    got = await fetchFollowing(rawUrl, o, direct);
  } catch (e) {
    // 安全拦截不重试；网络类失败且配置了代理时，换代理再试一次
    const msg = (e as Error).message;
    if (!o.proxy || e instanceof BlockedError || /内网|回环|保留/.test(msg)) throw e;
    got = await fetchFollowing(rawUrl, o, viaProxy, o.proxy);
  }
  const { res, finalUrl } = got;
  if (res.tooLarge) throw new Error(`图片超过 ${Math.round(o.maxBytes / 1024 / 1024)}MB，已放弃`);
  if (res.status < 200 || res.status >= 300) throw new Error(`HTTP ${res.status}`);
  const ct = (res.headers["content-type"] ?? "").toLowerCase();
  if (ct && !ct.startsWith("image/") && !ct.startsWith("application/octet-stream") && !ct.startsWith("binary/")) {
    throw new Error(`这个链接不是图片（${ct.split(";")[0]}）`);
  }
  const data = res.body;
  if (!data || !data.length) throw new Error("下载内容为空");
  const kind = sniffImage(data);
  if (!kind) throw new Error("下载内容不是 png/jpeg/gif/webp 图片");
  mkdirSync(o.dir, { recursive: true });
  const id = randomBytes(8).toString("hex");
  const file = path.join(o.dir, `${id}.${kind.ext}`);
  writeFileSync(file, data);
  return { id, path: file, mime: kind.mime, ext: kind.ext, bytes: data.length, finalUrl };
}

// ───────────────────────── 标记：[img:<id>] ─────────────────────────

export const IMG_ID_RE = /^[a-f0-9]{8,32}$/;
const IMG_FILE_RE = /^([a-f0-9]{8,32})\.(png|jpg|gif|webp)$/;

export function imageMarker(id: string): string {
  return `[img:${id}]`;
}

/** 从 AI 回复里拆出 [img:<id>] 标记（必须在 stripMarkdown 之前调用）。返回的 id 去重，但不保证合法/存在 */
export function extractImageMarkers(reply: string): { text: string; imageIds: string[] } {
  const imageIds: string[] = [];
  const text = reply.replace(/\[+\s*img\s*[:：]\s*([^\]\s]*)\s*\]+/gi, (_, id: string) => {
    if (!imageIds.includes(id)) imageIds.push(id);
    return "";
  });
  let out = text;
  // 模型常写成 **[img:…]**：摘掉标记后别留下空的强调符号
  if (imageIds.length) out = out.replace(/(\*\*|__|\*|`)[ \t]*\1/g, "");
  return { text: out.replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim(), imageIds };
}

/** 把标记 id 解析成 out-images 里的真实文件；id 必须是纯小写十六进制，文件必须真的在该目录内（防路径穿越/符号链接） */
export function resolveOutImage(id: string, dir: string): string | null {
  if (!IMG_ID_RE.test(id)) return null;
  let root: string;
  try {
    root = realpathSync(dir);
  } catch {
    return null;
  }
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return null;
  }
  const name = names.find((n) => IMG_FILE_RE.exec(n)?.[1] === id);
  if (!name) return null;
  try {
    const real = realpathSync(path.join(root, name));
    return path.dirname(real) === root ? real : null;
  } catch {
    return null;
  }
}
