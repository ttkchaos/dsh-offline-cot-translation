#!/usr/bin/env bash
# 一键安装 argos-translate 离线整句翻译环境（mac / Linux；与 setup-argos.ps1 同契约）。
#
# 用法：
#   bash scripts/setup-argos.sh
#   可选环境变量：PYTHON / ARGOS_VENV / MODEL_URL / SKIP_SMOKE=1
#
# 装完后插件配置 argosPython 留空即可自动发现（默认 venv 在 <插件目录>/.venv-argos，
# 模型缓存在 <插件目录>/.cache —— 全部落在插件包内，卸载即随包删除）。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_DIR="$(dirname "$SCRIPT_DIR")"
WORKER="$PLUGIN_DIR/python/worker.py"
VENV="${ARGOS_VENV:-$PLUGIN_DIR/.venv-argos}"
MODEL_URL="${MODEL_URL:-https://modelscope.cn/models/wer277/translate/resolve/master/translate-en_zh-1_9.argosmodel}"
PYTHON="${PYTHON:-python3}"
PYBIN="$VENV/bin/python"

[ -f "$WORKER" ] || { echo "worker.py not found at $WORKER" >&2; exit 1; }

# 1) venv + 精确依赖（--no-deps 避开 stanza/spacy/torch；worker.py 注入 stanza/minisbd 空 stub；与 ps1 一致）。
if [ ! -x "$PYBIN" ]; then
  "$PYTHON" -m venv "$VENV"
fi
DEPS=(
  "argostranslate==1.11.0" "ctranslate2" "sentencepiece" "sacremoses==0.1.1" "packaging"
)
if ! "$PYBIN" -m pip install --disable-pip-version-check --no-deps -q "${DEPS[@]}" -i https://mirrors.aliyun.com/pypi/simple; then
  "$PYBIN" -m pip install --disable-pip-version-check --no-deps -q "${DEPS[@]}"
fi
echo "deps installed into $VENV"

# 2) 模型：已装则跳过；否则下载（curl --progress-bar 的 % 输出供 Host 解析进度）并安装。
HAS="$("$PYBIN" -c 'import argostranslate.package as p; print(any(k.type == "translate" and k.from_code == "en" and k.to_code == "zh" for k in p.get_installed_packages()))')"
if [ "$HAS" != "True" ]; then
  CACHE="$PLUGIN_DIR/.cache"
  mkdir -p "$CACHE"
  TMP="$CACHE/translate-en_zh-1_9.argosmodel"
  echo "downloading model from $MODEL_URL ..."
  if command -v curl >/dev/null 2>&1; then
    # modelscope 对脚本默认 UA 返回 403（2026-12-22 实测），浏览器 UA 才放行。
    curl -L --progress-bar -A "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" -o "$TMP" "$MODEL_URL"
  elif command -v wget >/dev/null 2>&1; then
    wget --user-agent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36" -O "$TMP" "$MODEL_URL"
  else
    echo "neither curl nor wget found" >&2; exit 1
  fi
  "$PYBIN" -c "import argostranslate.package as p; p.install_from_path(r'$TMP')"
  rm -f "$TMP"
  echo "model installed"
else
  echo "model already installed"
fi

# 3) 冒烟自检：直接跑 worker.py，验证协议与整句翻译。
if [ "${SKIP_SMOKE:-0}" != "1" ]; then
  REQ='{"id":1,"lines":["I want to go home because it is raining outside."]}'
  OUT="$(printf '%s\n' "$REQ" | "$PYBIN" "$WORKER" 2>&1)"
  RES="$(printf '%s\n' "$OUT" | grep -E '"id":\s*1' | tail -1 || true)"
  [ -n "$RES" ] || { echo "smoke failed; worker output:" >&2; echo "$OUT" >&2; exit 1; }
  echo "smoke response: $RES"
fi

echo ""
echo "Setup complete. Plugin config argosPython may stay empty (auto-discovery finds $PYBIN)."
echo "Toggle bilingual output with showEnglish (default true)."
