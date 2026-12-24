# 思考内容离线翻译（dsh-offline-cot-translation）

把展开的思考（Think）行**离线**翻译成中文或其他语言：不联网、不需要账号、不需要 API Key。
整句引擎两层：**llama.cpp（Hy-MT3-1.8B / Qwen3-0.6B GGUF，主路径，多语言）** +
**argos-translate（en→zh 兜底）**。词典词级括注回退（sdcv/ECDICT）已整体删除。

本插件以与官方 `ctx.translator` **同名同 API** 注册一个离线翻译服务，并按原名
**只读复用**官方 CoT 翻译 UI 包（`@deepseek-ai/dsh-experimental-client-ui-cot-translation`）——
界面与交互和官方思考翻译完全一致，官方包本体零改动，DSH 安装目录只读。

## 工作原理

引擎选择 `engine`（volatile，插件页下拉）：`llama`（默认）/ `argos`（旧值 `auto` 等同 `llama`）。

- **`llama`（主路径）**：所选模型安装齐全时走 llama；目标语言取 `targetLanguage`。
  llama 不可用/失败时：中文目标自动回退 argos 兜底；非中文目标直接报 `TRANSLATION_UNAVAILABLE`
  （不输出错误语言）。关闭方式 = 插件页把引擎切到 `argos`。
- **`argos`（兜底）**：仅用 argos（en→zh），忽略模型与目标语言下拉；`spec.targetLanguage` 需与 `argosTo` 匹配。

**整句翻译管线（引擎无关，`_translateWholeSentence`）**：

1. `splitBlocks` 按空行/代码围栏切块，代码块整块透传；
2. `protectLine` 按 `PROTECT_RULES` 注册表占位保护：行内代码、强调、URL、Windows/UNC/Unix 路径；
   中文目标（`zh`/`zh-TR`）额外保护 CJK 片段（非中文目标不保护，源文里的中文也交给模型翻译）；
   结构前缀（标题/列表/引用）先剥掉、还原时补回；
   占位符形态由 `PLACEHOLDER_STYLES` 注册表选择（codex/angle/brace/bracket，默认 codex），
   模型条目 `placeholder` 字段选形态、管线同源传递：`probe-echo` 实测 qwen 回显 brace 9/20 < codex 11/20
   （missing 0；bracket 缺 5 最差）、hy 全形态 0 回显——两模型条目现统一 brace（token 更短、OOV 负担更低）；
3. 行级 LRU 缓存，键为 `引擎|目标语言|正文`（切引擎或切语言不串缓存）；
4. 送 worker 翻译（行批与碎片词合成**一次**调用：同一 worker 上并发两批会争用槽位，
   喂入后的 erase 会打断在途请求），`options` 带 `{ signal, timeoutMs, targetLanguage }`；
5. 占位符完整性校验（`isUntranslated`/`isIntact`，lib/markdown.js 单点导出，校验/重试/救援/缓存回写共用）：
   缺任一占位 token / 空输出 / 原样吐回的行经 `repairBad` 重试一次；llama+zh 仍失败再逐行 argos 救援
   （占位符串作 OOV 透传）；仍失败回退原文行；重试/救援自身失败只记日志，不覆盖已译结果；
6. 还原占位符 + 补前缀；CJK 目标（zh/zh-TR/yue/ja）合并 CJK 间多余空格；
7. `assembleMarkdown` 组装，`showEnglish` 控制是否逐行附原文（列表项编号只保留一份）。

**llama worker（`lib/llama.js`，OpenAI 兼容 HTTP）**：

- 首用挑本地空闲端口 → spawn `llama-server -m <gguf> --host 127.0.0.1 --port <p> -c <模型上下文> -np <槽数> --jinja --no-webui --kv-unified --slot-save-path <runtime/llama/slot-save>`
  → 轮询 `/health` 200 就绪；空闲 `workerIdleMs` 后回收；切引擎/切模型/改上下文时主动停掉（下次使用按新参数重拉）。
  槽数 = `llamaParallel`（0=自动：按空余内存从 4/2/1 降序推荐；实测 np=6 回退，候选不上 4 以上）；
  llama-server 把 `-c` 按并行槽均分（每槽 = 总量 ÷ 4），defaultContext 因此为 Hy 16384（4096/槽）、
  Qwen 8192（2048/槽）——与旧 np=2 的每槽有效值一致。
  `--kv-unified` 让槽间共享一块 KV 池并启用跨槽 prompt 前缀共享（共享前缀的 prefill 只算一次）。
  `--slot-save-path` 开启槽位动作端点：每次喂入后 `POST /slots/{i} {action:"erase"}` 清空上下文
  （端点未开启/槽缺失静默跳过——清理是增益，不是依赖；目录需已存在，启动前 mkdir）。
