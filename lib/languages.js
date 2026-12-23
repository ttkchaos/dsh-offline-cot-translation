/**
 * 目标语言表与提示词构造（纯逻辑层，可独立单测）。
 *
 * 数据源：tencent/Hy-MT3-1.8B 官方模型卡「支持的语种」表（102 语种），
 * 中文名直接作为 Hy-MT3 中文提示词里的 target_lang 全称（官方要求用全称，
 * 中文提示用中文全称）。
 *
 * 同时为兜底引擎提供判定：argos 兜底只支持英→中，中文目标才启用
 * CJK 占位保护与中文排版合并。
 */

/** @typedef {{ code: string, zh: string, en: string }} LanguageEntry */

/** 官方 102 语种（33 常用 + 5 少数民族/方言 + 64 新增），顺序沿用模型卡。 */
export const LANGUAGES = Object.freeze([
  // 33 常用
  { code: 'zh', zh: '中文', en: 'Chinese' },
  { code: 'en', zh: '英语', en: 'English' },
  { code: 'ja', zh: '日语', en: 'Japanese' },
  { code: 'ko', zh: '韩语', en: 'Korean' },
  { code: 'fr', zh: '法语', en: 'French' },
  { code: 'de', zh: '德语', en: 'German' },
  { code: 'es', zh: '西班牙语', en: 'Spanish' },
  { code: 'ru', zh: '俄语', en: 'Russian' },
  { code: 'zh-TR', zh: '繁体中文', en: 'Traditional Chinese' },
  { code: 'it', zh: '意大利语', en: 'Italian' },
  { code: 'pt', zh: '葡萄牙语', en: 'Portuguese' },
  { code: 'ar', zh: '阿拉伯语', en: 'Arabic' },
  { code: 'th', zh: '泰语', en: 'Thai' },
  { code: 'vi', zh: '越南语', en: 'Vietnamese' },
  { code: 'id', zh: '印尼语', en: 'Indonesian' },
  { code: 'ms', zh: '马来语', en: 'Malay' },
  { code: 'tl', zh: '菲律宾语', en: 'Filipino' },
  { code: 'hi', zh: '印地语', en: 'Hindi' },
  { code: 'tr', zh: '土耳其语', en: 'Turkish' },
  { code: 'nl', zh: '荷兰语', en: 'Dutch' },
  { code: 'pl', zh: '波兰语', en: 'Polish' },
  { code: 'uk', zh: '乌克兰语', en: 'Ukrainian' },
  { code: 'he', zh: '希伯来语', en: 'Hebrew' },
  { code: 'bn', zh: '孟加拉语', en: 'Bengali' },
  { code: 'cs', zh: '捷克语', en: 'Czech' },
  { code: 'ta', zh: '泰米尔语', en: 'Tamil' },
  { code: 'fa', zh: '波斯语', en: 'Persian' },
  { code: 'km', zh: '高棉语', en: 'Khmer' },
  { code: 'my', zh: '缅甸语', en: 'Burmese' },
  { code: 'gu', zh: '古吉拉特语', en: 'Gujarati' },
  { code: 'ur', zh: '乌尔都语', en: 'Urdu' },
  { code: 'te', zh: '泰卢固语', en: 'Telugu' },
  { code: 'mr', zh: '马拉地语', en: 'Marathi' },
  // 5 少数民族语言与方言
  { code: 'bo', zh: '藏语', en: 'Tibetan' },
  { code: 'mn', zh: '传统蒙古语', en: 'Traditional Mongolian' },
  { code: 'yue', zh: '粤语', en: 'Cantonese' },
  { code: 'kk', zh: '阿拉伯字母哈萨克语', en: 'Arabic Kazakh' },
  { code: 'ug', zh: '维吾尔语', en: 'Uyghur' },
  // 64 新增
  { code: 'el', zh: '希腊语', en: 'Greek' },
  { code: 'cy', zh: '威尔士语', en: 'Welsh' },
  { code: 'si', zh: '僧伽罗语', en: 'Sinhala' },
  { code: 'ro', zh: '罗马尼亚语', en: 'Romanian' },
  { code: 'ca', zh: '加泰罗尼亚语', en: 'Catalan' },
  { code: 'pa', zh: '旁遮普语', en: 'Punjabi' },
  { code: 'hu', zh: '匈牙利语', en: 'Hungarian' },
  { code: 'gl', zh: '加利西亚语', en: 'Galician' },
  { code: 'sd', zh: '信德语', en: 'Sindhi' },
  { code: 'bg', zh: '保加利亚语', en: 'Bulgarian' },
  { code: 'eu', zh: '巴斯克语', en: 'Basque' },
  { code: 'as', zh: '阿萨姆语', en: 'Assamese' },
  { code: 'sr', zh: '塞尔维亚语', en: 'Serbian' },
  { code: 'af', zh: '南非荷兰语', en: 'Afrikaans' },
  { code: 'or', zh: '奥里亚语', en: 'Odia' },
  { code: 'hr', zh: '克罗地亚语', en: 'Croatian' },
  { code: 'lb', zh: '卢森堡语', en: 'Luxembourgish' },
  { code: 'kn', zh: '卡纳达语', en: 'Kannada' },
  { code: 'sk', zh: '斯洛伐克语', en: 'Slovak' },
  { code: 'mt', zh: '马耳他语', en: 'Maltese' },
  { code: 'ml', zh: '马拉雅拉姆语', en: 'Malayalam' },
  { code: 'sl', zh: '斯洛文尼亚语', en: 'Slovenian' },
  { code: 'eo', zh: '世界语', en: 'Esperanto' },
  { code: 'sa', zh: '梵语', en: 'Sanskrit' },
  { code: 'sq', zh: '阿尔巴尼亚语', en: 'Albanian' },
  { code: 'yi', zh: '意第绪语', en: 'Yiddish' },
  { code: 'lo', zh: '老挝语', en: 'Lao' },
  { code: 'mk', zh: '马其顿语', en: 'Macedonian' },
  { code: 'hy', zh: '亚美尼亚语', en: 'Armenian' },
  { code: 'jv', zh: '爪哇语', en: 'Javanese' },
  { code: 'be', zh: '白俄罗斯语', en: 'Belarusian' },
  { code: 'ka', zh: '格鲁吉亚语', en: 'Georgian' },
  { code: 'su', zh: '巽他语', en: 'Sundanese' },
  { code: 'lt', zh: '立陶宛语', en: 'Lithuanian' },
  { code: 'az', zh: '阿塞拜疆语', en: 'Azerbaijani' },
  { code: 'ceb', zh: '宿务语', en: 'Cebuano' },
  { code: 'lv', zh: '拉脱维亚语', en: 'Latvian' },
  { code: 'uz', zh: '乌兹别克语', en: 'Uzbek' },
  { code: 'war', zh: '瓦瑞语', en: 'Waray' },
  { code: 'et', zh: '爱沙尼亚语', en: 'Estonian' },
  { code: 'ky', zh: '吉尔吉斯语', en: 'Kyrgyz' },
  { code: 'sw', zh: '斯瓦希里语', en: 'Swahili' },
  { code: 'fi', zh: '芬兰语', en: 'Finnish' },
  { code: 'tk', zh: '土库曼语', en: 'Turkmen' },
  { code: 'am', zh: '阿姆哈拉语', en: 'Amharic' },
  { code: 'sv', zh: '瑞典语', en: 'Swedish' },
  { code: 'tg', zh: '塔吉克语', en: 'Tajik' },
  { code: 'so', zh: '索马里语', en: 'Somali' },
  { code: 'da', zh: '丹麦语', en: 'Danish' },
  { code: 'tt', zh: '鞑靼语', en: 'Tatar' },
  { code: 'mg', zh: '马达加斯加语', en: 'Malagasy' },
  { code: 'nb', zh: '挪威语', en: 'Norwegian' },
  { code: 'ba', zh: '巴什基尔语', en: 'Bashkir' },
  { code: 'ht', zh: '海地克里奥尔语', en: 'Haitian Creole' },
  { code: 'nn', zh: '新挪威语', en: 'Norwegian Nynorsk' },
  { code: 'ku', zh: '库尔德语', en: 'Kurdish' },
  { code: 'is', zh: '冰岛语', en: 'Icelandic' },
  { code: 'ckb', zh: '中库尔德语', en: 'Central Kurdish' },
  { code: 'ga', zh: '爱尔兰语', en: 'Irish' },
  { code: 'ps', zh: '普什图语', en: 'Pashto' },
  { code: 'gd', zh: '苏格兰盖尔语', en: 'Scottish Gaelic' },
  { code: 'ne', zh: '尼泊尔语', en: 'Nepali' },
  { code: 'kk-Cyrl', zh: '西里尔哈萨克语', en: 'Cyrillic Kazakh' },
  { code: 'mn-Cyrl', zh: '西里尔蒙古语', en: 'Cyrillic Mongolian' },
])

