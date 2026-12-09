#!/bin/sh
# 安装锁定版本的 yomi 到 ~/.yomi-meowsev/bin/yomi（不影响 brew 装的 yomi）。
# Homebrew tap 只提供最新版，而 yomi 协议变化快，所以生产环境建议用这个脚本固定版本。
set -eu
VERSION="${YOMI_VERSION:-0.13.9}"   # 与 src/ai/yomi.ts 的 PINNED_YOMI_VERSION 保持一致
case "$(uname -s)-$(uname -m)" in
  Darwin-arm64) TARGET=aarch64-apple-darwin ;;
  Linux-x86_64) TARGET=x86_64-unknown-linux-gnu ;;
  Linux-aarch64) TARGET=aarch64-unknown-linux-gnu ;;
  *) echo "不支持的平台：$(uname -s)-$(uname -m)（yomi 没有 Intel Mac 预编译包，可 cargo build）"; exit 1 ;;
esac
DEST="$HOME/.yomi-meowsev/bin"
URL="https://github.com/Crescent617/yomi/releases/download/v$VERSION/yomi-$VERSION-$TARGET.tar.gz"
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
echo "下载 $URL"
curl -fL --retry 3 -o "$TMP/yomi.tgz" "$URL"
tar -xzf "$TMP/yomi.tgz" -C "$TMP"
BIN=$(find "$TMP" -type f -name yomi | head -n 1)
[ -n "$BIN" ] || { echo "压缩包里没有找到 yomi 可执行文件"; exit 1; }
mkdir -p "$DEST"
install -m 755 "$BIN" "$DEST/yomi"
"$DEST/yomi" --version
echo "已安装到 $DEST/yomi —— config.toml 里设置 [ai.yomi] bin = \"~/.yomi-meowsev/bin/yomi\""
