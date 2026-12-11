import path from "node:path";
import type { AppConfig } from "./config";
import { resolvePath, resolveSocket, superEnabled } from "./config";
import type { ChatAdapter } from "./adapter/types";
import { MilkyAdapter } from "./adapter/milky";
import { CommandRegistry } from "./commands/types";
import { helpCommand } from "./commands/help";
import { busCommand, catCommand, memeCommand, pingCommand, resetCommand, weatherCommand } from "./commands/builtin";
import { MemeStore } from "./features/meme";
import { Router } from "./router/router";
import { renderLinkCard } from "./router/cards";
import { YomiBackend } from "./ai/yomi";
import type { AiBackend } from "./ai/types";
import { setBrowserEnabled } from "./features/browser";
import { ChatHistory } from "./ai/history";
import { cleanupImages, collectTurnImages } from "./ai/images";
import { DEFAULT_FORWARD_LIMITS, ForwardReader } from "./ai/forward";
import { ReactionService, ReactionStore } from "./ai/reaction";
import { OUT_IMAGES_DIRNAME } from "./ai/outimages";
import { IMAGE_REFS_FILE, ImageRefStore } from "./ai/imagerefs";

export function createAdapter(cfg: AppConfig): ChatAdapter {
  // 以后要接 OneBot11 / QQ 官方 API，在这里加分支即可
  switch (cfg.qq.adapter) {
    case "milky":
      return new MilkyAdapter({ baseUrl: cfg.qq.milky.base_url, accessToken: cfg.qq.milky.access_token || undefined });
    default:
      throw new Error(`不支持的 QQ 适配器: ${cfg.qq.adapter}`);
  }
}

export function createAi(cfg: AppConfig): AiBackend | undefined {
  if (!cfg.ai.enabled) return undefined;
  const yomiConfig = resolvePath(cfg.ai.yomi.config, cfg.baseDir);
  const dataDir = path.dirname(yomiConfig);
  return new YomiBackend({
    bin: cfg.ai.yomi.bin.includes("/") ? resolvePath(cfg.ai.yomi.bin, cfg.baseDir) : cfg.ai.yomi.bin,
    config: yomiConfig,
    socket: resolveSocket(cfg.ai.yomi.socket),
    dataDir,
    workDir: path.join(dataDir, "workspace-meowsev"),
    mapFile: path.join(resolvePath(cfg.storage.data_dir, cfg.baseDir), "yomi-sessions.json"),
  });
}

/**
 * 管理员 super 通道的后端：独立的 yomi daemon（ai.super.config / ai.super.socket），会话映射也单独一份
 * （data_dir/yomi-sessions-super.json），与普通通道不共享任何 yomi 会话。没开启时返回 undefined。
 */
export function createSuperAi(cfg: AppConfig): AiBackend | undefined {
  if (!cfg.ai.enabled || !superEnabled(cfg)) return undefined;
  const yomiConfig = resolvePath(cfg.ai.super.config, cfg.baseDir);
  const dataDir = path.dirname(yomiConfig);
  return new YomiBackend({
    bin: cfg.ai.yomi.bin.includes("/") ? resolvePath(cfg.ai.yomi.bin, cfg.baseDir) : cfg.ai.yomi.bin,
    config: yomiConfig,
    socket: resolveSocket(cfg.ai.super.socket),
    dataDir,
    workDir: path.join(dataDir, "workspace-meowsev"),
    mapFile: path.join(resolvePath(cfg.storage.data_dir, cfg.baseDir), "yomi-sessions-super.json"),
  });
}

export function createCommands(memes: () => MemeStore): CommandRegistry {
  return new CommandRegistry()
    .register(helpCommand)
    .register(weatherCommand)
    .register(busCommand)
    .register(catCommand)
    .register(memeCommand(memes))
    .register(pingCommand)
    .register(resetCommand);
}

export function createApp(
  cfg: AppConfig,
  adapter: ChatAdapter = createAdapter(cfg),
  ai: AiBackend | undefined = createAi(cfg),
  superAi: AiBackend | undefined = createSuperAi(cfg),
) {
  setBrowserEnabled(cfg.features.use_browser);
  const dataDir = resolvePath(cfg.storage.data_dir, cfg.baseDir);
  const history = new ChatHistory({
    capacity: cfg.storage.history_capacity,
    logRetentionDays: cfg.storage.log_retention_days,
    dbPath: path.join(dataDir, "meowsev.db"),
  });
  const store = new MemeStore(resolvePath(cfg.features.meme_config, cfg.baseDir), resolvePath(cfg.features.meme_dir, cfg.baseDir));
  const memes = () => store;
  const imgCfg = cfg.ai.images;
  const imageDir = path.join(dataDir, "images");
  const fetchImages = imgCfg.enabled
    ? async (own: string[], quoted: string[], forwarded: string[] = []) => {
        cleanupImages(imageDir, imgCfg.keep_hours * 3600 * 1000);
        return collectTurnImages(own, quoted, {
          dir: imageDir,
          maxBytes: imgCfg.max_mb * 1024 * 1024,
          maxCount: imgCfg.max_per_turn,
          timeoutMs: imgCfg.timeout_secs * 1000,
          proxy: imgCfg.proxy || undefined,
        }, forwarded);
      }
    : undefined;
  // 以图搜图要按编号找回本轮图片：只在开启 meow_reverse_image_search 时登记
  const imageRefs =
    imgCfg.enabled && cfg.search.reverse_image.enabled
      ? new ImageRefStore({ file: path.join(dataDir, IMAGE_REFS_FILE), imageDir, keepMs: imgCfg.keep_hours * 3600 * 1000 })
      : undefined;
  const outImagesDir = path.join(dataDir, OUT_IMAGES_DIRNAME);
  const sweep = () => cleanupImages(outImagesDir, imgCfg.keep_hours * 3600 * 1000);
  sweep();
  setInterval(sweep, 3600 * 1000).unref?.();
  const reaction = cfg.reaction.enabled
    ? new ReactionService({ config: cfg, store: new ReactionStore(history.database, cfg.reaction.window_size), adapter })
    : undefined;
  const fwdCfg = cfg.ai.forward;
  const forwardReader =
    fwdCfg.enabled && adapter.getForwardedMessages
      ? new ForwardReader((id, ms) => adapter.getForwardedMessages!(id, ms), {
          ...DEFAULT_FORWARD_LIMITS,
          maxDepth: fwdCfg.max_depth,
          maxMessages: fwdCfg.max_messages,
          maxChars: fwdCfg.max_chars,
          maxImages: Math.min(fwdCfg.max_images, imgCfg.max_per_turn),
          timeoutMs: fwdCfg.timeout_secs * 1000,
        })
      : undefined;
  const router = new Router({
    config: cfg,
    adapter,
    commands: createCommands(memes),
    ai,
    superAi,
    memes,
    outImagesDir,
    fetchImages,
    imageRefs,
    forwardReader,
    renderCard: (ref) => renderLinkCard(ref, { shotsDir: path.join(dataDir, "shots"), useBrowser: cfg.features.use_browser }),
    history,
    reaction,
  });
  return { adapter, ai, superAi, router, history };
}