export const DEFAULT_TARGET = 'zh'

/** 常见 BCP-47 变体或简写 → 官方语言码。 */
const ALIASES = Object.freeze({
  'cmn': 'zh',
  'zh-cn': 'zh',
  'zh-hans': 'zh',
  'zh-hans-cn': 'zh',
  'zh-sg': 'zh',
  'zh-tw': 'zh-TR',
  'zh-hk': 'zh-TR',
  'zh-mo': 'zh-TR',
  'zh-hant': 'zh-TR',
  'zh-hant-tw': 'zh-TR',
})

const BY_LOWER_CODE = new Map(LANGUAGES.map((entry) => [entry.code.toLowerCase(), entry]))

/**
 * 把外部语言标识归一为官方语言码：先查别名，再精确匹配；带地区后缀
 * （en-US / ja-JP / pt-BR 等）时退回基础语言码。无法识别返回 null。
 */
export function normalizeLanguageCode(input) {
  if (typeof input !== 'string') return null
  const raw = input.trim()
  if (!raw) return null
  const lower = raw.toLowerCase()
  const alias = ALIASES[lower]
  if (alias) return alias
  const exact = BY_LOWER_CODE.get(lower)
  if (exact) return exact.code
  const base = lower.split(/[-_]/)[0]
  const hit = BY_LOWER_CODE.get(base)
  return hit ? hit.code : null
}

export function getLanguage(input) {
  const code = normalizeLanguageCode(input)
  return code ? BY_LOWER_CODE.get(code.toLowerCase()) ?? null : null
}

/** 中文目标（含繁体）：旧引擎 en→zh 与 CJK 保护规则启用。 */
export function isChineseTarget(input) {
  const code = normalizeLanguageCode(input)
  return code === 'zh' || code === 'zh-TR'
}

/** 目标文字是否用 CJK 书写且词间不空格（用于还原时合并 CJK 间空白）。 */
export function usesCjkScript(input) {
  const code = normalizeLanguageCode(input)
  return code === 'zh' || code === 'zh-TR' || code === 'yue' || code === 'ja'
}

/**
 * Hy-MT3 默认翻译指令：中文 prompt + 中文全称 target_lang（官方模型卡要求
 * 语言名用全称；中文 prompt 用中文全称）。未知目标语言返回 null。
 */
export function buildTranslationPrompt(text, targetLanguage) {
  const lang = getLanguage(targetLanguage)
  if (!lang) return null
  return `将以下文本翻译为${lang.zh}，注意只需要输出翻译后的结果，不要额外解释：\n\n${String(text ?? '')}`
}
