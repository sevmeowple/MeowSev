// PM2 配置：同时托管 yomi daemon 和 QQ bridge。
// 用法（在 v3 目录）：pm2 start deploy/ecosystem.config.cjs && pm2 save && pm2 startup
const os = require("os");
const path = require("path");

const V3_DIR = path.resolve(__dirname, "..");
const YOMI_HOME = path.join(os.homedir(), ".yomi-meowsev");
const fs = require("fs");
const PINNED_BIN = path.join(YOMI_HOME, "bin", "yomi"); // scripts/install-yomi.sh 安装的位置
const YOMI_BIN = process.env.YOMI_BIN || (fs.existsSync(PINNED_BIN) ? PINNED_BIN : "yomi");
const yomiEnv = {
  YOMI_CONFIG: path.join(YOMI_HOME, "config.toml"),
  YOMI_SOCKET: "unix://" + path.join(YOMI_HOME, "daemon.sock"),
};
// 管理员 super 通道：独立的 yomi 实例（独立 data_dir / config / tools / hooks / socket），由 bun run setup:yomi 生成。
// 路径需与 config.toml 的 [ai.super] 一致（默认 ~/.yomi-meowsev-super）。
const SUPER_HOME = process.env.YOMI_SUPER_HOME || path.join(os.homedir(), ".yomi-meowsev-super");
const superEnv = {
  YOMI_CONFIG: path.join(SUPER_HOME, "config.toml"),
  YOMI_SOCKET: "unix://" + path.join(SUPER_HOME, "daemon.sock"),
};

module.exports = {
  apps: [
    {
      name: "meowsev-yomi",
      script: YOMI_BIN,
      args: "daemon start",
      interpreter: "none",
      cwd: path.join(YOMI_HOME, "workspace-meowsev"),
      env: yomiEnv,
      autorestart: true,
      kill_timeout: 95000, // yomi daemon stop 最多等 90 秒
      max_restarts: 20,
    },
    {
      name: "meowsev-yomi-super",
      script: YOMI_BIN,
      args: "daemon start",
      interpreter: "none",
      cwd: path.join(SUPER_HOME, "workspace-meowsev"),
      env: superEnv,
      autorestart: true,
      kill_timeout: 95000,
      max_restarts: 20,
    },
    {
      name: "meowsev-v3",
      // PM2 的 bun fork 容器用 require() 加载入口，遇到 top-level await 的 ESM 会崩；
      // 改为直接以子进程方式运行 bun（exec_interpreter none）。
      script: process.env.BUN_BIN || "/Users/sevmeowple/.bun/bin/bun",
      args: "run src/index.ts",
      interpreter: "none",
      cwd: V3_DIR,
      env: { MEOWSEV_CONFIG: path.join(V3_DIR, "config.toml") },
      autorestart: true,
      kill_timeout: 5000,
      max_restarts: 50,
      restart_delay: 3000,
    },
  ],
};
