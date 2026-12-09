export type LinkRef =
  | { kind: "bilibili"; id: string; bvid?: string; aid?: string; shortUrl?: string }
  | { kind: "xhh"; id: string; linkId: string };

/** 把小程序卡片 JSON 里的转义还原，方便正则匹配 */
export function unescapeCard(s: string): string {
  return s
    .replace(/\\\//g, "/")
    .replace(/\\u0026/gi, "&")
    .replace(/&amp;/g, "&")
    .replace(/\\u003a/gi, ":")
    .replace(/\\u002f/gi, "/");
}

const BV_RE = /\b(BV[0-9A-Za-z]{10})\b/g;
const AV_RE = /bilibili\.com\/video\/av(\d+)/gi;
const B23_RE = /https?:\/\/(?:b23\.tv|bili2233\.cn)\/[0-9A-Za-z]+/gi;
const XHH_LINK_RE = /xiaoheihe\.cn\/(?:app\/bbs\/link|community\/\d+\/list)\/(\w+)/gi;
const XHH_PARAM_RE = /xiaoheihe\.cn[^\s"']*?[?&]link_id=([0-9A-Za-z]+)/gi;

/** 从文本和卡片 payload 中提取 B 站 / 小黑盒链接（去重，保持出现顺序） */
export function extractLinks(text: string, cardPayloads: string[] = []): LinkRef[] {
  const sources = [text, ...cardPayloads.map(unescapeCard)];
  const seen = new Set<string>();
  const out: LinkRef[] = [];
  const push = (ref: LinkRef) => {
    const key = `${ref.kind}:${ref.id}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(ref);
  };
  for (const src of sources) {
    for (const m of src.matchAll(BV_RE)) push({ kind: "bilibili", id: m[1], bvid: m[1] });
    for (const m of src.matchAll(AV_RE)) push({ kind: "bilibili", id: `av${m[1]}`, aid: m[1] });
    for (const m of src.matchAll(B23_RE)) push({ kind: "bilibili", id: m[0], shortUrl: m[0] });
    for (const m of src.matchAll(XHH_LINK_RE)) push({ kind: "xhh", id: m[1], linkId: m[1] });
    for (const m of src.matchAll(XHH_PARAM_RE)) push({ kind: "xhh", id: m[1], linkId: m[1] });
  }
  // 卡片里经常同时有短链和 BV 号，有 BV 时丢掉重复的短链
  const hasBv = out.some((r) => r.kind === "bilibili" && (r.bvid || r.aid));
  return hasBv ? out.filter((r) => !(r.kind === "bilibili" && r.shortUrl)) : out;
}
