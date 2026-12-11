import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { cleanupImages } from "../src/ai/images";
import {
  assertPublicUrl,
  BlockedError,
  extractImageMarkers,
  fetchPublicImage,
  guardedLookup,
  imageMarker,
  isBlockedIp,
  MAX_REDIRECTS,
  OUT_IMAGES_DIRNAME,
  resolveOutImage,
  type FetchPublicOptions,
  type RawResponse,
  type Resolver,
  type Transport,
} from "../src/ai/outimages";
import { stripMarkdown } from "../src/ai/prompt";
import { findTool } from "../src/yomi/tools";
import { testConfig } from "./helpers";

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 1, 2]);

const tmp = () => mkdtempSync(path.join(tmpdir(), "meow-out-"));

/** 假 DNS：host → 地址；没列出的域名解析成公网 93.184.216.34 */
function dnsMap(map: Record<string, string[]> = {}): Resolver {
  return async (host) => {
    if (map[host]) return map[host];
    if (host === "nxdomain.example") throw new Error("ENOTFOUND");
    return ["93.184.216.34"];
  };
}

function transportOf(routes: Record<string, Partial<RawResponse> | Error>, seen: { url: string; headers: Record<string, string>; proxy?: string }[] = []): Transport {
  return async (url, o) => {
    seen.push({ url: url.toString(), headers: o.headers, proxy: o.proxy });
    const r = routes[url.toString()];
    if (!r) throw new Error("connect failed");
    if (r instanceof Error) throw r;
    return { status: 200, headers: { "content-type": "image/png" }, body: PNG, ...r } as RawResponse;
  };
}

function opts(over: Partial<FetchPublicOptions> = {}): FetchPublicOptions {
  return { dir: path.join(tmp(), OUT_IMAGES_DIRNAME), maxBytes: 1024, timeoutMs: 1000, resolve: dnsMap(), ...over };
}

describe("isBlockedIp", () => {
  const blocked = [
    "127.0.0.1", "127.255.255.254", "10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.255", "192.168.0.1", "192.168.255.255",
    "169.254.169.254", "169.254.0.1", "0.0.0.0", "0.1.2.3", "100.64.0.1", "100.127.255.255", "224.0.0.1", "255.255.255.255", "240.0.0.1",
    "::", "::1", "fc00::1", "fd12:3456::1", "fe80::1", "febf::1", "ff02::1", "::ffff:127.0.0.1", "::ffff:10.1.2.3", "::ffff:7f00:1",
    "::ffff:a9fe:a9fe", "64:ff9b::7f00:1", "2002:7f00:1::1", "2001:db8::1", "[::1]", "not-an-ip", "1.2.3", "999.1.1.1", "::127.0.0.1",
  ];
  const allowed = ["8.8.8.8", "93.184.216.34", "172.15.255.255", "172.32.0.1", "192.167.1.1", "100.63.255.255", "100.128.0.1", "198.18.0.111", "2606:4700:4700::1111", "::ffff:8.8.8.8", "2001:4860:4860::8888"];
  for (const ip of blocked) test(`拦截 ${ip}`, () => expect(isBlockedIp(ip)).toBe(true));
  for (const ip of allowed) test(`放行 ${ip}`, () => expect(isBlockedIp(ip)).toBe(false));
});

