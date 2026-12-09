#!/usr/bin/env bash
#
# Download and unpack the community-built WeChat DevTools snap payload.
#
# Tencent does not publish a Linux DevTools build. This fetches the
# `wechat-devtools` snap from the store API directly (no sudo, no snapd
# confinement) and squashes it out, which is all that is needed to run the
# bundled nwjs app.
#
# The edge channel is used because it carries the newest revision.

set -euo pipefail

HERE="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" >/dev/null 2>&1 && pwd)"
SNAP_ID="lQTGTS1hAfyPg5Rh6chEpFsxqIs4olt2"
REVISION="63"
OUT="$HERE/wechat-devtools.snap"
TARGET="$HERE/extracted"

if [[ -x "$TARGET/nwjs/nw" ]]; then
  echo "已解开过,跳过下载: $TARGET"
  exit 0
fi

if [[ ! -f "$OUT" ]]; then
  URL="https://api.snapcraft.io/api/v1/snaps/download/${SNAP_ID}_${REVISION}.snap"
  echo "下载 $URL"
  curl -fL --progress-bar -o "$OUT.part" "$URL"
  mv "$OUT.part" "$OUT"
fi

command -v unsquashfs >/dev/null 2>&1 || {
  echo "缺少 unsquashfs,请安装 squashfs-tools" >&2
  exit 1
}

echo "解开到 $TARGET"
rm -rf "$TARGET"
unsquashfs -f -q -d "$TARGET" "$OUT"

echo "完成。运行 ../wechat-devtools.sh 启动"
