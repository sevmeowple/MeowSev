import path from "node:path";
import type { OutSegment } from "../adapter/types";
import type { LinkRef } from "./links";
import { downloadImage, formatVideoCard, getVideo, resolveShortUrl } from "../features/bilibili";
import { formatXhhCard, getXhhPost, renderXhhImage } from "../features/xhh";
import { logger } from "../log";

const log = logger("cards");

export interface CardDeps {
  shotsDir: string;
  useBrowser: boolean;
}

/** 链接 → 卡片消息段；失败或不存在时返回 null（静默，不打扰群聊） */
export async function renderLinkCard(ref: LinkRef, deps: CardDeps): Promise<OutSegment[] | null> {
  try {
    if (ref.kind === "bilibili") {
      const id = ref.bvid ?? (ref.aid ? `av${ref.aid}` : ref.shortUrl ? await resolveShortUrl(ref.shortUrl) : null);
      if (!id) return null;
      const v = await getVideo(id);
      if (!v) return null;
      const cover = await downloadImage(v.pic);
      const segs: OutSegment[] = [];
      if (cover) segs.push({ type: "image", base64: cover.toString("base64"), summary: v.title });
      segs.push({ type: "text", text: formatVideoCard(v) });
      return segs;
    }
    if (ref.kind === "xhh") {
      if (!deps.useBrowser) return null; // 小黑盒接口签名需要浏览器
      const post = await getXhhPost(ref.linkId);
      if (!post) return null;
      try {
        const file = await renderXhhImage(post, path.join(deps.shotsDir, "xhh"));
        return [{ type: "image", file, summary: post.title }];
      } catch (e) {
        log.warn("小黑盒截图失败，退回文字卡片：", (e as Error).message);
        return [{ type: "text", text: formatXhhCard(post) }];
      }
    }
  } catch (e) {
    log.warn(`卡片 ${ref.kind}:${ref.id} 失败：`, (e as Error).message);
  }
  return null;
}
