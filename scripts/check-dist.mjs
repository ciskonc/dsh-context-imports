#!/usr/bin/env node
// check-dist.mjs — L2 构建产物断言（方案 §3.3，2026-11-30 v0.2）
//
// 用法：
//   node scripts/check-dist.mjs           # 正式检查：banner/锚点计数/locale 三条件
//   node scripts/check-dist.mjs --selftest
//   # 三段自证：① 真实产物全绿 → ② 注入坏样本（缺 key / 锚点计数被改坏）必红 → ③ 撤销复绿
//
// 边界声明（铁律 21）：本脚本只断言「存在性与计数」，绝不据此宣称「接线正确/用户可见」——那是 L4 的事。
// 锚点依赖非 mangle 构建（tsdown 当前不 mangle；将来开启 minify 需重审锚点）。
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(import.meta.url), '../..')
const SELFTEST = process.argv.includes('--selftest')

// —— 锚点表（v0.2 §3.3：banner 宽松正则；其余 13 条经两审查员逐条计数复核）——
const CLIENT_ANCHORS = [
  // [说明, 期望次数（Infinity=仅存在性）, RegExp 或字面子串]
  ['banner __ModuleLoader__.load id', 1, /__ModuleLoader__\.load\(\{\s*id:\s*["']dsh-context-imports["']/],
  ['--dsw-alias-（宿主真实命名空间）', Infinity, '--dsw-alias-'],
  ['--dsh-alias-（从未存在的拼写，铁律 25）', 0, '--dsh-alias-'],
  ['choiceMarker', 7, 'choiceMarker'],
  ['invalidPositiveNumber', 11, 'invalidPositiveNumber'],
  ['positiveNumberField', 6, 'positiveNumberField'],
  ['wakeScope', 46, 'wakeScope'],
  ['savedRestartNote', 7, 'savedRestartNote'],
]
const INDEX_ANCHORS = [
  ['IMPORT_RE', 2, 'IMPORT_RE'],
  ['flushChanges', 2, 'flushChanges'],
  ['wakeScope（存在性）', Infinity, 'wakeScope'],
  ['activeSession', 4, 'activeSession'],
  ['TextDecoder fatal:true（宽松）', 1, /new TextDecoder\('utf-8',\s*\{\s*fatal:\s*true\s*\}/],
  ['wakeChangedText', 7, 'wakeChangedText'],
  ['wakeDeletedText', 7, 'wakeDeletedText'],
]

function countOf(text, anchor) {
  if (anchor instanceof RegExp) return (text.match(new RegExp(anchor.source, anchor.flags.includes('g') ? anchor.flags : anchor.flags + 'g')) || []).length
  return text.split(anchor).length - 1
}

// —— locale 三条件（§3.3）：① 六语 key 集合两两相等；② 每个 key 至少被一个 t() 调用点引用（动态模板按前缀计入）；
// ③ 每个 t() 调用点引用的 key 六语都存在。死 key 清单固定输出。——
const DYNAMIC_PREFIXES = ['liveMode_', 'wakeScope_', 'injectOn'] // t(`liveMode_${…}`) / t(`wakeScope_${…}`) / t(`injectOn${Cap}…`)
const LOCALE_NAMES = ['en', 'zh', 'ja', 'fr', 'ru', 'ko']

function parseLocales(source) {
  const dict = {}
  for (const name of LOCALE_NAMES) {
    const re = new RegExp(`export const ${name}\\s*:\\s*Record<string,\\s*string>\\s*=\\s*\\{([\\s\\S]*?)\\n\\}`)
    const m = source.match(re)
    if (!m) throw new Error(`locale "${name}" block not found in locales.ts`)
    const keys = [...m[1].matchAll(/^\s{2}([A-Za-z_][A-Za-z0-9_]*):/gm)].map((x) => x[1])
    dict[name] = keys
  }
  return dict
}

function extractLiteralKeys(clientSource) {
  const keys = new Set()
  for (const m of clientSource.matchAll(/\bt\(\s*['"]([A-Za-z0-9_]+)['"]/g)) keys.add(m[1])
  return keys
}

function checkLocale(source, clientSource) {
  const failures = []
  const dict = parseLocales(source)
  // ① 集合两两相等
  const base = new Set(dict.en)
  for (const name of LOCALE_NAMES.slice(1)) {
    const s = new Set(dict[name])
    const onlyBase = [...base].filter((k) => !s.has(k))
    const onlyThis = [...s].filter((k) => !base.has(k))
    if (onlyBase.length || onlyThis.length) {
      failures.push(`locale key set mismatch en vs ${name}: missing=${onlyBase.join(',')} extra=${onlyThis.join(',')}`)
    }
  }
  const allKeys = dict.en
  // ② 每个 key 至少被一个调用点引用（字面量；或命中动态前缀家族）
  const literals = extractLiteralKeys(clientSource)
  const dead = []
  for (const k of allKeys) {
    const referenced =
      literals.has(k) ||
      DYNAMIC_PREFIXES.some((p) => k.startsWith(p) && k !== p)
    if (!referenced) dead.push(k)
  }
  if (dead.length) failures.push('dead keys (defined but never referenced by any t() call site): ' + dead.join(', '))
  // ③ 每个 t() 调用点引用的 key 六语都存在
  for (const k of literals) {
    for (const name of LOCALE_NAMES) {
      if (!dict[name].includes(k)) failures.push(`t("${k}") call site: key missing in locale "${name}"`)
    }
  }
  return { failures, dead, keyCount: allKeys.length }
}

function runReal() {
  const failures = []
  const client = readFileSync(join(ROOT, 'lib/client.js'), 'utf8')
  const index = readFileSync(join(ROOT, 'lib/index.js'), 'utf8')
  for (const [file, text, anchors] of [['lib/client.js', client, CLIENT_ANCHORS], ['lib/index.js', index, INDEX_ANCHORS]]) {
    for (const [name, expect, anchor] of anchors) {
      const n = countOf(text, anchor)
      const ok = expect === Infinity ? n > 0 : n === expect
      if (!ok) failures.push(`${file}: anchor "${name}" expected ${expect === Infinity ? '>0' : expect}, got ${n}`)
    }
  }
  console.log('[check-dist] anchors checked: client ' + CLIENT_ANCHORS.length + ' + index ' + INDEX_ANCHORS.length)
  const localeSrc = readFileSync(join(ROOT, 'src/client/locales.ts'), 'utf8')
  const cardSrc = readFileSync(join(ROOT, 'src/client/ContextImportsCard.tsx'), 'utf8')
  const formSrc = readFileSync(join(ROOT, 'src/client/form.ts'), 'utf8')
  const { failures: localeFailures, dead, keyCount } = checkLocale(localeSrc, cardSrc + '\n' + formSrc)
  console.log(`[check-dist] locale: ${LOCALE_NAMES.length} langs × ${keyCount} keys, dead keys: ${dead.length ? dead.join(', ') : 'none'}`)
  failures.push(...localeFailures)
  if (failures.length) {
    console.error('[check-dist] FAIL')
    for (const f of failures) console.error('  ' + f)
    process.exit(1)
  }
  console.log('[check-dist] PASS')
}

function runSelftest() {
  // ① 真实产物全绿
  runReal()
  console.log('[check-dist] SELFTEST ① real artifacts green: PASS')
  // ② 坏样本必红：六语缺 1 key / 锚点计数被改坏
  const localeSrc = readFileSync(join(ROOT, 'src/client/locales.ts'), 'utf8')
  const cardSrc = readFileSync(join(ROOT, 'src/client/ContextImportsCard.tsx'), 'utf8') + '\n' + readFileSync(join(ROOT, 'src/client/form.ts'), 'utf8')
  // ②-a 删掉 en 的一个真实 key（取第一个 2 空格缩进 key 行）
  const keyMatch = localeSrc.match(/\n  ([A-Za-z_][A-Za-z0-9_]*):/m)
  if (!keyMatch) { console.error('SELFTEST ②-a: cannot pick a key'); process.exit(1) }
  const k = keyMatch[1]
  const brokenLocale = localeSrc.replace(new RegExp(`\\n  ${k}:.*`), '') // 只删第一处 = en
  const f2a = checkLocale(brokenLocale, cardSrc).failures
  if (!f2a.length || !f2a.join(' ').includes(k)) {
    console.error(`[check-dist] SELFTEST ②-a FAIL: deleting en.${k} not detected: ${JSON.stringify(f2a)}`)
    process.exit(1)
  }
  console.log(`[check-dist] SELFTEST ②-a missing key (en.${k}) detected: PASS`)
  // ②-b 锚点计数改坏：往 card 源塞一个死 key 引用之外，再伪造 --dsh-alias-（铁律 25）
  const brokenCard = cardSrc + "\nconst t1 = () => t('" + k + "_nonexistent')\nconst bad = '--dsh-alias-x'"
  // 死 key 断言针对 locale，伪造引用 key 不存在 → 条件③应红
  const f2b = checkLocale(localeSrc, brokenCard).failures
  if (!f2b.some((x) => x.includes(k + '_nonexistent'))) {
    console.error('[check-dist] SELFTEST ②-b FAIL: nonexistent referenced key not detected')
    process.exit(1)
  }
  if (countOf(brokenCard, '--dsh-alias-') !== 1) {
    console.error('[check-dist] SELFTEST ②-b FAIL: counter regression on injected sample')
    process.exit(1)
  }
  console.log('[check-dist] SELFTEST ②-b nonexistent t() key + counter red: PASS')
  // ③ 撤销复绿：原始输入再跑一遍 locale 判定
  const f3 = checkLocale(localeSrc, cardSrc).failures
  if (f3.length) {
    console.error('[check-dist] SELFTEST ③ FAIL: reverted inputs still red: ' + f3.join('; '))
    process.exit(1)
  }
  console.log('[check-dist] SELFTEST ③ reverted green: PASS')
  console.log('[check-dist] SELFTEST PASS (① real green → ② bad red → ③ revert green)')
}

try {
  if (SELFTEST) runSelftest()
  else runReal()
} catch (e) {
  console.error('[check-dist] ERROR: ' + (e?.message ?? e))
  process.exit(1)
}
