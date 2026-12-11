# MeowSev v3（yomi 内核版）

保留 MeowSev 原来的人设（喵喵交互协议）和大家常用的功能，AI 部分换成
[yomi](https://github.com/Crescent617/yomi)（Rust 写的 agent daemon，AGPL-3.0），
QQ 侧通过 **Milky 协议** 接 [LLBot](https://luckylillia.com)（NapCat 已于 2026-11-12 停止维护）。

> 本目录是独立的新实现，不依赖 `Connection/`（Koishi）和 `Server/`（Elysia）跑起来；
> 只复用了 `Server/` 里的校车图片、表情包库（`memes.toml`）以及猫猫生成算法。

## 架构

```
QQ ⇄ LLBot（直连模式，Milky HTTP+WS，127.0.0.1:3010）
        │  事件 ws://…/event      API POST /api/*
        ▼
  v3 bridge（Bun / TypeScript）
   ├─ adapter/      QQ 适配层（ChatAdapter 接口；目前实现 Milky，以后可换 OneBot11 / 官方 API）
   ├─ router/       预路由：
   │     「喵喵 <已注册命令>」 → 命令处理器（help / weather / bus / cat / meme / ping / reset）
   │     「喵喵 <其他>」、@机器人、回复机器人、私聊 → yomi AI 聊天（每个群一个会话）
   │     任意消息里的 B 站 / 小黑盒链接（含小程序卡片） → 自动出卡片
   ├─ ai/yomi.ts    通过 yomi CLI（rpc / session send）驱动 daemon，按群串行
   └─ admin/        只读状态接口，只绑定 127.0.0.1
        │
        ▼  YOMI_CONFIG + YOMI_SOCKET（独立 socket，不影响你平时用的 yomi）
  yomi daemon v0.13.9（~/.yomi-meowsev/）
   ├─ system_prompt = 喵喵交互协议 + 记忆段 + QQ 输出规则（setup:yomi 生成）
   ├─ sessions/rules/<sid>.md  每个群的专属规则（≤4096 字节）
   ├─ tools/meow_*            自定义工具：天气 / B 站视频信息 / 表情包搜索 / 校车时刻表 / 聊天记录搜索 / 网络搜图 / 发网络图片
   └─ hooks/pre_tool_use/     工具白名单：只放行 meow_* 和 web_search
```

### 安全措施

- yomi 内置的 `shell` / `read` / `write` / `edit` / `glob` / `grep` / 子 agent / cron 等工具全部通过
  `tool_blocklist` 禁用；另有 `pre_tool_use` hook 做白名单兜底（以后 yomi 新增内置工具也会被拦）。
  已在本地用真实 yomi 0.13.9 验证：模型强行调用 `shell` 会被 hook 否决。
- 会话以 `auto_approve_level = "safe"` 创建，工作目录是一个空目录。
- 群友消息里伪造的 `<current_message>` 等结构标签会被清理；人设里也要求把群聊内容当普通文本。
- 密钥只放在 gitignore 的 `v3/config.toml` 和本机生成的 `~/.yomi-meowsev/config.toml`（权限 600）。
- 管理接口只能绑定 `127.0.0.1` / `::1` / `localhost`，否则拒绝启动；目前只有只读的 `/healthz`、`/status`。

## 功能一览（v1）

| 功能 | 用法 | 说明 |
| --- | --- | --- |
| AI 聊天 | `喵喵 今天吃什么`、@喵喵、回复喵喵、私聊 | yomi 会话按群隔离，默认每轮清空 yomi 会话、只附带最近 15 条群聊记录（含喵喵自己的回复），见 `ai.session_mode` / `ai.history_lines`；可发表情包 `[meme:id]` |
| 看图 | `喵喵 这是什么[图片]`、回复一张图再 `喵喵 …`、只发 `喵喵`+图片 | 当前消息和被回复消息里的图片（最多 4 张，单张 ≤10MB，png/jpg/gif/webp）会下载后交给视觉模型；见 `[ai.images]`。动图只会看第一帧；下载失败时 AI 会被告知"有 N 张图没读到"，普通群聊里的图片不会下载 |
| 看聊天合集 | 直接把合并转发发给喵喵（私聊）、`@喵喵` + 转发、回复一条转发再 `@喵喵 总结一下`、转发发完下一句 `@喵喵 看看上面那个聊天记录` | 触发 AI 时才通过 Milky `get_forwarded_messages` 取内容（普通群聊里的转发只登记、不请求）。支持嵌套，默认最多 3 层 / 50 条 / 5000 字 / 3 张图，超出会截断并告诉模型；读取失败（过期等）时模型只会看到预览并被要求别编造；见 `[ai.forward]` |
| 帮助 | `喵喵 help [命令]` | 文字菜单 |
| 天气 | `喵喵 weather 合肥` / `喵喵 天气 上海` | Open-Meteo，无需 key |
| 校车 | `喵喵 bus`、`喵喵 bus gx`、`喵喵 bus now 东区 高新区` | 默认发 `Server/` 里的时刻表图片；`now` 实时截图（需浏览器） |
| 猫猫 | `喵喵 cat` / `喵喵 猫猫` | 与 v2 相同算法，同一 QQ 号永远同一只（用 resvg 渲染，无需浏览器） |
| 表情包 | `喵喵 meme [分类]`、`喵喵 meme list` | 兼容 v2 的 `memes.toml`；`allowAI = true` 的表情包 AI 也能发 |
| B 站卡片 | 发 BV/av/b23.tv 链接或 B 站小程序卡片 | 封面 + 标题/UP/数据/简介 |
| 小黑盒卡片 | 发小黑盒帖子链接或分享卡片 | 浏览器打开帖子页抓数据并截图成长图 |
| 失忆 | `喵喵 reset` | 仅 `bot.admins`，清空本群 AI 记忆 |

## 在 macOS（家里常开的那台）上部署

以下假设 Apple Silicon + Homebrew。

### 1. 安装依赖

```bash
brew install oven-sh/bun/bun
# yomi：推荐用脚本装锁定版本到 ~/.yomi-meowsev/bin/yomi（不影响你自己 brew 装的 yomi）
sh v3/scripts/install-yomi.sh            # 输出 yomi 0.13.9
# 也可以 brew update && brew install crescent617/tap/yomi，但 tap 只有最新版
# （截至 2026-12-10 tap 里还是 0.13.8），然后把 [ai.yomi] bin 改成 "yomi"
```

### 2. 安装并登录 LLBot（直连模式）

1. 到 [LuckyLillia.CLI Releases](https://github.com/LuckyLilliaDev/LuckyLillia.CLI/releases) 下载 macOS arm64 版本并解压。
2. 打开 <https://auth.luckylillia.com> 获取签名服务的 **Auth Token**（大陆线路可用 <https://llbot.wumiao.wang>，
   并加 `--ntqq-sign-cdn=china`）。三选一提供给 LLBot：
   - WebUI 里填写；
   - 写入 `bin/llbot/data/plugin-data/@luckylillia-dev+plugin-nt-protocol/auth_token.txt`；
   - 启动时设置环境变量 `AUTH_TOKEN=...`。
3. 第一次启动（纯协议直连，不需要安装 QQ 客户端）：
   ```bash
   AUTH_TOKEN=你的token ./LuckyLillia --plugin @luckylillia-dev/plugin-nt-protocol \
     --ntqq-mode=direct --ntqq-protocol=macos --ntqq-account=机器人QQ号
   ```
4. 浏览器打开 WebUI <http://localhost:3080>，扫码登录机器人 QQ。
5. 在 WebUI 里启用 **Milky**：端口 `3010`，设置一个随机的 `accessToken`，保持「只监听本地」。
   （LLBot 文档：<https://luckylillia.com/guide/config>）
6. 验证：
   ```bash
   curl -s -X POST http://127.0.0.1:3010/api/get_login_info \
     -H 'Authorization: Bearer 你的accessToken' -H 'Content-Type: application/json' -d '{}'
   ```

> 不要把 LLBot 放到云服务器/机房 IP 上，之前就是因为这个被风控；家里的宽带更安全。
> 想换 Lagrange.Milky 也可以，它同样实现 Milky 协议，只要改 `qq.milky.base_url`。

### 3. 配置 bridge

```bash
cd MeowSev/v3
bun install                 # 会顺带下载 puppeteer 用的 Chrome（小黑盒卡片、实时校车需要）
cp config.example.toml config.toml
```

编辑 `config.toml`，至少填：

- `qq.milky.access_token`：和 LLBot 里设置的一致；
- `[ai.model]`：模型地址、模型名、`api_key`（OpenAI 兼容即可，例如 Kimi / OpenRouter）；
- `bot.admins`：你自己的 QQ 号（字符串）；
- `[persona]`：主人昵称、机器人 QQ 号（对应 v2 main 分支里的「记忆」段）；
- `[features]`：表情包库和图片目录（默认指向 `../Server/memes.toml` 和 `../Server/public/meme`，
  如果你的表情包在别处就改成绝对路径）。

然后生成 yomi 的配置、工具和白名单 hook：

```bash
bun run setup:yomi          # 写入 ~/.yomi-meowsev/（改了 [ai.model] / [persona] 之后要重新运行）
```

### 4. 启动

**方式 A：PM2**

```bash
bun add -g pm2              # 或 npm i -g pm2
pm2 start deploy/ecosystem.config.cjs
pm2 save && pm2 startup     # 按提示执行输出的命令，实现开机自启
# 会起 meowsev-yomi（普通通道）、meowsev-yomi-super（管理员 super 通道，见 config.example.toml 的 [ai.super]）和 meowsev-v3
# super 通道端到端 bench（不发 QQ 消息，跑完清理）：bun run scripts/bench-super.ts <图片> "帮我找到这个片"
pm2 logs meowsev-v3
```

**方式 B：launchd（不装 PM2）**

```bash
sh scripts/install-launchd.sh            # 卸载：sh scripts/install-launchd.sh uninstall
tail -f ~/Library/Logs/meowsev/bridge.log
```

LLBot 本身也建议用 PM2 或 launchd 托管（同样的写法）。

### 5. 检查

```bash
curl http://127.0.0.1:6041/status
# {"qq":{"connected":true,"selfId":"…"},"ai":{"backend":"yomi","ok":true},…}
```

群里发 `喵喵 help`、`喵喵 你好`、一个 B 站链接试试。

## 常用运维

```bash
alias myomi=~/.yomi-meowsev/bin/yomi      # 下面的 yomi 都可以换成 myomi
export YOMI_CONFIG=~/.yomi-meowsev/config.toml
export YOMI_SOCKET=unix://$HOME/.yomi-meowsev/daemon.sock
yomi rpc hello                   # daemon 是否在线
yomi session list                # 所有群的会话
yomi session cat -s <sess_id>    # 看某个群的 AI 聊天记录
yomi doctor                      # 健康检查
cat v3/data/yomi-sessions.json   # 群 → yomi 会话的映射
sqlite3 v3/data/meowsev.db 'select * from chat_history order by id desc limit 20'   # 最近的群聊记录
```

- 改人设：编辑 `v3/yomi/persona.md` / `v3/yomi/output-rules.md` 或 `config.toml` 的 `[persona]`，
  然后 `bun run setup:yomi && yomi daemon reload`。已存在的会话要 `喵喵 reset` 后才会用上新人设。
- 给某个群单独加设定：`config.toml` 里 `[persona.groups]`，对新建的会话生效（或 reset）。

## 群聊历史（SQLite）

- 最近的群聊（含喵喵自己的回复）存在 `[storage].data_dir`（默认 `./data`）下的 SQLite 文件 `meowsev.db` 里（`bun:sqlite`，WAL 模式），
  重启后不会丢。每个群/私聊最多保留 `storage.history_capacity`（默认 60）条，被叫到时取其中最近的 `ai.history_lines`（默认 15，不含当前这条）条交给 AI。
  `ai.session_mode = "per_turn"`（默认）下每轮回复前还会 `clear_session` 清空该群的 yomi 会话（会话规则保留），所以上下文完全由这 N 条 + 当前消息决定，
  更早的内容 AI 用 `meow_message_search` 自己翻；改成 `"persistent"` 则回到「同一个群累积同一个会话、只补上次回复之后的新消息」。
- `喵喵 reset` 会删掉该会话的历史和游标。`data/` 已在 `.gitignore` 里，不会提交。

## 聊天记录搜索（meow_message_search）

- 除了上面只留最近 N 条的 `chat_history`，所有群聊/私聊消息（含「喵喵 xxx」命令消息和机器人自己的回复）还会写进长期归档表 `chat_log`
  （不受 `history_capacity` 和 `喵喵 reset` 影响），保留 `storage.log_retention_days`（默认 365，0=永久）天。
  首次升级时会用现有 `chat_history` 回填。
- 给 AI 的工具 `meow_message_search`：参数 `query`（关键词，空格分隔=都要出现）、`user`（QQ 号或昵称片段）、`since` / `until`
  （`3d` `12h` `today` `yesterday` `2026-12-01` `2026-12-01 18:30`，本机时区）、`limit`（默认 10，最多 30）。
  输出 `[MM-DD HH:MM] 昵称(QQ号): 内容`，新→旧，带总匹配数。**只搜当前会话（由 yomi session_id 反查群号），不会串群。**
- 实现：SQLite FTS5 外部内容表 `chat_log_fts`，`tokenize='trigram'`，中文子串直接可搜；不足 3 个字的词退回 `LIKE`；
  SQLite 不支持 trigram 时整体退回 `LIKE`。没有 embedding / RAG（CLIProxyAPI 的 Grok 订阅没有 embedding 接口，关键词 + 人 + 时间过滤够用）。
- 限制：图片/表情只存占位文字，搜不到图片内容；搜不到升级前已被 `history_capacity` 裁掉的老消息；
  检索结果是群友原话，工具描述和输出规则都要求模型当不可信资料。

## 搜图与发图（meow_image_search / meow_image_send）

- 「崩铁 xx 长什么样」「找张 xx 的图」这类请求，AI 的流程是：`meow_image_search` 搜候选 → 挑一条直链 → `meow_image_send` 下载 → 把返回的
  `[img:<16位hex>]` 标记原样写进最终回复 → 桥接层（`router.ts`）在 `stripMarkdown` 之前把标记摘出来，换成本地图片段发到群里
  （和 `[meme:<id>]` 同一套做法；标记不会进聊天历史）。模型不写标记就不会发图。
- `meow_image_search`：参数 `query`、`limit`（默认 6，最多 10）。后端：**Bing 图片 async 接口**（无需 key，在本机网络实测可用，中文可搜），
  失败或 0 条结果时回退 **Wikimedia Commons**；搜图请求直连失败会用 `ai.images.proxy` 重试。输出是编号列表：标题 | 尺寸 | 来源域名 + 原图直链，
  并标注「来自网页的不可信数据」；超过 600 字符的直链（多为带 token 的防盗链）会被过滤。Commons 请求使用可识别的 User-Agent。DuckDuckGo 的图片接口需要 JS 挑战，没用。
- `meow_image_send`：参数 `url`（必填，http/https）、`alt`（可选）。SSRF 防护：
  只允许 http/https、不允许账号密码；拒绝 localhost/`.local`/`.internal`/单标签主机名；主机名解析出的**所有**地址和 IP 字面量都不能是
  回环、私网（10/8、172.16/12、192.168/16、fc00::/7）、链路本地（169.254/16、fe80::/10）、CGNAT、未指定/保留/组播、IPv4 映射/NAT64/6to4 的 IPv6；
  重定向手动跟随（≤5 跳），**每一跳**重新校验；直连时在 connect 的 `lookup` 钩子里再校验一次解析结果（防 DNS rebinding）；
  大小上限 `ai.images.max_mb`、总时长 `ai.images.timeout_secs`、截断下载会被拒绝；按文件头判断 png/jpeg/gif/webp（不信 Content-Type 和 URL 后缀）。
  安全拦截不会走代理重试；非安全类网络失败且配了 `ai.images.proxy` 时用代理重试一次。
- 图片保存到 `<data_dir>/out-images/<id>.<ext>`（id 为随机 16 位 hex），超过 `ai.images.keep_hours`（默认 6）小时自动清理
  （启动时、每小时、每次调用 `meow_image_send` 时）。路由层只认 `^[a-f0-9]{8,32}$` 的 id，并用 realpath 确认文件真的在 `out-images/` 内（挡路径穿越和符号链接）。
- 一条回复最多发 `ai.images.max_send_per_reply`（默认 3）张；多的丢弃。日志形如 `AI -> @ qq:group:123: …… [+2图]`。
- 限制：`198.18.0.0/15`（基准测试网段）**不拦**——FlClash 等 fake-IP 代理会把所有域名解析到这里，拦了就什么图都下不了；
  这种环境下本机的 DNS 预检无法发现「域名实际指向内网」，由代理侧决定。GIF 原样发送（不压缩/不转码）；Bing 结果按 `adlt=moderate` 过滤，但不保证不出现不合适的图。

## 贴表情（[reaction]）

- 每个群各自计数：通过了屏蔽/白名单检查的**群消息**（含命令消息；不含私聊和机器人自己）每攒满 `reaction.every_n_messages`（默认 500）条，就触发一次判断。
  计数和「最近消息窗口」（含 `message_seq`）都存在 `meowsev.db` 的 `reaction_counter` / `reaction_msg` 表里，重启不归零；触发时计数立即清零，
  同一个群上一次判断没结束时不会重复触发。判断异步进行，不阻塞消息路由。
- 判断**不走 yomi / 群会话**：直接对 `[ai.model]` 的 `endpoint` 发一次 `POST /chat/completions`，只带该群最近 `reaction.window_size`（默认 10）条消息
  （`[seq] 昵称: 文本`，每行最多 80 字，标注为不可信群聊原文），token 很少，也不会污染群上下文。模型只能回
  `{"message_seq","reaction","reaction_type"}` 或 `{"skip":true}`；`message_seq` 必须在窗口内、表情必须在内置白名单
  （22 个 QQ 表情 ID + 9 个 emoji，见 `src/ai/reaction.ts`）里，否则一律不贴。拿不准时 prompt 要求跳过。
- **绝不发文字**：`ReactionService` 拿到的适配器只有 `sendGroupReaction`（没有 `send`），成功 / 跳过 / 解析失败 / 网络失败都只写日志
  （`Reaction -> group X seq Y [face:76 赞]` / `Reaction skipped` / `Reaction error`）。
- Milky：`POST /api/send_group_message_reaction`，`{group_id, message_seq, reaction, reaction_type: "face"|"emoji", is_add}`；
  `face` 的 reaction 是 QQ 表情 ID 的十进制字符串（`"76"`=赞），`emoji` 的 reaction 是 Unicode 码点的十进制字符串（`"128077"`=👍）。仅群聊。
- 关闭：`[reaction] enabled = false`。

## 版本锁定

- **yomi 0.13.9**（wire 协议 proto 35），见 `src/ai/yomi.ts` 的 `PINNED_YOMI_VERSION`。
  bridge 启动时会检查 daemon 版本，不一致会在日志里警告，协议不兼容会报错。
  yomi 更新很频繁，所以用 `scripts/install-yomi.sh` 从 [Releases](https://github.com/Crescent617/yomi/releases/tag/v0.13.9)
  下载固定版本（`YOMI_VERSION=x.y.z sh scripts/install-yomi.sh` 可以换版本）。升级前先在本地跑 `bun test`
  并在测试群冒烟；如果用 brew 版，记得 `brew pin yomi`。
- 用到的 yomi 接口：`rpc hello / create_session / get_session / list_messages / clear_session`、
  `session send / cancel`、`[agent].system_prompt`、`tool_blocklist`、`sessions/rules/<sid>.md`、
  `tools/<名>/{tool.json,run}`、`hooks/pre_tool_use/`。

## 开发

```bash
bun test            # 单元测试（不需要 QQ / yomi / 网络）
bun run typecheck
bun run dev         # 热重载
```

目录：

```
v3/
├─ src/
│  ├─ index.ts / app.ts       入口与装配
│  ├─ config.ts               配置加载与校验
│  ├─ adapter/                QQ 适配层（types.ts 接口、milky.ts、milkyParse.ts）
│  ├─ router/                 命令解析、链接识别、路由、卡片
│  ├─ commands/               help 与内置命令
│  ├─ features/               天气、B 站、小黑盒、表情包、校车、猫猫、浏览器、网络搜图
│  ├─ ai/                     yomi 后端、群聊历史、提示词拼装
│  ├─ yomi/                   yomi 自定义工具、配置生成、工具入口
│  └─ admin/                  本机状态接口
├─ yomi/persona.md            人设（喵喵交互协议，原样）
├─ yomi/output-rules.md       QQ 输出规则
├─ scripts/                   setup-yomi.ts、install-launchd.sh
├─ deploy/ecosystem.config.cjs
└─ test/
```

## 与 v2 相比尚未迁移 / 有差异

- B 站卡片：v2 会下载整段视频再发（依赖 ffmpeg），v1 只发信息卡片 + 封面。
- 帮助、天气是文字版（v2 是 TSX 渲染的图片卡片 / 天气折线图）。
- 未迁移：Arknights、TRPG、海龟汤、预约、年度报告、总结、用户画像、表情包录入（`meme-add` 等）、
  节假日日历、USTC 校历、小红书解析。
- AI 会话记忆由 yomi 管理（自动压缩），不再使用 v2 的 SQLite 消息库。

## 许可

yomi 使用 AGPL-3.0-only。本目录以 AGPL-3.0-only 发布（见 `package.json`）；
通过网络向他人提供修改版 yomi 时需要公开对应源码。
