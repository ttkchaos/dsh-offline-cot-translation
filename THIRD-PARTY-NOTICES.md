# 第三方组件声明（Third-party notices）

本插件自身代码以 MIT 许可发布（见 `package.json` / `LICENSE`）。
**仓库本身不捆绑任何第三方二进制、模型或词典数据**；下列组件均在运行时按需下载或安装到
插件目录内（`runtime/` 与 `.cache/`），各组件许可以其上游为准。

## 运行时可选组件：llama 整句翻译（主路径）

| 组件 | 获取方式 | 许可 | 上游 |
| --- | --- | --- | --- |
| llama.cpp（`llama-server` CPU 构建，钉构建 `b13642`） | 运行时从 GitHub Release 下载（失败走 `gh-proxy.com` 镜像），落到 `runtime/llama/bin/` | MIT | https://github.com/ggml-org/llama.cpp |
| Hy-MT3-1.8B-GGUF（`Hy-MT3-1.8B-Q4_K_M.gguf`，1.35GB） | 插件页点击下载（Hugging Face / hf-mirror），落到 `runtime/llama/models/` | Apache-2.0 | https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF |
| Qwen3-0.6B-GGUF（`Qwen3-0.6B-Q4_K_M.gguf`，397MB，轻量测试档） | 插件页点击下载（Hugging Face / hf-mirror），落到 `runtime/llama/models/` | Apache-2.0 | https://huggingface.co/unsloth/Qwen3-0.6B-GGUF （基座 https://huggingface.co/Qwen/Qwen3-0.6B） |

## 运行时可选组件：argos 兜底整句翻译（en→zh）

| 组件 | 获取方式 | 许可 | 上游 |
| --- | --- | --- | --- |
| argos-translate 1.11.0 | pip（插件自带 `runtime/python-embed` 或 venv） | MIT（上游仓库 LICENSE，GitHub API 核实 spdx=MIT） | https://github.com/argosopentech/argos-translate （Copyright (c) 2020 Argos Open Technologies, LLC） |
| translate-en_zh-1_9.argosmodel | 运行时从 ModelScope 下载（HF 镜像兜底） | 上游 OPUS-MT en→zh 为 Apache-2.0（重新打包页声明以模型页为准） | https://modelscope.cn/models/wer277/translate |
| ctranslate2 | pip | MIT | https://opennmt.net/CTranslate2/ |
| sentencepiece | pip | Apache-2.0 | https://github.com/google/sentencepiece |
| sacremoses 0.1.1 | pip | MIT | https://github.com/hugochan/sacremoses |
| packaging | pip | Apache-2.0 OR BSD-2-Clause | https://github.com/pypa/packaging |

## 合规提示

- 词典引擎（sdcv GPL-2.0 + ECDICT MIT）已移除，仓库不再携带这两项及对应数据与二进制。
- `minisbd`（AGPL-3.0）、`onnxruntime`、`pyyaml` 等依赖已从 argos 安装清单移除：
  argostranslate 的 `sbd.py` 会在模块级导入 `minisbd`/`stanza`，但本插件 worker 使用自带正则分句器，
  启动时向 `sys.modules` 注入空 stub 绕开导入（不下载、不分发其代码）。
- llama.cpp 为 MIT、模型权重为 Apache-2.0：均不随仓库分发，由用户在插件页触发下载到本机；
  分发/再发布时保留上游许可与署名即可。
