// @local/dsh-offline-cot-translation — DSH 客户端部分（Client plugin）。
// 作用：在插件详情页（Plugins → bundle 页面）注册翻译设置卡片：
//   - 双语对照开关 showEnglish；
//   - 翻译引擎选择 engine：llama（多语言整句）或 兜底（argos，仅 en→zh）；
//   - llama 模式：目标语言下拉框 targetLanguage（102 语种）、模型清单（逐模型选上下文大小/下载/删除/切换使用）；
//   - 兜底模式：argos 兜底模型下载/删除。
//
// 为什么需要这个文件：Host 不会从 Host 端 Config 的 schema 自动派生第三方 bundle 的
// 详情页表单——卡片必须由客户端插件自己注册到 `plugins.bundle.config` slot。
//
// 加载契约（与 dsh-tool-resource-gen / dshmarket 一致）：
//   - 入口必须是 window.__ModuleLoader__.load({ id, factory: (require) => {...} })，
//     id 必须等于 package.json 的 name（'@local/dsh-offline-cot-translation'）。
//   - require('react') 由宿主模块表提供（同一 React 实例），不通过 npm 安装；
//     只用 React.createElement，不需要预编译 JSX。
//   - 客户端是独立浏览器模块，无法 import 插件的 ESM；语言表 / 模型清单在此镜像一份，
//     tests/client-data-sync.test.mjs 校验与 lib/languages.js、lib/llama-models.js 一致。
window.__ModuleLoader__.load({
  id: '@local/dsh-offline-cot-translation',
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    var React = require('react')
    var h = React.createElement

    var PACKAGE_NAME = '@local/dsh-offline-cot-translation'
    // 必须与 cordis.patch.yml 里 insert 的 id 一致（Host 用它定位 bundle patch 拥有的 entry）。
    var ENTRY_ID = 'offline-translator'
    var LOCALE_NS = 'offline-cot-translation'
    var CSS_ID = 'dsh-offline-cot-translation/settings-styles'

    // 与 lib/languages.js 同步（code, zh, en）。
    var LANGS = [["zh","中文","Chinese"],["en","英语","English"],["ja","日语","Japanese"],["ko","韩语","Korean"],["fr","法语","French"],["de","德语","German"],["es","西班牙语","Spanish"],["ru","俄语","Russian"],["zh-TR","繁体中文","Traditional Chinese"],["it","意大利语","Italian"],["pt","葡萄牙语","Portuguese"],["ar","阿拉伯语","Arabic"],["th","泰语","Thai"],["vi","越南语","Vietnamese"],["id","印尼语","Indonesian"],["ms","马来语","Malay"],["tl","菲律宾语","Filipino"],["hi","印地语","Hindi"],["tr","土耳其语","Turkish"],["nl","荷兰语","Dutch"],["pl","波兰语","Polish"],["uk","乌克兰语","Ukrainian"],["he","希伯来语","Hebrew"],["bn","孟加拉语","Bengali"],["cs","捷克语","Czech"],["ta","泰米尔语","Tamil"],["fa","波斯语","Persian"],["km","高棉语","Khmer"],["my","缅甸语","Burmese"],["gu","古吉拉特语","Gujarati"],["ur","乌尔都语","Urdu"],["te","泰卢固语","Telugu"],["mr","马拉地语","Marathi"],["bo","藏语","Tibetan"],["mn","传统蒙古语","Traditional Mongolian"],["yue","粤语","Cantonese"],["kk","阿拉伯字母哈萨克语","Arabic Kazakh"],["ug","维吾尔语","Uyghur"],["el","希腊语","Greek"],["cy","威尔士语","Welsh"],["si","僧伽罗语","Sinhala"],["ro","罗马尼亚语","Romanian"],["ca","加泰罗尼亚语","Catalan"],["pa","旁遮普语","Punjabi"],["hu","匈牙利语","Hungarian"],["gl","加利西亚语","Galician"],["sd","信德语","Sindhi"],["bg","保加利亚语","Bulgarian"],["eu","巴斯克语","Basque"],["as","阿萨姆语","Assamese"],["sr","塞尔维亚语","Serbian"],["af","南非荷兰语","Afrikaans"],["or","奥里亚语","Odia"],["hr","克罗地亚语","Croatian"],["lb","卢森堡语","Luxembourgish"],["kn","卡纳达语","Kannada"],["sk","斯洛伐克语","Slovak"],["mt","马耳他语","Maltese"],["ml","马拉雅拉姆语","Malayalam"],["sl","斯洛文尼亚语","Slovenian"],["eo","世界语","Esperanto"],["sa","梵语","Sanskrit"],["sq","阿尔巴尼亚语","Albanian"],["yi","意第绪语","Yiddish"],["lo","老挝语","Lao"],["mk","马其顿语","Macedonian"],["hy","亚美尼亚语","Armenian"],["jv","爪哇语","Javanese"],["be","白俄罗斯语","Belarusian"],["ka","格鲁吉亚语","Georgian"],["su","巽他语","Sundanese"],["lt","立陶宛语","Lithuanian"],["az","阿塞拜疆语","Azerbaijani"],["ceb","宿务语","Cebuano"],["lv","拉脱维亚语","Latvian"],["uz","乌兹别克语","Uzbek"],["war","瓦瑞语","Waray"],["et","爱沙尼亚语","Estonian"],["ky","吉尔吉斯语","Kyrgyz"],["sw","斯瓦希里语","Swahili"],["fi","芬兰语","Finnish"],["tk","土库曼语","Turkmen"],["am","阿姆哈拉语","Amharic"],["sv","瑞典语","Swedish"],["tg","塔吉克语","Tajik"],["so","索马里语","Somali"],["da","丹麦语","Danish"],["tt","鞑靼语","Tatar"],["mg","马达加斯加语","Malagasy"],["nb","挪威语","Norwegian"],["ba","巴什基尔语","Bashkir"],["ht","海地克里奥尔语","Haitian Creole"],["nn","新挪威语","Norwegian Nynorsk"],["ku","库尔德语","Kurdish"],["is","冰岛语","Icelandic"],["ckb","中库尔德语","Central Kurdish"],["ga","爱尔兰语","Irish"],["ps","普什图语","Pashto"],["gd","苏格兰盖尔语","Scottish Gaelic"],["ne","尼泊尔语","Nepali"],["kk-Cyrl","西里尔哈萨克语","Cyrillic Kazakh"],["mn-Cyrl","西里尔蒙古语","Cyrillic Mongolian"]]
    // 与 lib/llama-models.js 同步（id/name/note/bytes/kvBytesPerToken/contexts/defaultContext）。
    var LLAMA_MODELS = [{"id":"hy-mt3-1.8b","name":"Hy-MT3-1.8B","note":"腾讯混元翻译模型，102 语种（推荐）","bytes":1348432160,"kvBytesPerToken":65536,"contexts":[2048,4096,8192,16384,32768],"defaultContext":16384},{"id":"qwen3-0.6b","name":"Qwen3-0.6B","note":"轻量小模型，适合验证链路（质量低于 Hy-MT3）","bytes":396705472,"kvBytesPerToken":114688,"contexts":[2048,4096,8192,16384,32768],"defaultContext":8192}]
    var DEFAULT_LLAMA_MODEL = LLAMA_MODELS[0].id
    // 与 lib/llama-models.js 的 LLAMA_RAM_OVERHEAD_BYTES 保持一致（128 MiB 固定推理缓冲估算）。
    var RAM_OVERHEAD_BYTES = 128 * 1024 * 1024

    // ------------------------------------------------------------------ 文案
    var ZH = {
      title: '离线翻译设置',
      hint: '把模型的思考内容译成中文或其它语言——下载模型后就在本机运行，不联网、不上传内容。',
      saved: '已保存',
      failed: '保存失败',
      loading: '正在读取配置…',
      readOnly: '当前配置为只读（来自 profile 的 bundle patch）',
      showEnglish: '在译文下附原文',
      showEnglishHint: '改动即时生效，无需重启。',
      uiLang: '界面语言',
      uiLangAuto: '跟随系统',
      uiLangZh: '中文',
      uiLangEn: 'English',
      uiLangHint: '跟随系统按浏览器语言显示界面；手动切换即时生效并记住。',
      engineLabel: '翻译引擎',
      engineLlama: 'llama（多语言整句翻译，推荐）',
      engineArgos: '兜底（argos，仅 en→zh）',
      engineHint: 'llama 不可用时，中文目标自动回退 argos。',
      targetLabel: '翻译目标语言',
      targetHint: '非中文目标仅 llama 支持。',
      argosOnlyHint: '兜底仅支持 en→zh；其它语言请用 llama。',
      llamaModelsTitle: 'llama 整句模型',
      llamaModelsHint: '每个模型可单独设置上下文大小：数值越大，能翻译的思考内容越长，占用的内存也越多。下载完自动启用；删除只移除模型文件。',
      contextLabel: '上下文大小',
      weightsLabel: '权重',
      bufferLabel: '推理缓冲',
      totalMemLabel: '总内存',
      memEstPrefix: '内存约 ',
      installed: '已下载',
      notInstalled: '未下载',
      selectedTag: '当前使用',
      useModel: '使用此模型',
      download: '下载',
      downloading: '下载中…',
      remove: '删除',
      removing: '删除中…',
      confirmRemove: '确认删除该模型？',
      failedPrefix: '失败：',
      statusUnknown: '模型状态未知（Host 未推送）。',
      argosTitle: 'argos 兜底整句模型（en→zh）',
      argosMissing: '未检测到 argos 兜底模型（约 67.5MB）。',
      argosReady: '兜底模型已就绪。',
      argosNoPython: '未检测到 Python，无法下载 argos 兜底模型。',
      argosRunning: '正在安装…',
      argosFailed: '安装失败：',
      argosRemoving: '正在删除兜底模型（共享运行时与 llama 模型保留）…',
    }
    var EN = {
      title: 'Offline translation settings',
      hint: 'Translates the reasoning content into Chinese or other languages — download a model and everything runs on your own machine.',
      saved: 'Saved',
      failed: 'Save failed',
      loading: 'Loading configuration…',
      readOnly: 'Configuration is read-only (owned by the profile bundle patch)',
      showEnglish: 'Append original text under translation',
      showEnglishHint: 'Applies immediately.',
      uiLang: 'Interface language',
      uiLangAuto: 'Follow system',
      uiLangZh: 'Chinese',
      uiLangEn: 'English',
      uiLangHint: 'Follow system uses the browser language; a manual switch applies and is remembered.',
      engineLabel: 'Translation engine',
      engineLlama: 'llama (multilingual, recommended)',
      engineArgos: 'Fallback (argos, en→zh only)',
      engineHint: 'Chinese targets fall back to argos when llama is unavailable.',
      targetLabel: 'Target language',
      targetHint: 'Non-Chinese targets require llama.',
      argosOnlyHint: 'Fallback is en→zh only; use llama for other languages.',
      llamaModelsTitle: 'llama sentence models',
      llamaModelsHint: 'Set a context size per model: larger values translate longer reasoning but use more RAM. Downloads activate automatically; removing deletes only the model file.',
      contextLabel: 'Context size',
      weightsLabel: 'weights',
      bufferLabel: 'buffer',
      totalMemLabel: 'total RAM',
      memEstPrefix: 'RAM ~ ',
      installed: 'Installed',
      notInstalled: 'Not installed',
      selectedTag: 'Active',
      useModel: 'Use this model',
      download: 'Download',
      downloading: 'Downloading…',
      remove: 'Remove',
      removing: 'Removing…',
      confirmRemove: 'Remove this model?',
      failedPrefix: 'Failed: ',
      statusUnknown: 'Model status unknown (Host pushes none).',
      argosTitle: 'argos fallback model (en→zh)',
      argosMissing: 'No argos fallback model detected (about 67.5MB).',
      argosReady: 'Fallback model ready.',
      argosNoPython: 'Python not detected — cannot install the argos fallback.',
      argosRunning: 'Installing…',
      argosFailed: 'Install failed: ',
      argosRemoving: 'Removing fallback model (shared runtime and llama models are kept)…',
    }
    function t(snapshot) {
      try {
        var pref = readString(snapshot, 'uiLang', 'auto')
        if (pref === 'zh' || pref === 'en') return pref === 'zh' ? ZH : EN
        return String((typeof navigator !== 'undefined' && navigator.language) || '').toLowerCase().indexOf('zh') === 0 ? ZH : EN
      } catch {
        return EN
      }
    }
    /** 本地乐观运行态（按钮点击后、Host 推新状态前）：按 volatile 字段隔离。 */
    var localRuns = {}

    // ------------------------------------------------------------------ 工具
    /** volatile 字段在 Host 端解析出来可能是 { get() } 引用，统一解包成普通值。 */
    function unwrap(value) {
      if (value && typeof value === 'object' && typeof value.get === 'function') {
        try { return value.get() } catch { return value }
      }
      return value
    }
    /** 生效值优先 snapshot.value，回退 snapshot.base。 */
    function readRaw(snapshot, key) {
      var raw = snapshot && snapshot.value ? unwrap(snapshot.value[key]) : undefined
      if (raw === undefined && snapshot && snapshot.base && typeof snapshot.base === 'object') raw = unwrap(snapshot.base[key])
      return raw
    }
    function readBool(snapshot, key, fallback) {
      var raw = readRaw(snapshot, key)
      return typeof raw === 'boolean' ? raw : fallback
    }
    function readString(snapshot, key, fallback) {
      var raw = readRaw(snapshot, key)
      return typeof raw === 'string' && raw !== '' ? raw : fallback
    }
    /** volatile 状态字段的原始 JSON 串（未解析）；用于比较「Host 是否推了新状态」。 */
    function rawStatus(snapshot, field) {
      var raw = snapshot && snapshot.value ? unwrap(snapshot.value[field]) : undefined
      return typeof raw === 'string' ? raw : ''
    }
    function parseStatus(raw) {
      if (typeof raw !== 'string' || raw === '') return { phase: 'unknown' }
      try {
        var parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' ? parsed : { phase: 'unknown' }
      } catch {
        return { phase: 'unknown' }
      }
    }
    /** 各模型上下文配置映射（llamaContexts JSON）：坏数据按空对象处理。 */
    function readContexts(snapshot) {
      var raw = readRaw(snapshot, 'llamaContexts')
      if (typeof raw !== 'string' || raw === '') return {}
      try {
        var parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch {
        return {}
      }
    }
    function contextFor(model, contexts) {
      var value = Number(contexts[model.id])
      return model.contexts.indexOf(value) >= 0 ? value : model.defaultContext
    }
    function formatSize(bytes) {
      if (typeof bytes !== 'number' || !isFinite(bytes) || bytes <= 0) return ''
      if (bytes >= 1000000000) return (bytes / 1000000000).toFixed(2) + ' GB'
      return Math.round(bytes / 1000000) + ' MB'
    }
    function contextInfo(model, ctx) {
      var kv = ctx * model.kvBytesPerToken
      return { kv: kv, total: model.bytes + kv + RAM_OVERHEAD_BYTES }
    }
    function optionMemoryLabel(model, ctx, dict) {
      var info = contextInfo(model, ctx)
      return ctx + '（KV ' + formatSize(info.kv) + ' · ' + dict.memEstPrefix + formatSize(info.total) + '）'
    }
    function memoryBreakdown(model, ctx, dict) {
      var info = contextInfo(model, ctx)
      return dict.weightsLabel + ' ' + formatSize(model.bytes)
        + ' + KV ' + formatSize(info.kv)
        + ' + ' + dict.bufferLabel + ' ' + formatSize(RAM_OVERHEAD_BYTES)
        + ' ≈ ' + dict.totalMemLabel + ' ' + formatSize(info.total)
    }
    /** 本地乐观态：Host 推来新状态（原值变化）或 180s 超时后解除。 */
    function activeRun(field, currentRaw) {
      var run = localRuns[field]
      if (!run) return null
      if (run.before !== currentRaw || Date.now() - run.at > 180000) {
        delete localRuns[field]
        return null
      }
      return run
    }

    function injectStyles(id, css) {
      if (typeof document === 'undefined') return
      try {
        if (document.querySelector('style[data-plugin-css=' + JSON.stringify(id) + ']') !== null) return
        var style = document.createElement('style')
        style.dataset.plugin = PACKAGE_NAME
        style.dataset.pluginCss = id
        style.textContent = css
        document.head.appendChild(style)
      } catch {
        /* 样式注入失败不影响功能 */
      }
    }

    // ------------------------------------------------------------------ 卡片
    function SettingsCard(props) {
      var subscribe = React.useCallback((listener) => props.settings.subscribe(listener), [props.settings])
      var getSnapshot = React.useCallback(() => props.settings.getSnapshot(), [props.settings])
      var snapshot = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      // 本地乐观态刷新扳机（localRuns 是模块级变量；点击/定时清除后手动重绘）。
      var tickState = React.useState(0)
      var setTick = tickState[1]
      var refresh = React.useCallback(function () { setTick(function (n) { return n + 1 }) }, [])
      var busyState = React.useState('')
      var busyKey = busyState[0]
      var setBusy = busyState[1]
      var noteState = React.useState('')
      var note = noteState[0]
      var setNote = noteState[1]
      React.useEffect(function () {
        // 本地乐观态超时/新状态到达后需要重绘，低频轮询即可（仅在有 localRuns 时有事可做）。
        var timer = setInterval(function () { if (Object.keys(localRuns).length > 0) refresh() }, 1000)
        return function () { clearInterval(timer) }
      }, [refresh])

      var dict = t(snapshot)
      if (props.view === 'summary') return null
      if (!snapshot || snapshot.status !== 'ready') return h('div', { className: 'oct_card', key: 'loading' }, dict.loading)

      var writable = snapshot.writable !== false
      var busy = busyKey !== ''

      async function saveField(key, next) {
        if (!writable || busy) return
        setBusy(key)
        setNote('')
        var ok = false
        try {
          var result = await props.settings.set(key, next)
          ok = result !== false
          if (ok) ok = readRaw(props.settings.getSnapshot(), key) === next
        } catch {
          ok = false
        }
        setBusy('')
        setNote(ok ? dict.saved : dict.failed)
      }

      function writeAction(field, token, kind, modelId) {
        try {
          // 写入失败（只读配置 / 座位陈旧）不阻断反馈：状态行由 Host 推送兜底。
          var pending = props.settings.set('modelAction', token)
          if (pending && typeof pending.then === 'function') pending.then(null, function () {})
          localRuns[field] = { before: rawStatus(snapshot, field), at: Date.now(), kind: kind, modelId: modelId || '' }
          refresh()
        } catch {
          /* 写入失败由状态行兜底 */
        }
      }

      var children = []
      children.push(
        h('div', { className: 'oct_head', key: 'head' }, [
          h('span', { className: 'oct_name', key: 'title' }, dict.title),
          h('span', { className: 'oct_desc', key: 'desc' }, dict.hint),
        ]),
      )
      if (!writable) children.push(h('output', { className: 'oct_readonly', key: 'ro' }, dict.readOnly))

      // 前 4 项（双语对照 / 界面语言 / 翻译引擎 / 目标语言）内容较少 → 合并成 2×2 网格；
      // 模型清单与 argos 区保持原整宽布局。argos 模式无目标语言卡，网格只剩 3 格。
      var gridCards = []

      // 双语对照
      var showEnglish = readBool(snapshot, 'showEnglish', true)
      gridCards.push(h('div', { className: 'oct_model', key: 'bilingual' }, [
        h('label', { className: 'oct_toggle', key: 'bilingual-row' }, [
          h('input', {
            key: 'cb', type: 'checkbox', className: 'oct_check', checked: showEnglish,
            disabled: !writable || busy,
            onChange: (event) => void saveField('showEnglish', Boolean(event.target.checked)),
          }),
          h('span', { key: 'lbl', className: 'oct_label' }, dict.showEnglish),
        ]),
        h('span', { key: 'bilingual-hint', className: 'oct_note' }, dict.showEnglishHint),
      ]))

      // 界面语言：跟随系统 / 中文 / English（volatile uiLang，切换即时生效并持久）
      var uiLangVal = readString(snapshot, 'uiLang', 'auto')
      gridCards.push(h('div', { key: 'uilang', className: 'oct_model' }, [
        h('label', { className: 'oct_field', key: 'uilang-row' }, [
          h('span', { className: 'oct_label', key: 'l' }, dict.uiLang),
          h('select', {
            key: 's', className: 'oct_select',
            value: uiLangVal === 'zh' || uiLangVal === 'en' ? uiLangVal : 'auto',
            disabled: !writable || busy,
            onChange: function (event) { void saveField('uiLang', event.target.value) },
          }, [
            h('option', { key: 'auto', value: 'auto' }, dict.uiLangAuto),
            h('option', { key: 'zh', value: 'zh' }, dict.uiLangZh),
            h('option', { key: 'en', value: 'en' }, dict.uiLangEn),
          ]),
        ]),
        h('span', { key: 'uilang-hint', className: 'oct_note' }, dict.uiLangHint),
      ]))

      // 引擎选择：llama / 兜底 argos
      var engineRaw = readString(snapshot, 'engine', 'llama').toLowerCase()
      var engine = engineRaw === 'argos' ? 'argos' : 'llama'
      gridCards.push(h('div', { key: 'engine', className: 'oct_model' }, [
        h('div', { key: 'ehead', className: 'oct_mhead' }, dict.engineLabel),
        h('label', { className: 'oct_field', key: 'engine-row' }, [
          h('select', {
            key: 's', className: 'oct_select', value: engine, disabled: !writable || busy,
            onChange: function (event) { void saveField('engine', event.target.value) },
          }, [
            h('option', { key: 'llama', value: 'llama' }, dict.engineLlama),
            h('option', { key: 'argos', value: 'argos' }, dict.engineArgos),
          ]),
        ]),
        h('span', { key: 'ehint', className: 'oct_note' }, dict.engineHint),
      ]))

      var selectedModel = readString(snapshot, 'llamaModel', DEFAULT_LLAMA_MODEL)
      var targetLang = readString(snapshot, 'targetLanguage', 'zh')
      var llamaStatusRaw = rawStatus(snapshot, 'llamaStatus')
      var llamaStatus = parseStatus(llamaStatusRaw)
      var installedMap = (llamaStatus && llamaStatus.installed && typeof llamaStatus.installed === 'object') ? llamaStatus.installed : {}
      var llamaRun = activeRun('llamaStatus', llamaStatusRaw)
      // Host 正在执行任一模型的下载/删除时，其它模型的操作按钮一并禁用（Host 同一时刻只跑一个动作）。
      var hostBusy = llamaStatus.phase === 'running' || llamaStatus.phase === 'removing'
      // 自动使用：选中模型未安装且清单内恰好装了一个 → 当前使用标记落到那一个（与 Host 端 _llamaModelEntry 回退一致）。
      if (engine === 'llama' && installedMap[selectedModel] !== true) {
        var installedIds = Object.keys(installedMap).filter(function (id) { return installedMap[id] === true })
        if (installedIds.length === 1) selectedModel = installedIds[0]
      }

      if (engine === 'llama') {
        // 目标语言
        var targetOptions = LANGS.map(function (lang) {
          return h('option', { key: lang[0], value: lang[0] }, dict === ZH ? lang[1] : lang[2])
        })
        gridCards.push(h('div', { key: 'lang', className: 'oct_model' }, [
          h('label', { className: 'oct_field', key: 'lang-row' }, [
            h('span', { className: 'oct_label', key: 'l' }, dict.targetLabel),
            h('select', {
              key: 's', className: 'oct_select',
              value: LANGS.some(function (l) { return l[0] === targetLang; }) ? targetLang : 'zh',
              disabled: !writable || busy,
              onChange: function (event) { void saveField('targetLanguage', event.target.value) },
            }, targetOptions),
          ]),
          h('span', { key: 'thint', className: 'oct_note' }, dict.targetHint),
        ]))

        // 前 4 项进 2×2 网格；模型清单 / argos 区随后，保持整宽。
        children.push(h('div', { className: 'oct_grid2', key: 'grid2' }, gridCards))

        // llama 模型清单：逐模型上下文档位 + 下载/删除 + 切换使用
        var contexts = readContexts(snapshot)
        var llamaNodes = [
          h('div', { className: 'oct_mhead', key: 'head' }, dict.llamaModelsTitle),
          h('span', { className: 'oct_note', key: 'hint' }, dict.llamaModelsHint),
        ]
        if (llamaStatus.phase === 'unknown') llamaNodes.push(h('span', { key: 'unk', className: 'oct_note' }, dict.statusUnknown))
        LLAMA_MODELS.forEach(function (model) {
          var isInstalled = installedMap[model.id] === true
          var active = model.id === selectedModel
          var ctx = contextFor(model, contexts)
          var localActing = llamaRun && llamaRun.modelId === model.id ? llamaRun : null
          var hostActing = llamaStatus.model === model.id && (llamaStatus.phase === 'running' || llamaStatus.phase === 'removing' || llamaStatus.phase === 'failed')
          var isRunning = Boolean(localActing && localActing.kind === 'install') || (hostActing && llamaStatus.phase === 'running')
          var isRemoving = Boolean(localActing && localActing.kind === 'remove') || (hostActing && llamaStatus.phase === 'removing')
          var isFailed = !localActing && hostActing && llamaStatus.phase === 'failed'
          var line
          if (isRunning) {
            var pct = typeof llamaStatus.pct === 'number' && llamaStatus.model === model.id ? llamaStatus.pct : 0
            line = dict.downloading + (pct > 0 ? ' ' + pct.toFixed(0) + '%' : '') + (llamaStatus.model === model.id && llamaStatus.text ? ' · ' + llamaStatus.text : '')
          } else if (isRemoving) {
            line = dict.removing
          } else if (isFailed) {
            line = dict.failedPrefix + (llamaStatus.text || '?')
          } else {
            line = isInstalled ? dict.installed : dict.notInstalled
          }
          var ctxOptions = model.contexts.map(function (size) {
            return h('option', { key: String(size), value: String(size) }, optionMemoryLabel(model, size, dict))
          })
          var rowChildren = [
            h('div', { className: 'oct_mleft', key: 'left' }, [
              h('div', { className: 'oct_model_title', key: 'name' }, [
                h('span', { key: 'n', className: 'oct_mname' }, model.name),
                h('span', { key: 's', className: 'oct_mmeta' }, formatSize(model.bytes) + ' · ' + model.note),
                active ? h('span', { key: 'a', className: 'oct_tag' }, dict.selectedTag) : null,
              ]),
              h('label', { className: 'oct_field', key: 'ctx' }, [
                h('span', { className: 'oct_label', key: 'l' }, dict.contextLabel),
                h('select', {
                  key: 's', className: 'oct_select', value: String(ctx), disabled: !writable || busy,
                  onChange: function (event) {
                    var next = {}
                    Object.keys(contexts).forEach(function (key) { next[key] = contexts[key] })
                    next[model.id] = Number(event.target.value)
                    void saveField('llamaContexts', JSON.stringify(next))
                  },
                }, ctxOptions),
              ]),
              h('span', { key: 'mem', className: 'oct_note oct_mmem' }, memoryBreakdown(model, ctx, dict)),
            ]),
            h('div', { className: 'oct_model_actions', key: 'actions' }, [
              h('span', { key: 'state', className: 'oct_note' }, line),
              !isInstalled
                ? h('button', {
                    key: 'dl', type: 'button', className: 'oct_btn',
                    disabled: !writable || busy || isRunning || isRemoving || hostBusy || Boolean(llamaRun),
                    onClick: function () {
                      if (!writable || busy || isRunning || isRemoving || hostBusy || llamaRun) return
                      writeAction('llamaStatus', 'llama:' + model.id + ':' + Date.now(), 'install', model.id)
                    },
                  }, isRunning ? dict.downloading : dict.download)
                : null,
              isInstalled && !active
                ? h('button', {
                    key: 'use', type: 'button', className: 'oct_btn oct_btn_plain',
                    disabled: !writable || busy || isRunning || isRemoving || hostBusy || Boolean(llamaRun),
                    onClick: function () { void saveField('llamaModel', model.id) },
                  }, dict.useModel)
                : null,
              isInstalled || isRemoving
                ? h(ConfirmButton, {
                    key: 'rm', label: dict.remove, confirmLabel: dict.confirmRemove, busyLabel: dict.removing,
                    removing: isRemoving, disabled: !writable || busy || hostBusy || Boolean(llamaRun),
                    onConfirm: function () {
                      if (isRemoving || llamaRun) return
                      writeAction('llamaStatus', 'llama-delete:' + model.id + ':' + Date.now(), 'remove', model.id)
                    },
                  })
                : null,
            ]),
          ]
          llamaNodes.push(h('div', { key: 'm-' + model.id, className: 'oct_model_row' }, rowChildren))
        })
        children.push(h('div', { key: 'llama-models', className: 'oct_model' }, llamaNodes))
      } else {
        children.push(h('div', { className: 'oct_grid2', key: 'grid2' }, gridCards))
        // 兜底引擎：argos 模型区
        children.push(h('span', { key: 'argos-hint', className: 'oct_note' }, dict.argosOnlyHint))
        var argosRaw = rawStatus(snapshot, 'modelStatus')
        var argosStatus = parseStatus(argosRaw)
        var argosPhase = argosStatus.phase || 'unknown'
        var argosPct = typeof argosStatus.pct === 'number' && isFinite(argosStatus.pct) ? Math.max(0, Math.min(100, argosStatus.pct)) : 0
        var argosText = typeof argosStatus.text === 'string' ? argosStatus.text : ''
        var argosRun = activeRun('modelStatus', argosRaw)
        var argosRunning = argosPhase === 'running' || (argosRun && argosRun.kind === 'install')
        var argosRemoving = argosPhase === 'removing' || (argosRun && argosRun.kind === 'delete')
        var argosNoPython = argosPhase === 'no-python'
        var argosLine
        if (argosRun) {
          argosLine = argosRun.kind === 'delete'
            ? dict.argosRemoving
            : dict.argosRunning + (argosPct > 0 ? ' ' + argosPct.toFixed(0) + '%' : '') + (argosText ? ' · ' + argosText : '')
        } else if (argosPhase === 'missing') argosLine = dict.argosMissing
        else if (argosPhase === 'ready') argosLine = dict.argosReady
        else if (argosPhase === 'failed') argosLine = dict.argosFailed + (argosText || '?')
        else if (argosNoPython) argosLine = dict.argosNoPython
        else if (argosPhase === 'removing') argosLine = dict.argosRemoving
        else if (argosPhase === 'unknown') argosLine = dict.statusUnknown
        else argosLine = dict.argosRunning + (argosPct > 0 ? ' ' + argosPct.toFixed(0) + '%' : '') + (argosText ? ' · ' + argosText : '')
        var argosButtons = [
          h('button', {
            key: 'btn', type: 'button', className: 'oct_btn',
            disabled: !writable || argosRunning || argosRemoving || argosNoPython || argosPhase === 'ready',
            onClick: function () {
              if (!writable || argosRunning || argosRemoving || argosNoPython || argosPhase === 'ready') return
              writeAction('modelStatus', String(Date.now()), 'install', '')
            },
          }, argosRunning ? dict.downloading : dict.download),
        ]
        if (argosPhase === 'ready' || argosRemoving) {
          argosButtons.push(h(ConfirmButton, {
            key: 'rm', label: dict.remove, confirmLabel: dict.confirmRemove, busyLabel: dict.removing,
            removing: argosRemoving, disabled: !writable || argosRunning,
            onConfirm: function () {
              writeAction('modelStatus', 'delete:' + Date.now(), 'delete', '')
            },
          }))
        }
        children.push(h('div', { key: 'argos-model', className: 'oct_model' }, [
          h('div', { className: 'oct_mhead', key: 'mhead' }, dict.argosTitle),
          h('span', { key: 'mstat', className: 'oct_note' }, argosLine),
          h('div', { key: 'btnrow', className: 'oct_btnrow' }, argosButtons),
        ]))
      }

      if (note) children.push(h('span', { key: 'note', className: 'oct_note' }, note))
      return h('div', { className: 'oct_card' }, children)
    }

    /** 两步确认按钮：第一步变确认文案，第二步触发 onConfirm。 */
    function ConfirmButton(props) {
      var confirmState = React.useState(false)
      var confirm = confirmState[0]
      var setConfirm = confirmState[1]
      if (props.removing) {
        return h('button', { type: 'button', className: 'oct_btn oct_btn_danger', disabled: true }, props.busyLabel)
      }
      return h('button', {
        type: 'button',
        className: 'oct_btn oct_btn_danger',
        disabled: props.disabled,
        onClick: function () {
          if (props.disabled) return
          if (!confirm) {
            setConfirm(true)
            return
          }
          setConfirm(false)
          props.onConfirm()
        },
      }, confirm ? props.confirmLabel : props.label)
    }

    var STYLES = `
    .oct_card{--oct-label-w:64px;display:flex;flex-direction:column;gap:10px;padding:16px;border-radius:12px;border:1px solid var(--dsw-alias-border-l3,#e5e8ef);background:var(--dsw-alias-bg-layer-3,#fff)}
.oct_head{display:flex;flex-direction:column;gap:4px}
.oct_name{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1d24)}
.oct_desc{font-size:12px;line-height:1.5;color:var(--dsw-alias-label-tertiary,#7d8798)}
.oct_readonly{font-size:12px;color:var(--dsw-alias-label-secondary,#5b6472)}
.oct_toggle{display:flex;align-items:center;gap:8px;cursor:pointer;width:fit-content}
.oct_check{width:16px;height:16px;margin:0;cursor:pointer;accent-color:var(--dsw-alias-brand-primary,#4d6bfe)}
.oct_toggle input:disabled{cursor:default;opacity:.6}
.oct_label{font-size:13px;color:var(--dsw-alias-label-primary,#1a1d24)}
.oct_note{font-size:12px;color:var(--dsw-alias-label-secondary,#5b6472)}
    .oct_field{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .oct_field>.oct_label{flex:0 0 auto;min-width:var(--oct-label-w);text-align:right}
.oct_select{padding:5px 8px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,#e5e8ef);background:var(--dsw-alias-bg-layer-3,#fff);color:var(--dsw-alias-label-primary,#1a1d24);font-size:12px;max-width:420px}
.oct_model{display:flex;flex-direction:column;gap:8px;border:1px solid var(--dsw-alias-border-l3,#e5e8ef);border-radius:10px;padding:12px;background:var(--dsw-alias-bg-layer-2,rgba(127,127,127,.04))}
.oct_grid2{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.oct_grid2 .oct_field{flex-direction:column;align-items:stretch;gap:5px}
.oct_grid2 .oct_field>.oct_label{min-width:0;text-align:left}
.oct_grid2 .oct_select{max-width:none;width:100%}
.oct_mhead{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1d24)}
.oct_model_row{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:4px 16px;align-items:start;padding:10px 0;border:0;border-top:1px solid var(--dsw-alias-border-l3,#e5e8ef)}
    .oct_mleft{display:flex;flex-direction:column;gap:6px;min-width:0}
    .oct_mmem{margin-left:calc(var(--oct-label-w) + 8px);font-size:11px;line-height:1.45}
.oct_model_title{display:flex;flex-wrap:wrap;align-items:center;gap:6px}
.oct_mname{font-size:13px;font-weight:600;color:var(--dsw-alias-label-primary,#1a1d24)}
.oct_mmeta{font-size:12px;color:var(--dsw-alias-label-secondary,#5b6472)}
.oct_tag{font-size:11px;padding:1px 6px;border-radius:999px;background:var(--dsw-alias-brand-primary,#4d6bfe);color:#fff}
    .oct_model_actions{display:flex;flex-direction:column;align-items:flex-end;gap:6px}
    .oct_model_actions>.oct_note{text-align:right}
.oct_btn{padding:6px 14px;border-radius:8px;border:1px solid var(--dsw-alias-border-l3,#e5e8ef);background:var(--dsw-alias-brand-primary,#4d6bfe);color:#fff;font-size:12px;cursor:pointer}
.oct_btn_plain{background:transparent;color:var(--dsw-alias-label-primary,#1a1d24)}
.oct_btn:disabled{opacity:.5;cursor:default}
.oct_btnrow{display:flex;gap:8px;flex-wrap:wrap}
.oct_btnrow .oct_btn{align-self:center}
.oct_btn_danger{background:transparent;color:var(--dsw-alias-danger-primary,#d64545);border-color:var(--dsw-alias-danger-border,#e8b4b4)}
    @media (max-width:560px){
      .oct_grid2{grid-template-columns:1fr}
      .oct_model_row{grid-template-columns:1fr}
      .oct_model_actions{align-items:flex-start}
      .oct_mmem{margin-left:0}
    }
`

    // ---------------------------------------------------------------- 注册
    /** 在一个已经能拿到 settings 的 ctx 上，把卡片注册到指定 slot。 */
    function registerSeat(hostCtx, slotName, key, settings) {
      hostCtx.slots.inject(slotName, () =>
        hostCtx.slots.register(
          {
            name: slotName,
            key: key,
            locale: LOCALE_NS,
            inject: () => ({ settings: settings }),
          },
          SettingsCard,
        ),
      )
    }

    function isValidSettings(settings) {
      return (
        !!settings &&
        typeof settings.subscribe === 'function' &&
        typeof settings.getSnapshot === 'function' &&
        typeof settings.set === 'function'
      )
    }

    /** configForms.get(ENTRY_ID) 可能返回 undefined（宿主不认识这个 entry）——直接不注册。 */
    function settingsOf(forms) {
      if (!forms || typeof forms.get !== 'function') return undefined
      var settings
      try {
        settings = forms.get(ENTRY_ID)
      } catch {
        settings = undefined
      }
      return isValidSettings(settings) ? settings : undefined
    }

    function mount(ctx) {
      injectStyles(CSS_ID, STYLES)

      // bundle 详情页配置卡片：key 必须是 bundle 的 package.json name。
      ctx.inject(['configForms'], (formsCtx) => {
        var settings = settingsOf(formsCtx.get('configForms'))
        if (!settings) {
          try {
            console.warn('[@local/dsh-offline-cot-translation] configForms 没有 entry "' + ENTRY_ID + '"，设置卡片未注册')
          } catch {
            /* ignore */
          }
          return
        }
        registerSeat(formsCtx, 'plugins.bundle.config', PACKAGE_NAME, settings)
      })

      // 旧版 Host 兼容座位（0.1.7 之前）：settings 列表里的一项。
      ctx.inject(['settingsScope'], (scopeCtx) => {
        scopeCtx.inject(['configForms'], (formsCtx) => {
          var settings = settingsOf(formsCtx.get('configForms'))
          if (!settings) return
          registerSeat(scopeCtx, 'settings.plugin.item', LOCALE_NS, settings)
        })
      })
    }

    var inject = ['slots']
    var name = PACKAGE_NAME
    function apply(ctx) {
      // 模块加载器在启动路径上跑 factory：一个插件 throw 会拖垮整个 app，
      // 所以这里必须把任何注册失败就地吞掉。
      try {
        mount(ctx)
      } catch (error) {
        try {
          console.error('[@local/dsh-offline-cot-translation] client mount failed, settings card disabled:', error)
        } catch {
          /* ignore */
        }
      }
    }

    module.exports = { apply: apply, inject: inject, name: name }
    return module.exports
  },
})
