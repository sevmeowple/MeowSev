// 小黑盒帖子卡片：移植自 v2 Server/src/service/XhhService.ts
// 小黑盒接口要签名参数，所以和 v2 一样借助 headless 浏览器（puppeteer）。
// v2 依赖的 public/templates/xhh_template.html 不在仓库里，这里内置了一个简单模板。
import path from "node:path";
import { mkdirSync } from "node:fs";
import { withPage } from "./browser";
import { logger } from "../log";

const log = logger("xhh");

export interface XhhPost {
  linkId: string;
  title: string;
  author: string;
  text: string;
  images: string[];
  click: number;
  comments: number;
  awards: number;
  favour: number;
  ipLocation: string;
  createdAt: number;
}

/**
 * 直接在浏览器里打开帖子页，截获页面自己发出的 /bbs/app/link/tree 响应。
 * （v2 是抓一次签名参数再复用；签名里有 nonce/_time，换成「每帖开一次页面」更稳。）
 */
async function fetchLinkTree(linkId: string): Promise<any> {
  return withPage(async (page) => {
    const respPromise = page.waitForResponse(
      (r: any) => r.url().includes("/bbs/app/link/tree") && r.request().method() === "GET",
      { timeout: 20000 },
    );
    await page.goto(`https://www.xiaoheihe.cn/app/bbs/link/${encodeURIComponent(linkId)}`, {
      waitUntil: "domcontentloaded",
      timeout: 20000,
    });
    const resp = await respPromise;
    return JSON.parse(await resp.text());
  });
}

/** 解析帖子正文：text 字段是 JSON 数组（text/img/html 混排） */
export function parseXhhContent(textJson: string): { text: string; images: string[] } {
  const images: string[] = [];
  const parts: string[] = [];
  let items: any[] = [];
  try {
    items = JSON.parse(textJson);
  } catch {
    return { text: String(textJson ?? ""), images };
  }
  for (const it of items) {
    if (it?.type === "img" && it.url) images.push(it.url);
    else if (it?.type === "text" && it.text) parts.push(it.text);
    else if (it?.type === "html" && it.text) {
      for (const m of String(it.text).matchAll(/<img[^>]*(?:data-original|src)=["']([^"']+)["']/gi)) images.push(m[1]);
      parts.push(String(it.text).replace(/<br\s*\/?>/gi, "\n").replace(/<[^>]+>/g, "").replace(/&nbsp;/g, " "));
    }
  }
  return { text: parts.join("\n").replace(/\n{3,}/g, "\n\n").trim(), images };
}

export async function getXhhPost(linkId: string): Promise<XhhPost | null> {
  if (!/^\w{1,32}$/.test(linkId)) return null;
  const j = await fetchLinkTree(linkId);
  if (j?.status === "show_captcha") throw new Error("小黑盒要求验证码（当前网络被风控），稍后再试");
  if (j?.status !== "ok") throw new Error(`小黑盒接口返回 ${j?.status ?? "?"}: ${j?.msg ?? ""}`);
  const link = j.result?.link;
  if (!link) return null;
  const { text, images } = parseXhhContent(link.text);
  log.info(`获取帖子 ${linkId}：${link.title}`);
  return {
    linkId,
    title: link.title ?? "无标题",
    author: link.user?.username ?? "未知用户",
    text,
    images,
    click: link.click ?? 0,
    comments: link.comment_num ?? 0,
    awards: link.link_award_num ?? 0,
    favour: link.favour_count ?? 0,
    ipLocation: link.ip_location ?? "",
    createdAt: Number(link.create_at ?? 0),
  };
}

export function formatXhhCard(p: XhhPost): string {
  const body = p.text.length > 200 ? p.text.slice(0, 200) + "…" : p.text;
  const date = p.createdAt ? new Date(p.createdAt * 1000).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" }) : "";
  return [
    `🎮 小黑盒｜${p.title}`,
    `作者：${p.author}${p.ipLocation ? ` · ${p.ipLocation}` : ""}${date ? ` · ${date}` : ""}`,
    `👀 ${p.click}  💬 ${p.comments}  👍 ${p.favour}`,
    body,
    `https://www.xiaoheihe.cn/app/bbs/link/${p.linkId}`,
  ]
    .filter(Boolean)
    .join("\n");
}

function escapeHtml(s: string) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
}

/** 把帖子渲染成长图（与 v2 一样走浏览器截图） */
export async function renderXhhImage(p: XhhPost, outDir: string): Promise<string> {
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `xhh_${p.linkId}_${Date.now()}.png`);
  const imgs = p.images
    .slice(0, 9)
    .map((u) => `<img src="${escapeHtml(u)}" referrerpolicy="no-referrer"/>`)
    .join("");
  const html = `<!doctype html><html><head><meta charset="utf-8"><style>
    body{margin:0;background:#f4f5f7;font-family:-apple-system,"PingFang SC","Hiragino Sans GB","Microsoft YaHei",sans-serif}
    .card{width:720px;margin:24px auto;background:#fff;border-radius:16px;padding:28px;box-shadow:0 2px 12px rgba(0,0,0,.06)}
    .brand{color:#14191e;font-weight:700;font-size:14px;opacity:.6}
    h1{font-size:26px;margin:10px 0 6px;color:#14191e}
    .meta{color:#8c9196;font-size:14px;margin-bottom:16px}
    .text{white-space:pre-wrap;font-size:17px;line-height:1.7;color:#22272c}
    .imgs img{width:100%;border-radius:10px;margin-top:12px;display:block}
    .stat{margin-top:18px;color:#8c9196;font-size:14px}
  </style></head><body><div class="card">
    <div class="brand">小黑盒</div><h1>${escapeHtml(p.title)}</h1>
    <div class="meta">${escapeHtml(p.author)}${p.ipLocation ? " · " + escapeHtml(p.ipLocation) : ""}</div>
    <div class="text">${escapeHtml(p.text.slice(0, 3000))}</div>
    <div class="imgs">${imgs}</div>
    <div class="stat">👀 ${p.click} · 💬 ${p.comments} · 👍 ${p.favour}</div>
  </div></body></html>`;
  await withPage(async (page) => {
    await page.setViewport({ width: 800, height: 600, deviceScaleFactor: 2 });
    await page.setContent(html, { waitUntil: "networkidle0", timeout: 30000 });
    await page.screenshot({ path: file, fullPage: true, type: "png" });
  });
  return file;
}
