#!/usr/bin/env bash
#
# Launch the WeChat DevTools IDE on Linux without installing snap.
#
# Tencent ships DevTools for Windows and macOS only. The `wechat-devtools`
# snap published by msojocs is an unpacked nwjs app, so its payload can be
# extracted and run directly: no snapd confinement, no root, no wine.
#
# Setup (one time):
#   tools/snap/fetch-devtools.sh
#
# Usage:
#   tools/wechat-devtools.sh [args passed through to nwjs]

set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
ROOT="$SCRIPT_DIR/snap/extracted"

if [[ ! -x "$ROOT/nwjs/nw" ]]; then
  echo "未找到 $ROOT/nwjs/nw" >&2
  echo "先运行: $SCRIPT_DIR/snap/fetch-devtools.sh" >&2
  exit 1
fi

APP_NAME="wechat-devtools"
DATA_DIR="${XDG_CONFIG_HOME:-$HOME/.config}"
export APPDATA="$DATA_DIR/$APP_NAME"
export USERPROFILE="$APPDATA"
export WECHAT_DEVTOOLS_DIR="$ROOT/nwjs"
mkdir -p "$APPDATA"

export LD_LIBRARY_PATH="$ROOT/nwjs:$ROOT/lib/x86_64-linux-gnu:$ROOT/usr/lib/x86_64-linux-gnu${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"

INSPECTOR="--custom-devtools-frontend=file://$ROOT/package.nw/js/ideplugin/inspector"

exec "$ROOT/nwjs/nw" "$ROOT/package.nw" "$INSPECTOR" "$@"
