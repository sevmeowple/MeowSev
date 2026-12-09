import { Resvg } from "@resvg/resvg-js";
import { CatService } from "./CatService";

const service = new CatService();

export interface CatResult {
  png: Buffer;
  caption: string;
}

/** 生成某个用户的专属猫猫（同一个 QQ 号永远是同一只），无需浏览器 */
export function renderCat(userId: string, userName: string): CatResult {
  const { svg, traits } = service.generateCat(userId);
  const framed = svg.replace(
    /^<svg([^>]*)>/,
    `<svg$1><rect x="0" y="0" width="400" height="400" rx="32" fill="#FFF9F2"/>`,
  );
  const png = new Resvg(framed, { fitTo: { mode: "width", value: 500 } }).render().asPng();
  const labels = [
    CatService.HEAD_NAMES[traits.headType],
    CatService.EAR_NAMES[traits.earType],
    CatService.EYE_NAMES[traits.eyeType],
    CatService.MOUTH_NAMES[traits.mouthType],
    CatService.BODY_NAMES[traits.bodyType],
    CatService.TAIL_NAMES[traits.tailType],
  ];
  const caption = `🐱 ${userName} 的专属猫猫\n花色：${service.getPaletteName(traits.paletteIndex)} · ${CatService.PATTERN_NAMES[traits.patternType]}\n特征：${labels.join(" / ")}`;
  return { png: Buffer.from(png), caption };
}
