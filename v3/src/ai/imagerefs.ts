// 给每轮下载到 data_dir/images 的用户图片发一个短编号（6 位十六进制），写进 [附带…] 说明里，
// 让模型能对「某一张」图调用 meow_reverse_image_search。
// 安全约束：模型/群友只能拿到编号，拿不到文件路径；编号按会话（群/私聊）隔离登记在 data_dir/image-refs.json，
// 工具进程只接受「本会话登记过 + 文件名合法 + realpath 仍在 images 目录内 + 文件头确实是图片」的文件，杜绝路径穿越和任意读文件。
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { sniffImage } from "./images";

export const IMAGE_REFS_FILE = "image-refs.json";
export const IMAGE_REF_RE = /^[a-f0-9]{6}$/;
const FILE_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** 每个会话最多记多少张（新的挤掉旧的） */
export const IMAGE_REFS_PER_KEY = 30;

export interface ImageRef {
  id: string;
  /** data_dir/images 下的文件名（只存 basename） */
  file: string;
  mime: string;
  /** 登记时间（ms） */
  at: number;
}

export type ImageRefMap = Record<string, ImageRef[]>;

export function readRefs(file: string): ImageRefMap {
  try {
    if (!existsSync(file)) return {};
    const v = JSON.parse(readFileSync(file, "utf8"));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as ImageRefMap) : {};
  } catch {
    return {};
  }
}

function writeRefs(file: string, map: ImageRefMap) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(map), { mode: 0o600 });
  renameSync(tmp, file);
}

export function normalizeRefId(raw: unknown): string {
  return String(raw ?? "").trim().replace(/^[#\[]*(img_in:|图片|编号)?/i, "").replace(/[\]\s]+$/, "").toLowerCase();
}

export interface ImageRefStoreOptions {
  /** data_dir/image-refs.json */
  file: string;
  /** data_dir/images */
  imageDir: string;
  /** 登记保留多久（与临时图片保留时间一致） */
  keepMs: number;
  now?: () => number;
}

export class ImageRefStore {
  constructor(private o: ImageRefStoreOptions) {}

  private now() {
    return this.o.now?.() ?? Date.now();
  }

  /** 登记一批本轮图片，返回与入参一一对应的编号（不在 images 目录里的文件不登记，对应位置为 ""） */
  register(key: string, images: { path: string; mime: string }[]): string[] {
    if (!images.length) return [];
    const now = this.now();
    const map = prune(readRefs(this.o.file), now, this.o.keepMs);
    const used = new Set(Object.values(map).flatMap((l) => l.map((r) => r.id)));
    const list = map[key] ?? [];
    const root = path.resolve(this.o.imageDir);
    const ids = images.map((img) => {
      const abs = path.resolve(img.path);
      const name = path.basename(abs);
      if (path.dirname(abs) !== root || !FILE_NAME_RE.test(name)) return "";
      const existing = list.find((r) => r.file === name);
      if (existing) return existing.id;
      let id = "";
      for (let i = 0; i < 20 && (!id || used.has(id)); i++) id = randomBytes(3).toString("hex");
      used.add(id);
      list.push({ id, file: name, mime: img.mime, at: now });
      return id;
    });
    if (!ids.some(Boolean)) return ids;
    map[key] = list.slice(-IMAGE_REFS_PER_KEY);
    writeRefs(this.o.file, map);
    return ids;
  }
}

function prune(map: ImageRefMap, now: number, keepMs: number): ImageRefMap {
  const out: ImageRefMap = {};
  for (const [k, list] of Object.entries(map)) {
    if (!Array.isArray(list)) continue;
    const kept = list.filter((r) => r && IMAGE_REF_RE.test(String(r.id)) && typeof r.file === "string" && now - Number(r.at) <= keepMs);
    if (kept.length) out[k] = kept;
  }
  return out;
}

export interface ResolvedImage {
  id: string;
  path: string;
  mime: string;
  data: Uint8Array;
}

export interface ResolveOptions {
  file: string;
  imageDir: string;
  key: string;
  /** 不传 = 本会话最近登记的一张 */
  id?: string;
  keepMs: number;
  now?: number;
  maxBytes?: number;
}

/** 工具进程用：把编号解析成已验证的本地图片。失败时抛出给模型看的中文错误 */
export function resolveImageRef(o: ResolveOptions): ResolvedImage {
  const want = o.id === undefined || o.id === null || String(o.id).trim() === "" ? "" : normalizeRefId(o.id);
  if (want && !IMAGE_REF_RE.test(want)) throw new Error(`图片编号「${String(o.id).slice(0, 20)}」格式不对，应为 [附带…] 说明里给出的 6 位编号`);
  const list = (readRefs(o.file)[o.key] ?? []).filter((r) => r && IMAGE_REF_RE.test(String(r.id)));
  if (!list.length) throw new Error("当前会话最近没有可用的图片（只能搜群友这几小时内发给你的图）");
  const ref = want ? list.find((r) => r.id === want) : list[list.length - 1];
  if (!ref) throw new Error(`当前会话里找不到编号为 ${want} 的图片`);
  const now = o.now ?? Date.now();
  if (now - Number(ref.at) > o.keepMs) throw new Error("这张图片已经过期被清理了，让对方再发一次");
  if (typeof ref.file !== "string" || !FILE_NAME_RE.test(ref.file)) throw new Error("图片登记信息无效");
  let root: string;
  let real: string;
  try {
    root = realpathSync(o.imageDir);
    real = realpathSync(path.join(root, ref.file));
  } catch {
    throw new Error("这张图片已经过期被清理了，让对方再发一次");
  }
  if (path.dirname(real) !== root) throw new Error("图片登记信息无效");
  const st = statSync(real);
  if (!st.isFile()) throw new Error("图片登记信息无效");
  if (o.maxBytes && st.size > o.maxBytes) throw new Error("图片太大，无法用于以图搜图");
  const data = new Uint8Array(readFileSync(real));
  const kind = sniffImage(data);
  if (!kind) throw new Error("文件不是 png/jpeg/gif/webp 图片");
  return { id: ref.id, path: real, mime: kind.mime, data };
}
