#!/usr/bin/env bash
# 卸载后清理（mac / Linux）：删除本插件下载/生成的全部文件。
# 覆盖：<插件目录>/runtime（llama 运行时与模型）、<插件目录>/.venv-argos、<插件目录>/.cache、
# 旧版 ~/.dsh-argos、~/.local/share/argos-translate（argostranslate 模型真身，XDG 路径）。
# 先停掉仍在运行的 llama-server，否则 runtime 下的二进制可能删不动。
# 用法：bash scripts/uninstall-cleanup.sh
set -euo pipefail
PLUGIN_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
pkill -x llama-server 2>/dev/null || true
for t in "$PLUGIN_DIR/runtime" "$PLUGIN_DIR/.venv-argos" "$PLUGIN_DIR/.cache" "${HOME:-/nonexistent}/.dsh-argos" "${HOME:-/nonexistent}/.local/share/argos-translate"; do
  if [ -e "$t" ]; then
    rm -rf "$t"
    echo "removed $t"
  else
    echo "absent  $t"
  fi
done