describe("assertPublicUrl", () => {
  const bad: [string, RegExp][] = [
    ["ftp://example.com/a.png", /http\/https/],
    ["file:///etc/passwd", /http\/https/],
    ["gopher://example.com/", /http\/https/],
    ["data:image/png;base64,AAAA", /http\/https/],
    ["javascript:alert(1)", /http\/https/],
    ["not a url", /有效/],
    ["http://user:pw@example.com/a.png", /账号密码/],
    ["http://localhost/a.png", /本机|内网/],
    ["http://foo.localhost/a.png", /本机|内网/],
    ["http://printer.local/a.png", /本机|内网/],
    ["http://svc.internal/a.png", /本机|内网/],
    ["http://intranet/a.png", /单标签/],
    ["http://127.0.0.1:6041/status", /内网|回环/],
    ["http://127.1/", /内网|回环/], // WHATWG URL 会规范化成 127.0.0.1
    ["http://0x7f.0.0.1/", /内网|回环/],
    ["http://2130706433/", /内网|回环/], // 十进制整数形式的 127.0.0.1
    ["http://0177.0.0.1/", /内网|回环/],
    ["http://[::1]/", /内网|回环/],
    ["http://[::ffff:127.0.0.1]/", /内网|回环/],
    ["http://[fe80::1]/", /内网|回环/],
    ["http://10.0.0.5/a.png", /内网|回环/],
    ["http://172.20.1.1/a.png", /内网|回环/],
    ["http://192.168.1.1/a.png", /内网|回环/],
    ["http://169.254.169.254/latest/meta-data/", /内网|回环/],
    ["http://0.0.0.0/", /内网|回环/],
  ];
  for (const [u, re] of bad) test(`拒绝 ${u}`, async () => {
    const p = assertPublicUrl(u, dnsMap());
    await expect(p).rejects.toThrow(re);
    await expect(assertPublicUrl(u, dnsMap())).rejects.toBeInstanceOf(BlockedError);
  });
  test("域名解析到内网 → 拦截；解析到混合地址（有一个内网）也拦截", async () => {
    await expect(assertPublicUrl("https://evil.example.com/a.png", dnsMap({ "evil.example.com": ["127.0.0.1"] }))).rejects.toThrow(/内网/);
    await expect(assertPublicUrl("https://mix.example.com/a.png", dnsMap({ "mix.example.com": ["8.8.8.8", "10.0.0.1"] }))).rejects.toThrow(/内网/);
    await expect(assertPublicUrl("https://v6.example.com/a.png", dnsMap({ "v6.example.com": ["::1"] }))).rejects.toThrow(/内网/);
  });
  test("解析失败 → 普通错误（不是安全拦截）", async () => {
    const e = await assertPublicUrl("https://nxdomain.example/a.png", dnsMap()).catch((x) => x);
    expect(e.message).toContain("解析失败");
    expect(e).not.toBeInstanceOf(BlockedError);
  });
  test("公网域名 / 公网 IP 通过", async () => {
    expect((await assertPublicUrl("https://example.com/a.png?x=1", dnsMap())).addresses).toEqual(["93.184.216.34"]);
    expect((await assertPublicUrl("http://8.8.8.8:8080/a.png", dnsMap())).url.port).toBe("8080");
    expect((await assertPublicUrl("https://[2606:4700:4700::1111]/a.png", dnsMap())).addresses).toEqual(["2606:4700:4700::1111"]);
  });
});

describe("guardedLookup（连接时再校验，防 DNS rebinding）", () => {
  const call = (resolve: Resolver, all = true) =>
    new Promise<{ err: Error | null; res: any }>((ok) => guardedLookup(resolve)("x.example.com", all ? { all: true } : {}, (err: any, res: any, fam: any) => ok({ err, res: all ? res : [res, fam] })));
  test("公网地址放行（all 与单地址两种回调形式）", async () => {
    expect((await call(async () => ["93.184.216.34"])).res).toEqual([{ address: "93.184.216.34", family: 4 }]);
    expect((await call(async () => ["93.184.216.34"], false)).res).toEqual(["93.184.216.34", 4]);
  });
  test("解析到内网 → 报错", async () => {
    expect((await call(async () => ["127.0.0.1"])).err?.message).toContain("内网");
    expect((await call(async () => ["8.8.8.8", "192.168.0.9"])).err?.message).toContain("内网");
  });
  test("解析失败 / 空结果 → 报错", async () => {
    expect((await call(async () => { throw new Error("ENOTFOUND"); })).err?.message).toBe("ENOTFOUND");
    expect((await call(async () => [])).err).toBeTruthy();
  });
});