- **安全填入（`planFeeds`）**：每槽安全量 = 总上下文 ÷ 槽数 − 64 余量；逐行估算（CJK 每字 1 token、
  其余 4 字符/token，另加 48 token 模板开销）+ `max_tokens` ≤ 安全量的行走并发批，
  超预算的行走串行队列——单序列独占统一 KV 池时可用全池，不被每槽切片挤掉前缀。
  输出顶到 `max_tokens` 的行计入 `truncatedLines`（探针 `scripts/probe-skipped.mjs` 可核）。
- 上下文大小按模型独立保存（`llamaContexts`，可选 2048/4096/8192/16384/32768，均为总窗口）；内存估算
  = 权重文件 + `上下文 × kvBytesPerToken` + 128MiB 固定推理缓冲；KV/token 由架构算得
  （Hy-MT3-1.8B：32 层×4 KV 头×128 = 64KiB；Qwen3-0.6B：28 层×8 KV 头×128 = 112KiB）。
- 提示词由 `lib/languages.js` 的 `buildTranslationPrompt` 构造，官方中文模板 + 目标语言中文全称：
  `将以下文本翻译为{目标语言}，注意只需要输出翻译后的结果，不要额外解释：\n\n{文本}`。
- 逐行并发 `POST /v1/chat/completions`（最多 `-np` 并发，按序拼回）；采样用 Hy-MT3 官方 1.8B 推荐参数
  （temperature 0.7 / top_p 0.6 / top_k 20 / repetition_penalty 1.05）；Qwen3 等带思考的模型关闭
  `enable_thinking`；单行超时 `llamaTimeoutMs`（默认 120s）。
  单行失败只中止同批**在途**请求、该行按未译（空串）返回，交回管线重试 / 救援 / 回退原文；
  整批零产出（进程崩溃、端口不通）才算引擎级失败抛错——不会因一行超时丢掉整块译文。
  同一 worker 上的 `translate()` 内部串行排队，喂入后的槽位 erase 不会落在别人的在途请求上；
  `ensureReady(signal)` 支持取消，模型加载等待期间可中止。
- 实测（i7-13700K，Hy-MT3-1.8B Q4_K_M，40 行批，直连探针）：np=1 743 → np=2 454 → np=4 356 ms/行
  （np=6 回退 603）；单流 decode ~35 tok/s 受内存带宽限制，批处理摊薄权重读取、总吞吐随槽数上升。
  np=4 再配 `--kv-unified` → **312 ms/行、64.8 tok/s**；同 ctx 非统一池只有 525 ms/行、38.5 tok/s
  （-c 16384 非统一时 4×4096 的静态槽缓冲反而拖慢），统一池是提速的关键一环。

**argos 兜底（`lib/argos.js` + `python/worker.py`）**：

- 常驻 Python worker 池（上限默认 4 进程，CTranslate2 单线程分片并发），JSON-lines over stdio；
  首个 worker 起来即证明环境可用，其余按分片需要逐个拉起（不预热整池——省内存与失败重试开销）；
- 只支持 `argosFrom`→`argosTo`（默认 en→zh），目标校验沿用 `spec.targetLanguage` 与 `argosTo` 匹配；
- worker 用自带正则分句器，`python/worker.py` 注入 `stanza` / `minisbd` 空 stub 绕开 argostranslate
  的模块级硬导入（不再安装 AGPL 的 minisbd 与 onnxruntime/torch）。

## 语言 / 目标语言

- 语言表在 `lib/languages.js`（Hy-MT3 官方 102 语种：33 常用 + 5 少数民族/方言 + 64 新增），
  支持别名/BCP-47 归一（`zh-CN`→`zh`、`zh-TW`/`zh-Hant`→`zh-TR`、`en-US`→`en` 等）。
- 插件页目标语言下拉框写 volatile `targetLanguage`；`translate()` 以它作为 llama 路径目标
  （下拉框权威；官方 UI 传入的 `spec.targetLanguage` 只用于 argos 兜底校验）。
- 中文目标（`zh`）遇到中文主导文本直接原样返回，不拉起模型。
- 词典回退已删除：非中文目标若 llama 不可用，直接报错。

