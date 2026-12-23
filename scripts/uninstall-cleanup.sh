#!/usr/bin/env bash
# 卸载后清理（mac / Linux）：删除本插件下载/生成的全部文件。
# 覆盖：<插件目录>/runtime（llama 运行时与模型）、<插件目录>/.venv-argos、<插件目录>/.cache、
# 旧版 ~/.dsh-argos、~/.local/share/argos-translate（argostranslate 模型真身，XDG 路径）、
# <profile>/data/dsh-offline-cot-translation（持久运行时目录：卸载保留、重装复用；本脚本是彻底清空入口）。
# 先停掉仍在运行的 llama-server，否则 runtime 下的二进制可能删不动。
# 用法：bash scripts/uninstall-cleanup.sh
set -euo pipefail
PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pkill -x llama-server 2>/dev/null || true
PERSISTENT=""
dir="$PLUGIN_DIR"
for i in 1 2 3 4 5 6 7 8 9 10; do
  if [ -e "$dir/cordis.patch.yml" ]; then PERSISTENT="$dir/data/dsh-offline-cot-translation"; break; fi
  parent="$(dirname "$dir")"
  [ "$parent" = "$dir" ] && break
  dir="$parent"
done
targets=("$PLUGIN_DIR/runtime" "$PLUGIN_DIR/.venv-argos" "$PLUGIN_DIR/.cache" "${HOME:-/nonexistent}/.dsh-argos" "${HOME:-/nonexistent}/.local/share/argos-translate")
if [ -n "$PERSISTENT" ]; then targets+=("$PERSISTENT/runtime" "$PERSISTENT/.cache"); fi
for t in "${targets[@]}"; do
  if [ -e "$t" ]; then
    rm -rf "$t"
    echo "removed $t"
  else
    echo "absent  $t"
  fi
done