describe("fetchPublicImage", () => {
  test("成功：保存到 out-images/<16位hex>.<ext>，按文件头定扩展名（不信 URL 后缀）", async () => {
    const seen: any[] = [];
    const o = opts({ direct: transportOf({ "https://img.example.com/a.jpg": { body: PNG } }, seen) });
    const s = await fetchPublicImage("https://img.example.com/a.jpg", o);
    expect(s.id).toMatch(/^[a-f0-9]{16}$/);
    expect(s.ext).toBe("png");
    expect(s.mime).toBe("image/png");
    expect(path.dirname(s.path)).toBe(o.dir);
    expect(path.basename(s.path)).toBe(`${s.id}.png`);
    expect(readdirSync(o.dir)).toEqual([`${s.id}.png`]);
    expect(seen[0].headers.referer).toBe("https://img.example.com/");
    expect(seen[0].headers["accept-encoding"]).toBe("identity");
  });
  test("每次保存 id 都不同", async () => {
    const o = opts({ direct: transportOf({ "https://a.example.com/x": { body: JPG, headers: { "content-type": "image/jpeg" } } }) });
    const a = await fetchPublicImage("https://a.example.com/x", o);
    const b = await fetchPublicImage("https://a.example.com/x", o);
    expect(a.id).not.toBe(b.id);
    expect(a.ext).toBe("jpg");
  });
  test("私网/回环/非 http：不发请求就拒绝", async () => {
    const seen: any[] = [];
    const o = opts({ direct: transportOf({}, seen) });
    for (const u of ["http://127.0.0.1/a.png", "http://localhost/a.png", "http://10.1.1.1/a.png", "file:///etc/passwd", "ftp://x.example.com/a.png", "http://[::1]/a.png"]) {
      await expect(fetchPublicImage(u, o)).rejects.toBeInstanceOf(BlockedError);
    }
    expect(seen).toHaveLength(0);
    expect(existsSync(o.dir)).toBe(false);
  });
  test("域名解析到内网：拒绝", async () => {
    const o = opts({ resolve: dnsMap({ "evil.example.com": ["169.254.169.254"] }), direct: transportOf({}) });
    await expect(fetchPublicImage("https://evil.example.com/a.png", o)).rejects.toBeInstanceOf(BlockedError);
  });
  test("跟随重定向（含相对路径），每一跳都发出请求", async () => {
    const seen: any[] = [];
    const o = opts({
      direct: transportOf(
        {
          "https://a.example.com/r1": { status: 302, headers: { location: "/r2" }, body: null },
          "https://a.example.com/r2": { status: 301, headers: { location: "https://cdn.example.com/final.png" }, body: null },
          "https://cdn.example.com/final.png": { body: PNG },
        },
        seen,
      ),
    });
    const s = await fetchPublicImage("https://a.example.com/r1", o);
    expect(s.finalUrl).toBe("https://cdn.example.com/final.png");
    expect(seen.map((x) => x.url)).toEqual(["https://a.example.com/r1", "https://a.example.com/r2", "https://cdn.example.com/final.png"]);
    expect(seen[2].headers.referer).toBe("https://cdn.example.com/"); // 每一跳 Referer 跟着换，不泄露上一跳
  });
  for (const target of ["http://127.0.0.1:6041/status", "http://169.254.169.254/latest/meta-data/", "http://localhost/x", "file:///etc/passwd", "http://[::1]/", "//192.168.1.1/x"]) {
    test(`重定向到 ${target} → 拦截，且没有向目标发请求`, async () => {
      const seen: any[] = [];
      const o = opts({ direct: transportOf({ "https://a.example.com/r": { status: 302, headers: { location: target }, body: null } }, seen) });
      await expect(fetchPublicImage("https://a.example.com/r", o)).rejects.toBeInstanceOf(BlockedError);
      expect(seen.map((x) => x.url)).toEqual(["https://a.example.com/r"]);
    });
  }
  test("重定向到解析为内网的域名 → 拦截", async () => {
    const o = opts({
      resolve: dnsMap({ "rebind.example.com": ["10.0.0.8"] }),
      direct: transportOf({ "https://a.example.com/r": { status: 302, headers: { location: "https://rebind.example.com/x.png" }, body: null } }),
    });
    await expect(fetchPublicImage("https://a.example.com/r", o)).rejects.toThrow(/内网/);
  });
  test(`重定向超过 ${MAX_REDIRECTS} 次 → 放弃`, async () => {
    const routes: Record<string, Partial<RawResponse>> = {};
    for (let i = 0; i < 20; i++) routes[`https://loop.example.com/${i}`] = { status: 302, headers: { location: `/${i + 1}` }, body: null };
    const seen: any[] = [];
    await expect(fetchPublicImage("https://loop.example.com/0", opts({ direct: transportOf(routes, seen) }))).rejects.toThrow(/重定向超过/);
    expect(seen).toHaveLength(MAX_REDIRECTS + 1);
  });
  test("恰好 5 次重定向可以通过", async () => {
    const routes: Record<string, Partial<RawResponse>> = {};
    for (let i = 0; i < 5; i++) routes[`https://hop.example.com/${i}`] = { status: 302, headers: { location: `/${i + 1}` }, body: null };
    routes["https://hop.example.com/5"] = { body: PNG };
    expect((await fetchPublicImage("https://hop.example.com/0", opts({ direct: transportOf(routes) }))).ext).toBe("png");
  });
  test("3xx 没有 Location → 报错", async () => {
    await expect(fetchPublicImage("https://a.example.com/r", opts({ direct: transportOf({ "https://a.example.com/r": { status: 302, headers: {}, body: null } }) }))).rejects.toThrow(/Location/);
  });
  test("太大 / HTTP 错误 / 不是图片 / 文件头不对 / 空内容", async () => {
    const d = (r: Partial<RawResponse>) => opts({ direct: transportOf({ "https://a.example.com/x": r }) });
    await expect(fetchPublicImage("https://a.example.com/x", d({ tooLarge: true, body: null }))).rejects.toThrow(/超过/);
    await expect(fetchPublicImage("https://a.example.com/x", d({ status: 404, body: new Uint8Array() }))).rejects.toThrow("HTTP 404");
    await expect(fetchPublicImage("https://a.example.com/x", d({ headers: { "content-type": "text/html; charset=utf-8" }, body: new TextEncoder().encode("<html>") }))).rejects.toThrow(/不是图片/);
    await expect(fetchPublicImage("https://a.example.com/x", d({ headers: { "content-type": "image/png" }, body: new TextEncoder().encode("<html>nope</html>") }))).rejects.toThrow(/不是 png/);
    await expect(fetchPublicImage("https://a.example.com/x", d({ body: new Uint8Array() }))).rejects.toThrow(/为空/);
    await expect(fetchPublicImage("https://a.example.com/x", d({ headers: { "content-type": "image/svg+xml" }, body: new TextEncoder().encode("<svg/>") }))).rejects.toThrow(/不是 png/);
  });
  test("失败时不落盘", async () => {
    const o = opts({ direct: transportOf({ "https://a.example.com/x": { body: new TextEncoder().encode("hello") } }) });
    await expect(fetchPublicImage("https://a.example.com/x", o)).rejects.toThrow();
    expect(existsSync(o.dir) ? readdirSync(o.dir) : []).toEqual([]);
  });
  test("application/octet-stream 和缺少 content-type 的图片也能收", async () => {
    expect((await fetchPublicImage("https://a.example.com/x", opts({ direct: transportOf({ "https://a.example.com/x": { headers: { "content-type": "application/octet-stream" } } }) }))).ext).toBe("png");
    expect((await fetchPublicImage("https://a.example.com/x", opts({ direct: transportOf({ "https://a.example.com/x": { headers: {} } }) }))).ext).toBe("png");
  });
  test("网络失败且配了代理 → 用代理重试；没配代理 → 直接报错", async () => {
    const seen: any[] = [];
    const direct = transportOf({ "https://a.example.com/x": new Error("connect failed") }, seen);
    const viaProxy = transportOf({ "https://a.example.com/x": { body: JPG, headers: { "content-type": "image/jpeg" } } }, seen);
    const s = await fetchPublicImage("https://a.example.com/x", opts({ direct, viaProxy, proxy: "http://127.0.0.1:7890" }));
    expect(s.ext).toBe("jpg");
    expect(seen.map((x) => x.proxy)).toEqual([undefined, "http://127.0.0.1:7890"]);
    await expect(fetchPublicImage("https://a.example.com/x", opts({ direct }))).rejects.toThrow("connect failed");
  });
  test("安全拦截不会走代理重试", async () => {
    const seen: any[] = [];
    const viaProxy = transportOf({ "http://127.0.0.1/x": { body: PNG } }, seen);
    await expect(fetchPublicImage("http://127.0.0.1/x", opts({ direct: transportOf({}), viaProxy, proxy: "http://127.0.0.1:7890" }))).rejects.toBeInstanceOf(BlockedError);
    expect(seen).toHaveLength(0);
    // 重定向到内网同理
    const direct = transportOf({ "https://a.example.com/r": { status: 302, headers: { location: "http://10.0.0.1/x" }, body: null } });
    await expect(fetchPublicImage("https://a.example.com/r", opts({ direct, viaProxy, proxy: "http://127.0.0.1:7890" }))).rejects.toBeInstanceOf(BlockedError);
    expect(seen).toHaveLength(0);
  });
});

