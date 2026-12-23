/**
 * 文本主语言判定：决定一段待译文本是否需要送翻译。
 *
 * 需求（2026-12-22）：思考/回复本身是中文且目标为中文时原样返回，不翻译；
 * 英文（或以英文为主）才走整句翻译。判定只看字符构成，不看语种模型：
 * 汉字数 > 0 且 汉字数 >= 拉丁字母数 视为中文主导。
 * 纯符号/空白文本没有可译内容，也按中文主导处理（直接原样返回）。
 */

const HAN_RE = /\p{Script=Han}/gu
const LATIN_RE = /[A-Za-z]/g

export function countHan(text) {
  return text.match(HAN_RE)?.length ?? 0
}

export function countLatin(text) {
  return text.match(LATIN_RE)?.length ?? 0
}

/** 中文主导（含纯中文、中英混排但汉字不少于字母、以及无可译字符的文本）。 */
export function isChineseDominant(text) {
  const han = countHan(text)
  if (han === 0) return countLatin(text) === 0
  return han >= countLatin(text)
}

/** 含 CJK 字符（汉字/假名/谚文）：整句翻译模型对这类源只会产出噪声，行级保护用。 */
const CJK_ANY_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

export function containsCJK(text) {
  return CJK_ANY_RE.test(String(text))
}
