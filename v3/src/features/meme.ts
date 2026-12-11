import { parse, stringify } from "smol-toml";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { sniffImage } from "../ai/images";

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
  /** mtime:size，任意一个变了就重新读（memes.toml 由别的进程——super 通道的 meow_meme_save——原子改写） */
  private loadedKey = "";

  constructor(private configPath: string, private imageDir: string, private rand: () => number = Math.random) {}

  /** 文件变了就重新读（直接编辑 memes.toml 或别的进程保存了新表情包，都不用重启） */
  private refresh() {
    if (!existsSync(this.configPath)) {
      this.memes = [];
      this.loadedKey = "";
      return;
    }
    let key: string;
    try {
      const st = statSync(this.configPath);
      key = `${st.mtimeMs}:${st.size}`;
    } catch {
      return;
    }
    if (key === this.loadedKey) return;
    try {
      const data = parse(readFileSync(this.configPath, "utf8")) as { memes?: Meme[] };
      this.memes = (data.memes ?? []).filter((m) => m && m.id && m.filePath);
      this.loadedKey = key;
    } catch {
      // 读到写了一半 / 手滑改坏的文件：保留上一份可用列表，下次文件变了再试
    }
  }

  all(): Meme[] {
    this.refresh();
    return [...this.memes];
  }

  categories(): string[] {
    return [...new Set(this.all().map((m) => m.category).filter((c): c is string => !!c))];
  }

  /**
   * 按分类 / 关键词 / 名字 / 描述筛选。query 为空或通配（* / all / 全部）时返回全部；
   * 多个词（空格、逗号分隔）任意命中即可，命中词越多越靠前。
   */
  find(query?: string, opts: { aiOnly?: boolean } = {}): Meme[] {
    let list = this.all();
    if (opts.aiOnly) list = list.filter((m) => m.allowAI);
    const terms = queryTerms(query);
    if (!terms.length) return list;
    const scored = list
      .map((m) => ({ m, score: terms.filter((q) => memeMatches(m, q)).length }))
      .filter((x) => x.score > 0);
    scored.sort((a, b) => b.score - a.score);
    return scored.map((x) => x.m);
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

const WILDCARDS = new Set(["*", "all", "list", "全部", "所有"]);

/** 拆查询词；空 / 通配 → []（表示不筛选） */
export function queryTerms(query?: string): string[] {
  const terms = String(query ?? "")
    .toLowerCase()
    .split(/[\s,，、;；/|]+/)
    .filter(Boolean);
  if (!terms.length || terms.some((t) => WILDCARDS.has(t))) return [];
  return [...new Set(terms)];
}

function memeMatches(m: Meme, q: string): boolean {
  return (
    m.category?.toLowerCase() === q ||
    m.name?.toLowerCase().includes(q) ||
    m.id.toLowerCase().includes(q) ||
    !!m.keywords?.some((k) => k.toLowerCase().includes(q)) ||
    !!m.description?.toLowerCase().includes(q)
  );
}

// ───────────────────────── 保存（meow_meme_save，super 通道专用） ─────────────────────────

/** [meme:<id>] 标记和文件名都安全的 id：字母数字下划线连字符 + 中日韩汉字，1~48 个字符 */
export const MEME_ID_RE = /^[a-zA-Z0-9_\u4e00-\u9fff-]{1,48}$/;
export const MEME_MAX_BYTES = 8 * 1024 * 1024;
const MAX_TAGS = 12;
const MAX_TAG_LEN = 20;

/** tags 可以是数组，也可以是逗号/顿号/空格分隔的字符串；去重、截断 */
export function normalizeTags(raw: unknown): string[] {
  const parts = Array.isArray(raw) ? raw.map((x) => String(x)) : typeof raw === "string" ? raw.split(/[,，、;；\n]+/) : [];
  const out: string[] = [];
  for (const p of parts) {
    const t = p.replace(/[\u0000-\u001f\u007f]/g, "").trim().slice(0, MAX_TAG_LEN);
    if (t && !out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
    if (out.length >= MAX_TAGS) break;
  }
  return out;
}

function slugOf(s: string): string {
  return s.replace(/[^a-zA-Z0-9_\u4e00-\u9fff-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 20);
}

export interface SaveMemeInput {
  id?: string;
  name?: string;
  description?: string;
  tags: string[];
  data: Uint8Array;
  overwrite?: boolean;
}

export interface SaveMemeResult {
  meme: Meme;
  overwritten: boolean;
  file: string;
}

function withLock<T>(lockDir: string, fn: () => T): T {
  const start = Date.now();
  for (;;) {
    try {
      mkdirSync(lockDir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      try {
        if (Date.now() - statSync(lockDir).mtimeMs > 10_000) rmSync(lockDir, { recursive: true, force: true });
      } catch {}
      if (Date.now() - start > 5000) throw new Error("表情包库正忙，请稍后再试");
      Bun.sleepSync(25);
    }
  }
  try {
    return fn();
  } finally {
    rmSync(lockDir, { recursive: true, force: true });
  }
}

function atomicWrite(file: string, data: string | Uint8Array) {
  const tmp = `${file}.${process.pid}.${randomBytes(3).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, data, { mode: 0o644 });
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch {}
    throw e;
  }
}

/**
 * 保存一张表情包：图片原子写入 imageDir/<id>.<真实扩展名>，memes.toml 原子更新（新增时追加、保留原有注释和条目；
 * overwrite 时整体重写）。id 严格校验，filePath 永远是 imageDir 下的纯文件名。
 */
export function saveMeme(configPath: string, imageDir: string, input: SaveMemeInput): SaveMemeResult {
  const kind = sniffImage(input.data);
  if (!kind) throw new Error("文件不是 png/jpeg/gif/webp 图片，不能存成表情包");
  if (input.data.length > MEME_MAX_BYTES) throw new Error(`图片太大（上限 ${MEME_MAX_BYTES / 1024 / 1024}MB）`);
  const tags = normalizeTags(input.tags);
  if (!tags.length) throw new Error("需要至少一个 tags（心情/场景关键词，如 无语、笑死、卖萌）");
  const description = String(input.description ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 100);
  const name = String(input.name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, 24) || description.slice(0, 12) || tags[0];

  mkdirSync(path.dirname(configPath), { recursive: true });
  mkdirSync(imageDir, { recursive: true });
  return withLock(`${configPath}.lock`, () => {
    let text = "";
    let memes: Meme[] = [];
    if (existsSync(configPath)) {
      text = readFileSync(configPath, "utf8");
      try {
        memes = ((parse(text) as { memes?: Meme[] }).memes ?? []) as Meme[];
      } catch (e) {
        throw new Error(`memes.toml 解析失败，为避免覆盖已有表情包已中止：${(e as Error).message.slice(0, 80)}`);
      }
    }
    const taken = (id: string) => memes.some((m) => m?.id === id);
    let id = input.id === undefined || String(input.id).trim() === "" ? "" : String(input.id).trim();
    if (id) {
      if (!MEME_ID_RE.test(id)) throw new Error("id 只能含字母、数字、下划线、连字符和汉字（1~48 个字符）");
    } else {
      const base = slugOf(tags[0]) || "meme";
      for (let i = 0; i < 20 && (!id || taken(id)); i++) id = `${base}-${randomBytes(2).toString("hex")}`;
      if (taken(id)) throw new Error("生成 id 失败，请手动指定 id");
    }
    const existing = memes.find((m) => m?.id === id);
    if (existing && !input.overwrite) throw new Error(`id「${id}」已存在；要更新请传 overwrite=true，或换一个 id`);

    const fileName = `${id}.${kind.ext}`;
    const target = path.resolve(imageDir, fileName);
    if (path.dirname(target) !== path.resolve(imageDir)) throw new Error("非法的表情包路径");
    const entry: Meme = { id, name, description, filePath: fileName, keywords: tags, allowAI: true };
    if (existing?.category) entry.category = existing.category;

    atomicWrite(target, input.data);
    try {
      if (existing) {
        const idx = memes.findIndex((m) => m?.id === id);
        memes[idx] = { ...existing, ...entry };
        const rest = parse(text) as Record<string, unknown>;
        atomicWrite(configPath, stringify({ ...rest, memes } as any) + "\n");
      } else {
        const block = stringify({ memes: [entry] } as any);
        atomicWrite(configPath, (text && !text.endsWith("\n") ? text + "\n" : text) + (text.trim() ? "\n" : "") + block + "\n");
      }
    } catch (e) {
      if (!existing) try { unlinkSync(target); } catch {}
      throw e;
    }
    // 覆盖时换了格式（png → gif）：删掉旧文件
    if (existing?.filePath && existing.filePath !== fileName) {
      try {
        const old = path.resolve(imageDir, existing.filePath);
        if (path.dirname(old) === path.resolve(imageDir)) unlinkSync(old);
      } catch {}
    }
    return { meme: entry, overwritten: !!existing, file: target };
  });
}