describe("真实传输层（本机回环服务器，必须被拦截）", () => {
  const hits: string[] = [];
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => (hits.push(req.url), new Response(PNG, { headers: { "content-type": "image/png" } })) });
  afterAll(() => server.stop(true));
  test("直接访问回环地址：被拦截，服务器没收到请求", async () => {
    const o = { dir: path.join(tmp(), "o"), maxBytes: 1024, timeoutMs: 2000 };
    await expect(fetchPublicImage(`http://127.0.0.1:${server.port}/a.png`, o)).rejects.toBeInstanceOf(BlockedError);
    await expect(fetchPublicImage(`http://localhost:${server.port}/a.png`, o)).rejects.toBeInstanceOf(BlockedError);
    expect(hits).toEqual([]);
  });
  test("域名解析到回环（connect 时的 lookup 钩子）：被拦截，服务器没收到请求", async () => {
    // 预检用假 DNS 骗过（解析成公网），连接时的 lookup 钩子用同一个 resolve，所以这里让两次解析不一致来模拟 DNS rebinding
    let n = 0;
    const flip: Resolver = async () => (n++ === 0 ? ["93.184.216.34"] : ["127.0.0.1"]);
    const o = { dir: path.join(tmp(), "o"), maxBytes: 1024, timeoutMs: 2000, resolve: flip };
    await expect(fetchPublicImage(`http://rebind.example.com:${server.port}/a.png`, o)).rejects.toThrow();
    expect(hits).toEqual([]);
    expect(n).toBeGreaterThanOrEqual(2); // 预检一次 + 连接时的 lookup 钩子一次
  });
});