## 模型管理（清单 / 下载 / 删除）

模型清单 `lib/llama-models.js`（客户端 `client.js` 镜像一份，`tests/client-data-sync.test.mjs` 校验同步）：

| id | 文件 | 大小 | 许可 | 说明 |
| --- | --- | --- | --- | --- |
| `hy-mt3-1.8b`（默认） | `Hy-MT3-1.8B-Q4_K_M.gguf` | 1,348,432,160 B ≈ 1.35GB | Apache-2.0 | 腾讯混元翻译模型，102 语种，术语/格式指令强 |
| `qwen3-0.6b` | `Qwen3-0.6B-Q4_K_M.gguf` | 396,705,472 B ≈ 397MB | Apache-2.0 | 轻量通用小模型，便于验证链路/低配环境 |

- 运行时位置：**持久运行时目录** `<runtimeRoot>/llama/bin/llama-server(.exe)`（共享，钉 llama.cpp `b13642` CPU 构建，
  约 28MB zip，`gh-proxy.com` 镜像直连优先、GitHub Release 作回退）；模型在 `<runtimeRoot>/llama/models/<file>`，可并存。
  `<runtimeRoot>` = `llamaDir` 显式配置 > 上溯 `cordis.patch.yml` 取 `<profile>/data/dsh-offline-cot-translation/runtime`
  > 回退插件目录 `runtime/`（`lib/llama-install.js` 的 `resolveRuntimeRoot`；旧插件目录 runtime 存在时自动迁移）。
- 插件页逐模型提供「下载 / 删除」（两步确认）与「使用此模型」切换；下载完成后自动把 `llamaModel` 切到该模型
  并按该模型自己的上下文启动 llama-server；删除只删模型文件（列表档位保留可重下），若删的是当前使用模型且
  本地还有其它已装模型则自动切到下一个。动作走 `modelAction` volatile 触发器：
  `llama:<modelId>:<ts>` 安装、`llama-delete:<modelId>:<ts>` 删除；argos 兜底仍用旧格式
  （时间戳 / `delete:<ts>`），解析见 `lib/action.js`。
- argos 兜底的「删除」走纯 Node（`lib/model-install.js` 的 `removeArgosModel`）：只删该语言对的模型包
  （`settings.package_data_dir` 下按 `metadata.json` 的 `from_code`/`to_code` 精确匹配）与
  `<runtimeRoot>/.cache` 里的下载包，**不动共享运行时**（llama 二进制 / 全部 GGUF / python-embed），
  也不杀 llama-server；彻底清空运行时仍跑 `scripts/uninstall-cleanup.{ps1,sh}`。
  拿不到 python 时回退常见包目录（`~/.local/share/argos-translate/packages`、Windows `LOCALAPPDATA`）。
- 状态字段：argos 用 `modelStatus`，llama 用 `llamaStatus`（JSON：`phase/ pct / text / model / installed`，
  `installed` 为逐模型映射）；两个字段的写入、节流、重试、yml 直写补丁在入口里共用同一套
  `_statusChannel` 通道（`lib/status-file.js` 的 `patchModelStatus(text, json, field)` 支持任意字段名）。
  yml 直写回退只写临时文件 + 改名 + 读回校验（不再留 `.statusbak` 备份文件）。
- 探测：启动时分别探测 argos 与 llama 清单安装态；探测不会把进行中的 `running`/`removing` 压回去。
- 断网/自定义环境：`llamaServerPath` / `llamaModelPath` 可指向已有二进制与 GGUF（自定义路径不参与删除）。
  自定义 `llamaModelPath` 时列表里所有模型都判为「已下载」——同一份 GGUF 在起作用，模型列表退化为
  「按哪个模型的上下文/采样/占位符/思考开关跑」的 profile 选择器。

