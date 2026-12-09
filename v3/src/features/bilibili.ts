// B 站视频卡片：解析 BV/av/b23 短链 → 调公开 view 接口 → 封面 + 标题/UP/数据
// v2 的卡片插件会下载整段视频（依赖 ffmpeg），v1 先只做信息卡片

const UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";

type Fetch = typeof fetch;

export interface BiliVideo {
  bvid: string;
  aid: number;
  title: string;
  pic: string;
  desc: string;
  owner: string;
  pubdate: number;
  duration: number;
  stat: { view: number; danmaku: number; like: number; coin: number; favorite: number; reply: number; share: number };
}

let buvid3: { value: string; expires: number } | null = null;

async function getBuvid3(fetchImpl: Fetch): Promise<string> {
  if (buvid3 && buvid3.expires > Date.now()) return buvid3.value;
  const res = await fetchImpl("https://api.bilibili.com/x/frontend/finger/spi", {
    headers: { "User-Agent": UA },
    signal: AbortSignal.timeout(8000),
  });
  const j = (await res.json()) as any;
  const v = j?.data?.b_3;
  if (!v) throw new Error("获取 buvid3 失败");
  buvid3 = { value: v, expires: Date.now() + 6 * 3600_000 };
  return v;
}

/** b23.tv 短链 → BV 号 */
export async function resolveShortUrl(url: string, fetchImpl: Fetch = fetch): Promise<string | null> {
  const res = await fetchImpl(url, { redirect: "manual", headers: { "User-Agent": UA }, signal: AbortSignal.timeout(8000) });
  const loc = res.headers.get("location") ?? "";
  const m = loc.match(/BV[0-9A-Za-z]{10}/) ?? (res.url ?? "").match(/BV[0-9A-Za-z]{10}/);
  if (m) return m[0];
  const av = loc.match(/\/video\/av(\d+)/);
  return av ? `av${av[1]}` : null;
}

export async function getVideo(idOrBv: string, fetchImpl: Fetch = fetch): Promise<BiliVideo | null> {
  const q = /^av\d+$/i.test(idOrBv) ? `aid=${idOrBv.slice(2)}` : `bvid=${idOrBv}`;
  const cookie = `buvid3=${await getBuvid3(fetchImpl)}`;
  const res = await fetchImpl(`https://api.bilibili.com/x/web-interface/view?${q}`, {
    headers: { "User-Agent": UA, Referer: "https://www.bilibili.com/", Cookie: cookie },
    signal: AbortSignal.timeout(10000),
  });
  const text = await res.text();
  let j: any;
  try {
    j = JSON.parse(text);
  } catch {
    throw new Error(`B 站接口返回了非 JSON（HTTP ${res.status}），可能被风控`);
  }
  if (j.code !== 0) {
    if (j.code === -404 || j.code === 62002) return null;
    throw new Error(`B 站接口错误 ${j.code}: ${j.message}`);
  }
  const d = j.data;
  return {
    bvid: d.bvid,
    aid: d.aid,
    title: d.title,
    pic: String(d.pic).replace(/^http:/, "https:"),
    desc: d.desc ?? "",
    owner: d.owner?.name ?? "未知",
    pubdate: d.pubdate,
    duration: d.duration,
    stat: d.stat,
  };
}

export function formatCount(n: number): string {
  if (n >= 1e8) return `${(n / 1e8).toFixed(1)}亿`;
  if (n >= 1e4) return `${(n / 1e4).toFixed(1)}万`;
  return String(n);
}

export function formatDuration(sec: number): string {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const mm = String(m).padStart(h ? 2 : 1, "0");
  return h ? `${h}:${mm}:${String(s).padStart(2, "0")}` : `${mm}:${String(s).padStart(2, "0")}`;
}

export function formatVideoCard(v: BiliVideo): string {
  const date = new Date(v.pubdate * 1000).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai" });
  const desc = v.desc.trim().replace(/\s+/g, " ");
  return [
    `📺 ${v.title}`,
    `UP：${v.owner} · ${formatDuration(v.duration)} · ${date}`,
    `▶ ${formatCount(v.stat.view)}  💬 ${formatCount(v.stat.danmaku)}  👍 ${formatCount(v.stat.like)}  🪙 ${formatCount(v.stat.coin)}  ⭐ ${formatCount(v.stat.favorite)}`,
    desc && desc !== "-" ? `简介：${desc.length > 80 ? desc.slice(0, 80) + "…" : desc}` : "",
    `https://www.bilibili.com/video/${v.bvid}`,
  ]
    .filter(Boolean)
    .join("\n");
}

export async function downloadImage(url: string, fetchImpl: Fetch = fetch, referer = "https://www.bilibili.com/"): Promise<Buffer | null> {
  try {
    const res = await fetchImpl(url, { headers: { "User-Agent": UA, Referer: referer }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) return null;
    return Buffer.from(await res.arrayBuffer());
  } catch {
    return null;
  }
}