describe("[img:…] 标记", () => {
  test("extractImageMarkers：提取、去重、从文本里去掉", () => {
    const r = extractImageMarkers("这是蒂法\n[img:0123456789abcdef]\n还有一张 [img:fedcba9876543210] 和重复的 [img:0123456789abcdef]");
    expect(r.imageIds).toEqual(["0123456789abcdef", "fedcba9876543210"]);
    expect(r.text).toBe("这是蒂法\n\n还有一张  和重复的");
    expect(r.text).not.toContain("img:");
  });
  test("容忍模型写成 [[img:…]] / 全角冒号 / 大小写 / 多余空格", () => {
    expect(extractImageMarkers("[[img:aabbccdd11223344]]").imageIds).toEqual(["aabbccdd11223344"]);
    expect(extractImageMarkers("[IMG：aabbccdd11223344]").imageIds).toEqual(["aabbccdd11223344"]);
    expect(extractImageMarkers("[ img : aabbccdd11223344 ]").imageIds).toEqual(["aabbccdd11223344"]);
  });
  test("没有标记 → 原样返回；[meme:] 不受影响", () => {
    expect(extractImageMarkers("普通回复 [meme:cry]")).toEqual({ text: "普通回复 [meme:cry]", imageIds: [] });
  });
  test("非法 id 也会被摘出来（交给 resolveOutImage 拒绝）", () => {
    expect(extractImageMarkers("[img:../../etc/passwd]").imageIds).toEqual(["../../etc/passwd"]);
  });
  test("imageMarker 格式；stripMarkdown 不会破坏它（但 router 仍在它之前先摘掉）", () => {
    const m = imageMarker("0123456789abcdef");
    expect(m).toBe("[img:0123456789abcdef]");
    expect(stripMarkdown(m)).toBe(m);
    expect(stripMarkdown(`**看这个** ${m}`)).toBe(`看这个 ${m}`);
  });
});

