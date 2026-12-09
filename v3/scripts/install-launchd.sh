#!/bin/sh
# 用 launchd 让 yomi daemon 和 bridge 开机自启（不想装 PM2 时用）。
# 用法：在 v3 目录执行  sh scripts/install-launchd.sh
#       卸载：sh scripts/install-launchd.sh uninstall
set -eu

V3_DIR=$(cd "$(dirname "$0")/.." && pwd)
YOMI_HOME="$HOME/.yomi-meowsev"
AGENTS="$HOME/Library/LaunchAgents"
LOG_DIR="$HOME/Library/Logs/meowsev"
UID_NUM=$(id -u)

if [ "${1:-}" = "uninstall" ]; then
  for l in com.meowsev.yomi com.meowsev.bridge; do
    launchctl bootout "gui/$UID_NUM/$l" 2>/dev/null || true
    rm -f "$AGENTS/$l.plist"
  done
  echo "已卸载"
  exit 0
fi

YOMI_BIN="$YOMI_HOME/bin/yomi"
[ -x "$YOMI_BIN" ] || YOMI_BIN=$(command -v yomi || true)
BUN_BIN=$(command -v bun || true)
[ -n "$YOMI_BIN" ] || { echo "找不到 yomi，请先 sh scripts/install-yomi.sh（或 brew install crescent617/tap/yomi）"; exit 1; }
[ -n "$BUN_BIN" ] || { echo "找不到 bun，请先 brew install oven-sh/bun/bun"; exit 1; }
[ -f "$YOMI_HOME/config.toml" ] || { echo "还没生成 yomi 配置，请先 bun run setup:yomi"; exit 1; }
[ -f "$V3_DIR/config.toml" ] || { echo "缺少 $V3_DIR/config.toml"; exit 1; }

mkdir -p "$AGENTS" "$LOG_DIR" "$YOMI_HOME/workspace-meowsev"
PATH_VALUE="$(dirname "$BUN_BIN"):$(dirname "$YOMI_BIN"):/usr/bin:/bin:/usr/sbin:/sbin"

cat > "$AGENTS/com.meowsev.yomi.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.meowsev.yomi</string>
  <key>ProgramArguments</key><array><string>$YOMI_BIN</string><string>daemon</string><string>start</string></array>
  <key>WorkingDirectory</key><string>$YOMI_HOME/workspace-meowsev</string>
  <key>EnvironmentVariables</key><dict>
    <key>YOMI_CONFIG</key><string>$YOMI_HOME/config.toml</string>
    <key>YOMI_SOCKET</key><string>unix://$YOMI_HOME/daemon.sock</string>
    <key>PATH</key><string>$PATH_VALUE</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/yomi.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/yomi.log</string>
</dict></plist>
PLIST

cat > "$AGENTS/com.meowsev.bridge.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>com.meowsev.bridge</string>
  <key>ProgramArguments</key><array><string>$BUN_BIN</string><string>run</string><string>src/index.ts</string></array>
  <key>WorkingDirectory</key><string>$V3_DIR</string>
  <key>EnvironmentVariables</key><dict>
    <key>MEOWSEV_CONFIG</key><string>$V3_DIR/config.toml</string>
    <key>PATH</key><string>$PATH_VALUE</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>StandardOutPath</key><string>$LOG_DIR/bridge.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/bridge.log</string>
</dict></plist>
PLIST

for l in com.meowsev.yomi com.meowsev.bridge; do
  launchctl bootout "gui/$UID_NUM/$l" 2>/dev/null || true
  launchctl bootstrap "gui/$UID_NUM" "$AGENTS/$l.plist"
done
echo "已安装并启动。日志：$LOG_DIR/{yomi,bridge}.log"
echo "状态：launchctl print gui/$UID_NUM/com.meowsev.bridge | head；curl http://127.0.0.1:6041/status"