## 配置（`offline-translator` 行）

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `maxTextChars` | `4000` | 单次请求最大 UTF-16 长度（官方 UI 按此分片思考文本） |
| `timeoutMs` | `30000` | argos 整句超时（毫秒） |
| `engine` | `llama` | 翻译引擎（volatile）：`llama` llama 主路径（中文目标自动回退兜底）/ `argos` 仅兜底；旧值 `auto` 等同 llama |
| `showEnglish` | `true` | 双语对照：每段译文下附原文（volatile，即时生效） |
| `uiLang` | `auto` | 插件设置卡界面语言（volatile）：auto = 跟随浏览器语言 / `zh` 中文 / `en` 英文 |
| `llamaModel` | `hy-mt3-1.8b` | 当前使用的 llama 模型 id（volatile；本地多模型切换） |
| `llamaContexts` | `{}` | 各模型上下文大小 JSON 映射 `{"模型id": token数}`（volatile；缺省用模型 defaultContext） |
| `targetLanguage` | `zh` | 目标语言码（volatile；102 语种表内代码/别名） |
| `llamaServerPath` | 空 | 显式指定 llama-server；留空用持久运行时目录 `llama/bin/` |
| `llamaModelPath` | 空 | 显式指定 GGUF；留空用持久运行时目录 `llama/models/<模型文件>` |
| `llamaDir` | 空 | 持久运行时目录（模型/二进制/缓存）；默认 `<profile>/data/dsh-offline-cot-translation/runtime`，卸载不删、重装复用 |
| `llamaTimeoutMs` | `120000` | llama 单行请求超时（毫秒） |
| `llamaThreads` | `0` | llama-server CPU 线程数；0 自适应 |
| `llamaParallel` | `0` | llama-server 并行槽数（-np）；0 = 按空余内存自动推荐（4/2/1）；worker 重启时生效 |
| `llamaStatus` | 空 | llama 状态 JSON（volatile） |
| `argosPython` | 空 | 显式指定能 import argostranslate 的 python（默认探测自带 runtime → PATH） |
| `workerIdleMs` | `1800000` | 常驻 worker 空闲回收（毫秒，llama 与 argos 共用） |
| `workerPoolSize` | `4` | argos worker 池大小 |
| `argosFrom` / `argosTo` | `en` / `zh` | argos 兜底语言对（兜底链路仅 en→zh） |
| `argosModel` | 空 | argos 模型包选择器 |
| `modelAction` | 空 | 模型动作触发器（volatile，见上） |
| `modelStatus` | 空 | argos 状态 JSON（volatile） |

`offline-cot-translation` 行（官方 UI）：`provider: bing`、`targetLanguage: zh`。

## argos 兜底环境准备（可选）

```powershell
pwsh -File scripts\setup-argos.ps1        # Windows：自带 embeddable 运行时建在持久目录 <runtimeRoot>\python-embed
```

```bash
bash scripts/setup-argos.sh               # macOS / Linux：venv 默认建在 <插件目录>\.venv-argos
```

依赖精简为 `argostranslate==1.11.0`、`ctranslate2`、`sentencepiece`、`sacremoses==0.1.1`、`packaging`；
插件页下载按钮走纯 Node 主路径（pip + 模型 zip 解包），与脚本等价。
argos 质量实测（en→zh 1_9，2026-12-22）：**可懂级、非出版级**，多义词有偏义（token → "符号"）。

## 插件详情页 UI（`client.js`）

- 入口 `window.__ModuleLoader__.load({ id: 包名, factory })`，`package.json` 的 `dsh.client` +
  `exports["./client"]` 指认；只用 `React.createElement`；经 `configForms.get('offline-translator')`
  读写 volatile 配置（`showEnglish` / `engine` / `llamaModel` / `llamaContexts` / `targetLanguage`）
  并写 `modelAction` 触发器驱动 Host 安装/删除。
- 卡片内容：双语对照开关 → 翻译引擎下拉（llama / 兜底）→ llama 模式显示目标语言下拉 + 模型列表
  （每模型：上下文档位下拉含内存估算、下载/删除/使用此模型、当前使用标记）；兜底模式显示 argos 模型区。
- 另注册旧版宿主兼容座位 `settings.plugin.item`（`settingsScope` 存在时）。
- **改动 `client.js` 后需整页重载 GUI 才会生效**（客户端模块 shell 启动时加载）。

## cordis 服务类硬约束：禁用 ES 私有成员（#x）

cordis 把服务实例的方法绑定到 proxy 上派发；V8 对类私有成员做品牌检查，经 proxy 调含 `#` 成员会抛
`TypeError: Receiver must be an instance of class OfflineTranslator`。
**约定**：`index.js` 的 `OfflineTranslator` 一律普通方法（`_` 前缀表私有意图）、实例状态普通属性。
回归测试 `tests/proxy-dispatch.test.mjs` 双向钉死。

## 扩展点（开发者）

- 新增 llama 模型：在 `lib/llama-models.js` 追加条目（id/name/note/file/bytes/urls/disableThinking/maxTokens），
  同步 `client.js` 的 `LLAMA_MODELS` 镜像（测试会校验）；下载/删除/选择/状态自动生效。
