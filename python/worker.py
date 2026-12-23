# -*- coding: utf-8 -*-
"""argos-translate 常驻翻译 worker（JSON lines over stdio）。

协议（与 lib/argos.js 对齐）：
  启动 → stdout 一行 {"ready": true, "model": <path>}（失败时 {"ready": false, "error": ...}）
  请求 → stdin 一行 {"id": <int>, "lines": [<str>, ...]}
  响应 → stdout 一行 {"id": <int>, "ok": true, "zh": [<str>, ...]}
                    或 {"id": <int>, "ok": false, "error": <str>}
  stdin EOF → 退出。

三个已验证的绕坑（详见 docs/DETAIL.md）：
  1. argostranslate 1.11 的 sbd.py 顶层无条件 `import stanza`（拖 torch）；
     stanza 只被 StanzaSentencizer 使用，这里注入空 stub 即可，分句用自带正则。
  2. ChunkType.NONE 会在 PackageTranslation 构造时抛 NotImplementedError；
     用 DEFAULT（模型包带 stanza 目录 → StanzaSentencizer 懒构造不触发），
     构造完成后把 sentencizer 换成自定义分句器。
  3. get_translation_from_codes 返回 lru_cache 包装对象，换属性不生效；
     直接构造 PackageTranslation。
"""
import json
import re
import sys
import types
import os


def emit(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + "\n")
    sys.stdout.flush()


class _RegexSbd:
    """句末标点 / 换行切句；不依赖 stanza / minisbd / onnx。"""

    def split_sentences(self, text):
        return [s.strip() for s in re.split(r"(?<=[.!?])\s+|\n+", text) if s.strip()]


def ensure_stubs():
    """argostranslate 1.11 的 sbd.py 顶层无条件 `import stanza` + `from minisbd import ...`；
    两者只被 Stanza/MiniSBD 分句器使用，worker 用自带正则分句器，注入空 stub 即可
    （也因此无需安装 AGPL 的 minisbd 与 onnxruntime/torch 依赖）。"""
    try:
        import stanza  # noqa: F401
    except ImportError:
        stub = types.ModuleType("stanza")
        stub.Pipeline = None
        sys.modules["stanza"] = stub
    try:
        import minisbd  # noqa: F401
    except ImportError:
        stub = types.ModuleType("minisbd")
        stub.SBDetect = None
        stub.models = types.SimpleNamespace(cache_dir="")
        sys.modules["minisbd"] = stub


def build_translation():
    ensure_stubs()

    from argostranslate import settings

    settings.chunk_type = settings.ChunkType.DEFAULT
    import argostranslate.package as pkg
    from argostranslate.translate import Language, PackageTranslation

    # 语言对与包选择全部环境变量驱动（默认 en→zh）：换模型 = 换数据，不改代码。
    from_code = os.environ.get("ARGOS_FROM", "en") or "en"
    to_code = os.environ.get("ARGOS_TO", "zh") or "zh"
    want_package = os.environ.get("ARGOS_PACKAGE", "")

    packages = [
        p for p in pkg.get_installed_packages()
        if p.type == "translate" and p.from_code == from_code and p.to_code == to_code
    ]
    if not packages:
        return None, "no %s-%s translate package installed; run scripts/setup-argos.ps1" % (from_code, to_code)
    p = _pick_package(packages, want_package)
    translation = PackageTranslation(Language(from_code, from_code), Language(to_code, to_code), p)
    translation.sentencizer = _RegexSbd()
    return translation, str(p.package_path)


def _pick_package(packages, want):
    """多包时确定性选择：显式包名/路径匹配 > code 版本号最高 > 首个。"""
    if want:
        for p in packages:
            candidates = {
                getattr(p, "code", "") or "",
                getattr(p, "name", "") or "",
                str(getattr(p, "package_path", "")),
            }
            if want in candidates:
                return p

    def version_key(p):
        code = getattr(p, "code", "") or ""
        return tuple(int(part) for part in re.findall(r"\d+", code))

    if len(packages) > 1:
        return max(packages, key=version_key)
    return packages[0]


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        try:
            stream.reconfigure(encoding="utf-8")
        except Exception:
            pass

    # 手动回退路径（scripts/setup-argos.ps1）用：注入 stanza stub 后按 argostranslate
    # 官方语义安装模型包（= 解压到 settings.package_data_dir）。
    if len(sys.argv) >= 3 and sys.argv[1] == "--install":
        ensure_stubs()
        from pathlib import Path
        import argostranslate.package as pkg
        pkg.install_from_path(Path(sys.argv[2]))
        emit({"ok": True, "installed": sys.argv[2]})
        return 0

    translation, info = build_translation()
    if translation is None:
        emit({"ready": False, "error": info})
        return 2
    emit({"ready": True, "model": info})

    for raw in sys.stdin:
        raw = raw.strip()
        if not raw:
            continue
        try:
            request = json.loads(raw)
        except Exception as exc:
            emit({"ok": False, "error": "bad request: %s" % exc})
            continue
        req_id = request.get("id")
        try:
            lines = request.get("lines") or []
            zh = [translation.translate(line) if line.strip() else "" for line in lines]
            emit({"id": req_id, "ok": True, "zh": zh})
        except Exception as exc:
            emit({"id": req_id, "ok": False, "error": "%s: %s" % (type(exc).__name__, exc)})
    return 0


if __name__ == "__main__":
    sys.exit(main())
