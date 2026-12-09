import { logger } from "../log";

const log = logger("browser");
let browserPromise: Promise<any> | null = null;
let enabled = true;

export function setBrowserEnabled(v: boolean) {
  enabled = v;
}

/** 懒加载 puppeteer（可选依赖），整个进程共用一个浏览器 */
async function getBrowser(): Promise<any> {
  if (!enabled) throw new Error("浏览器功能已在配置中关闭（features.use_browser = false）");
  if (!browserPromise) {
    browserPromise = (async () => {
      let puppeteer: any;
      try {
        puppeteer = (await import("puppeteer")).default;
      } catch {
        throw new Error("没有安装 puppeteer：在 v3 目录执行 bun install（需要能下载 Chrome）");
      }
      log.info("启动 headless 浏览器");
      return puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-dev-shm-usage"] });
    })().catch((e) => {
      browserPromise = null;
      throw e;
    });
  }
  return browserPromise;
}

export async function withPage<T>(fn: (page: any) => Promise<T>): Promise<T> {
  const browser = await getBrowser();
  const page = await browser.newPage();
  try {
    return await fn(page);
  } finally {
    await page.close().catch(() => {});
  }
}

export async function closeBrowser() {
  if (!browserPromise) return;
  const b = await browserPromise.catch(() => null);
  browserPromise = null;
  await b?.close().catch(() => {});
}