- 新增目标语言：改 `lib/languages.js`（及客户端 `LANGS` 镜像测试）；提示词自动带语言全称。
- 新增引擎：实现与 `LlamaWorker`/`ArgosPool` 相同的 `ensureReady/translate(lines, options)/stop`，
  在 `translate()` 挂路由、`availableProviders()` 暴露路由；翻译管线与 Markdown 保护无需改动
  （管线行为由调用方显式传入的 `timeoutMs` / `rescue` 决定，不按引擎 id 猜）。
- 换 llama.cpp 构建：`lib/llama-install.js` 的 `LLAMA_BUILD_TAG`；模型源在 `lib/llama-models.js` 的 `urls`。

## 已知局限

- Qwen3-0.6B 是轻量测试档，翻译质量明显弱于 Hy-MT3-1.8B；
- 本地模型输出未经校对；长行/极慢硬件可能触及 `llamaTimeoutMs`；CPU 推理首行含模型加载耗时；
- 仅支持 `targetLanguage` 指定的单一目标；`showEnglish` 附的是原文（不假定源语言）；
- 某一行被模型吞掉占位符会重试一次，再失败回退原文行（宁可不译，不输出幻觉）；
- 插件面板里该服务显示为 "Bing" 路由（官方 UI provider 列表封闭）；
- 无跨会话翻译结果持久化（纯内存 LRU）；
- **不要同时启用官方 `@deepseek-ai/dsh-experimental-cot-translation-bundle`**（同注册 `ctx.translator`）。

## 卸载与恢复

- 卸载：`plugin_manager remove_bundle`（target = `@local/dsh-offline-cot-translation`）；
- 插件目录内 `runtime/`（llama 二进制与模型、argos embed）与 `.cache/` 随目录清理；**持久运行时目录
  `<profile>/data/dsh-offline-cot-translation/{runtime,.cache}` 卸载保留、重装复用**（彻底清空跑清理脚本）；
  argos 模型真身在 `%USERPROFILE%\.local\share\argos-translate`，卸载后跑一次 `scripts/uninstall-cleanup.{ps1,sh}`
  （脚本含持久目录目标：上溯 `cordis.patch.yml` 定位）；
- **完整兜底**：llama-server 的 PID 记录在 `runtime/llama/llama-server.pid`（`lib/llama.js` 的
  `sweepStaleLlamaServer`）——插件启动与每次拉起前先清扫宿主崩溃残留的孤儿进程（tasklist/ps
  核进程名防 pid 复用误杀）；权重下载路径按 sha256 校验（`LLAMA_MODEL_SHA256`），失配自动重下；
  清理脚本先停运行中的进程再删文件（Windows 文件占用）。
- profile 的 `node_modules\@local\dsh-offline-cot-translation` junction 为惰性残留，用非递归
  `cmd /c rmdir "<profile>\node_modules\@local\dsh-offline-cot-translation"` 清理；
- 临时停用：`plugin_manager set_plugin`（enabled=false）；重装：`plugin_manager install_bundle`。

## 测试

```sh
node --test tests/
```

覆盖：语言表/提示词（languages）、路由与回退/缓存隔离（routing）、llama worker 假 HTTP 服务 / 行级降级 /
并发串行化 / 启动取消 / 孤儿清扫（llama）、模型清单/安装探测/删除 + argos 模型删除（llama-models /
model-install）、动作 token（action）、状态补丁（status-file）、Markdown 保护与围栏分块（markdown）、
argos worker 池（argos）、客户端镜像同步（client-data-sync）、proxy 派发（proxy-dispatch）。
**不要把 1.35GB 模型纳入默认测试**；需要真机冒烟时用 Qwen3-0.6B。

## 致谢与许可

- llama.cpp — MIT，<https://github.com/ggml-org/llama.cpp>（二进制运行时下载，不随仓库分发）；
- Hy-MT3-1.8B — Apache-2.0，<https://huggingface.co/tencent/Hy-MT3-1.8B-GGUF>（不随仓库分发）；
- Qwen3-0.6B — Apache-2.0，<https://huggingface.co/unsloth/Qwen3-0.6B-GGUF>（不随仓库分发）；
- argos-translate — MIT/CC0，<https://github.com/argos-translate/argos-translate>（模型包不随插件分发）；
- 官方 CoT 翻译 UI — DeepSeek Harness 内置包（MIT），按原名只读引用。
