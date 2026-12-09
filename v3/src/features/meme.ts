import { parse } from "smol-toml";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** 与 v2 的 memes.toml 格式兼容（[[memes]] id/name/description/filePath/keywords/category/allowAI） */
export interface Meme {
  id: string;
  name: string;
  description: string;
  filePath: string;
  keywords?: string[];
  category?: string;
  allowAI?: boolean;
}

export class MemeStore {
  private memes: Meme[] = [];
  private loadedMtime = 0;

  constructor(private configPath: string, private imageDir: string, private rand: () => number = Math.random) {}

  /** 文件变了就重新读（方便直接编辑 memes.toml，不用重启） */
  private refresh() {
    if (!existsSync(this.configPath)) {
      this.memes = [];
      return;
    }
    const mtime = statSync(this.configPath).mtimeMs;
    if (mtime === this.loadedMtime) return;
    const data = parse(readFileSync(this.configPath, "utf8")) as { memes?: Meme[] };
    this.memes = (data.memes ?? []).filter((m) => m && m.id && m.filePath);
    this.loadedMtime = mtime;
  }

  all(): Meme[] {
    this.refresh();
    return [...this.memes];
  }

  categories(): string[] {
    return [...new Set(this.all().map((m) => m.category).filter((c): c is string => !!c))];
  }

  /** 按分类 / 关键词 / 名字筛选；query 为空时全部 */
  find(query?: string, opts: { aiOnly?: boolean } = {}): Meme[] {
    let list = this.all();
    if (opts.aiOnly) list = list.filter((m) => m.allowAI);
    if (!query) return list;
    const q = query.toLowerCase();
    return list.filter(
      (m) =>
        m.category?.toLowerCase() === q ||
        m.name.toLowerCase().includes(q) ||
        m.keywords?.some((k) => k.toLowerCase().includes(q)) ||
        m.description.toLowerCase().includes(q),
    );
  }

  random(query?: string, opts: { aiOnly?: boolean } = {}): Meme | null {
    const list = this.find(query, opts);
    if (!list.length) return null;
    return list[Math.floor(this.rand() * list.length)];
  }

  byId(id: string): Meme | undefined {
    return this.all().find((m) => m.id === id);
  }

  imagePath(m: Meme): string {
    // 防止 filePath 里带 ../ 跳出图片目录
    const p = path.resolve(this.imageDir, m.filePath);
    if (!p.startsWith(path.resolve(this.imageDir) + path.sep)) throw new Error(`非法的表情包路径: ${m.filePath}`);
    return p;
  }
}