describe("resolveOutImage（路径穿越防护）", () => {
  const root = tmp();
  const dir = path.join(root, OUT_IMAGES_DIRNAME);
  mkdirSync(dir);
  writeFileSync(path.join(dir, "0123456789abcdef.png"), PNG);
  writeFileSync(path.join(dir, "aaaaaaaaaaaaaaaa.txt"), "x");
  writeFileSync(path.join(root, "secret.png"), PNG);
  writeFileSync(path.join(root, "bbbbbbbbbbbbbbbb.png"), PNG);
  symlinkSync(path.join(root, "bbbbbbbbbbbbbbbb.png"), path.join(dir, "bbbbbbbbbbbbbbbb.png"));
  const real = path.join(realpathSync(dir), "0123456789abcdef.png");
  test("合法 id → out-images 内的真实路径", () => expect(resolveOutImage("0123456789abcdef", dir)).toBe(real));
  test("不存在 / 扩展名不对 → null", () => {
    expect(resolveOutImage("ffffffffffffffff", dir)).toBeNull();
    expect(resolveOutImage("aaaaaaaaaaaaaaaa", dir)).toBeNull();
  });
  test("路径穿越 / 非法字符 / 大写 / 太短 → null", () => {
    for (const id of ["../secret", "../secret.png", "..", ".", "", "/etc/passwd", "0123456789abcdef.png", "0123456789ABCDEF", "abc", "0123456789abcdef/../../secret", "0123456789abcdef\0", "01234567 89abcdef", "*", "0123456789abcdefg"]) {
      expect(resolveOutImage(id, dir)).toBeNull();
    }
  });
  test("符号链接指向目录外 → null", () => expect(resolveOutImage("bbbbbbbbbbbbbbbb", dir)).toBeNull());
  test("目录不存在 → null", () => expect(resolveOutImage("0123456789abcdef", path.join(root, "nope"))).toBeNull());
});

describe("过期清理", () => {
  test("cleanupImages 清掉 out-images 里超过 keep_hours 的文件，保留新的", async () => {
    const o = opts({ direct: transportOf({ "https://a.example.com/x": { body: PNG } }) });
    const old = await fetchPublicImage("https://a.example.com/x", o);
    const fresh = await fetchPublicImage("https://a.example.com/x", o);
    const t = (Date.now() - 7 * 3600 * 1000) / 1000;
    utimesSync(old.path, t, t);
    expect(cleanupImages(o.dir, 6 * 3600 * 1000)).toBe(1);
    expect(existsSync(old.path)).toBe(false);
    expect(existsSync(fresh.path)).toBe(true);
    expect(resolveOutImage(old.id, o.dir)).toBeNull();
    expect(resolveOutImage(fresh.id, o.dir)).not.toBeNull();
  });
});

describe("meow_image_send 工具", () => {
  test("已注册；schema 要求 url；描述要求原样写标记", () => {
    const t = findTool("meow_image_send")!;
    expect(t).toBeTruthy();
    expect((t.schema as any).required).toEqual(["url"]);
    expect(t.desc).toContain("[img:");
    expect(t.desc).toContain("原样");
  });
  test("缺 url / 内网 URL / 非 http → 抛错，且不落盘", async () => {
    const dataDir = tmp();
    const cfg = testConfig({ storage: { data_dir: dataDir } });
    const run = (url: unknown) => findTool("meow_image_send")!.run({ url }, cfg, { sessionId: "s" });
    await expect(run("")).rejects.toThrow("url");
    await expect(run("http://127.0.0.1:6041/status")).rejects.toThrow(/内网|回环/);
    await expect(run("http://localhost:8317/v1/models")).rejects.toThrow(/本机|内网/);
    await expect(run("file:///etc/passwd")).rejects.toThrow(/http/);
    await expect(run("http://169.254.169.254/latest/meta-data/")).rejects.toThrow(/内网|回环/);
    expect(existsSync(path.join(dataDir, OUT_IMAGES_DIRNAME))).toBe(false);
  });
});
