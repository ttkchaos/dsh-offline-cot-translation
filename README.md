# dsh-offline-cot-translation

[English](README.en.md) | **中文**

DeepSeek Harness（DSH）插件：**离线**把模型的思考（CoT）内容译成中文或其他语言。
llama.cpp 本地推理（Hy-MT3-1.8B / Qwen3-0.6B，102 目标语言）为主路径，argos-translate（en→zh）兜底；
全程本地运行，翻译不联网、不需要账号。MIT 开源。

## 安装 / Install

1. 作为本地 bundle 安装进 DSH profile（`plugin_manager` 的 `install_bundle`，或 profile 的 `cordis.patch.yml` 引用本目录）。
2. **llama 主路径（推荐）**：打开插件详情页，在「llama 整句模型」区下载模型；首次会先取 llama.cpp CPU 构建（b13642），再下 GGUF。
   线路策略：镜像直连优先首试（4s 窗口测速），速率 ≥ 2MB/s 直接用（跳过测速）；低于 2MB/s 或首试失败才读本地代理做 ≈20s 全线路测速换线。
   断网或自定义环境：把 `llamaServerPath` / `llamaModelPath` 指向已有二进制与模型即可跳过下载。
3. **argos 兜底（可选）**：插件页「argos 兜底整句模型」区下载（Windows 自动装 embeddable Python 运行时），或手动跑 `scripts/setup-argos.ps1` / `scripts/setup-argos.sh`。

**卸载**：删除插件目录只带走代码；llama 二进制/模型、embed Python 与下载缓存落在**持久运行时目录**
（`<profile>/data/dsh-offline-cot-translation/runtime`，可用 `llamaDir` 配置），**跨卸载/重装保留——重装不重新下载模型**。
插件页对 argos 模型点「删除」只删该语言对的模型包与它的下载缓存（共享运行时、全部 llama 模型与运行中的
llama-server 都不动）；要彻底清空再跑清理脚本（先停 llama-server 再删 argos 模型真身与运行时目录）：
`powershell -ExecutionPolicy Bypass -File scripts\uninstall-cleanup.ps1` 或 `bash scripts/uninstall-cleanup.sh`。
退出 dsh 或卸载插件时，进行中的下载随服务生命周期中止；下次启动自动清扫强杀残留的下载进程。

## 使用 / Usage

- 插件详情页选**翻译引擎**：llama（多语言整句翻译）或 argos 兜底（仅 en→zh）；选 llama 展开模型列表与目标语言下拉。
- **模型**：列表逐模型下载/删除（两步确认），每模型带上下文大小档位（Hy 默认 16384 / Qwen 8192，总窗口按并行槽均分——槽数默认 4，低内存自动降 2/1）；下载完自动切换并启动；本地可多模型共存，「使用此模型」切换；删除只移除模型文件。
- **翻译**：目标语言 102 语种任选，提示词随切换自动重写；代码围栏原样透传，行内代码 / URL / 路径占位保护后再送译，Markdown 结构保持不变；中文目标额外保护中文片段并合并 CJK 排版空格。
- **双语对照**：设置里 `showEnglish` 开关，译文下附原文。
- **兜底行为**：llama 不可用或失败时中文目标自动回退 argos；`engine: argos` 为仅兜底模式。
- 逐屏界面说明见 [docs/USAGE.md](docs/USAGE.md)。

## 配置 / Config

插件详情页或 `cordis.patch.yml` 的 `offline-translator` 行均可配置：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `engine` | `llama` | `llama` / `argos` / 旧值 `auto`；llama 失败时中文目标回退 argos |
| `targetLanguage` | `zh` | 目标语言（Hy-MT3 官方 102 语种） |
| `showEnglish` | `true` | 双语对照开关 |
| `uiLang` | `auto` | 插件界面语言（auto = 跟随系统 / zh / en） |
| `maxTextChars` | `4000` | 单块送译的最大字符数 |
| `timeoutMs` | `30000` | 单次翻译超时（毫秒） |
| `llamaContexts` | Hy 16384 / Qwen 8192 | 每模型上下文档位（2048–32768，按并行槽均分） |
| `llamaParallel` | `0` | llama-server 并行槽数（-np）；0 = 按空余内存自动推荐（候选 4/2/1），worker 重启时生效 |
| `llamaServerPath` / `llamaModelPath` | 空 | 指向已有 llama-server / GGUF，跳过下载 |
| `llamaDir` | 空 | 持久运行时目录（模型/二进制/缓存）；默认 `<profile>/data/dsh-offline-cot-translation/runtime`，卸载不删、重装复用 |
| `argosPython` | 空 | 已装 argostranslate 的 Python 解释器 |

工作原理、UI 结构与硬约束详见 [docs/DETAIL.md](docs/DETAIL.md)。

## 贡献 / Contributing

- 单测：`node --test tests/`（纯逻辑 + 假 worker + 本地假 llama-server HTTP，**不下载大模型**）。
- 设置卡片文案在 `client.js` 的 `ZH` / `EN` 字典（`locale/*.json` 只承载插件元信息）；
  语种表 `lib/languages.js`；模型清单 `lib/llama-models.js`。
- `client.js` 改动需整页重载 GUI 才生效。
- 真实环境冒烟参考 `tests/routing.test.mjs` 的实例装配（`llamaModel: 'qwen3-0.6b'`）。

## 支持 / Support

插件永久免费且 MIT；觉得有用欢迎一杯咖啡：[爱发电](https://afdian.com/a/ttkchaos) 或 [GitHub Sponsors](https://github.com/sponsors/ttkchaos)（渠道配置见 [.github/FUNDING.yml](.github/FUNDING.yml)）。

## 许可 / Licensing

代码 MIT（[LICENSE](LICENSE)）；第三方组件（llama.cpp MIT、模型权重 Apache-2.0、argos-translate 等）见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)；仓库不捆绑任何第三方二进制、模型或词典数据。
